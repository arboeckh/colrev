import { app, BrowserWindow, dialog, ipcMain, protocol, net, safeStorage, shell } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { pathToFileURL } from 'url';
import { ColrevBackend } from './colrev-backend';
import { BackendSession } from './backend-session';
import { ConnectorKeyStore } from './connector-keys';
import { acquireSingleInstance } from './single-instance';
import { disableGitSymlinks, setupGitEnvironment } from './git-env';
import { writeGitIdentity, type GitIdentitySource } from './git-identity';
import { AuthManager } from './auth-manager';
import { AccountScopedProjectPaths, resolveInsideRoot } from './account-scoped-project-paths';

// Allow running multiple instances with separate data directories via COLREV_USER env var
// Usage: COLREV_USER=alice npm run dev  /  COLREV_USER=bob npm run dev
if (process.env.COLREV_USER) {
  app.setPath('userData', path.join(app.getPath('userData') + '-' + process.env.COLREV_USER));
}

import { getGitHubClient } from './github-client-factory';
import { resolveBackendLaunch } from './backend-launcher';
import { createGitHandlers, realGitOps } from './ipc/git-handlers';
import { createGitHubHandlers, realGitHubGitOps } from './ipc/github-handlers';
import { createAppHandlers } from './ipc/app-handlers';
import { GitStateManager } from './git-state';
import { gitHasMergeConflict } from './git-manager';
import { isLockFreeRpcMethod, registerHandlers } from './ipc/registry';
import { withGitLock } from './gitMutex';
import { WebBridge } from './web-bridge';
import { BridgeGuard, pdfInsideProject } from './bridge-guard';

// Register custom protocol scheme before app is ready
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'colrev-pdf',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

/**
 * Background launch (COLREV_BACKGROUND=1): open the window without stealing
 * focus. Agents relaunch the app constantly to check their work, and on macOS
 * every launch yanks the cursor out of whatever the human is doing. In this
 * mode the window is shown but never activated, and on macOS the app runs as
 * an "accessory" (no dock icon, absent from Cmd-Tab) so AppKit does not bring
 * it to the front. The window stays fully interactive — clicking it activates
 * ColRev as usual. Unset the variable for a normal, focusable launch.
 */
const backgroundLaunch = process.env.COLREV_BACKGROUND === '1';

/**
 * Web preview (scripts/agentixxx/preview.sh): COLREV_WEB_BRIDGE_PORT starts the
 * web bridge (web-bridge.ts) on that localhost port, so the renderer can run in
 * a browser against this process; COLREV_HEADLESS=1 opens no window of our own.
 */
const webBridgePort = Number(process.env.COLREV_WEB_BRIDGE_PORT) || 0;
const headless = process.env.COLREV_HEADLESS === '1';

let mainWindow: BrowserWindow | null = null;
let webBridge: WebBridge | null = null;
let bridgeGuard: BridgeGuard | null = null;

/** What the preload's `ipcRenderer.on` listeners receive: the window and any browser on the bridge. */
function sendToRenderer(channel: string, ...args: unknown[]): void {
  mainWindow?.webContents.send(channel, ...args);
  webBridge?.broadcast(channel, ...args);
}

// One instance per userData directory: two would run two backends against the
// same repos (with separate git mutexes) and race on auth.json. Instances with
// a different userData (COLREV_USER, --user-data-dir) are unaffected. In the
// web preview, electron-vite --watch starts the new instance before the one it
// replaces has exited, so the new one waits for the lock.
const hasSingleInstanceLock = acquireSingleInstance(
  app,
  () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else if (app.isReady() && !headless) {
      createWindow();
    }
  },
  { waitMs: webBridgePort ? 15_000 : 0 },
);
const authManager = new AuthManager();
const projectPaths = new AccountScopedProjectPaths(app.getPath('userData'));

/**
 * The single owner of git facts (WP-07 §2). Refreshed under the git mutex by
 * the `git:*` handlers and the `git-state:refresh` channel; broadcast to the
 * renderer, which subscribes rather than keeping its own copies.
 */
const gitState = new GitStateManager({
  callBackend: <T,>(method: string, params: Record<string, unknown>) => {
    return session.callBackend<T>(method, params);
  },
  hasMergeConflict: gitHasMergeConflict,
  emit: (snapshot) => sendToRenderer('git-state-changed', snapshot),
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'ColRev',
    // A window created hidden cannot take focus when it appears; maximize()
    // below shows it without activating.
    show: !backgroundLaunch,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Maximize the window on startup. maximize() also shows a hidden window
  // without focusing it, which is exactly what background launches want.
  mainWindow.maximize();
  if (backgroundLaunch) {
    mainWindow.showInactive();
  }

  // Load the app
  if (process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:5173');
    // Dev tools can be opened manually with Cmd+Option+I / Ctrl+Shift+I
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // Open external links in the system browser instead of a new Electron window
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// --- Backend lifecycle -----------------------------------------------------

function forwardBackendEvents(b: ColrevBackend): void {
  b.on('log', (msg) => sendToRenderer('colrev:log', msg));
  b.on('error', (err) => sendToRenderer('colrev:error', err.message));
  // Do NOT drop the backend on 'close': an unexpected exit triggers a
  // supervised restart inside ColrevBackend. It is only discarded on explicit
  // stop or when the supervisor gives up.
  b.on('close', (code) => sendToRenderer('colrev:close', code));
  b.on('progress', (event) => sendToRenderer('colrev:progress', event));
  b.on('restarting', (info) => sendToRenderer('colrev:restarting', info));
  b.on('restarted', () => sendToRenderer('colrev:restarted'));
  b.on('restart-failed', () => {
    session.discard(b);
    sendToRenderer('colrev:restart-failed');
  });
  b.on('rpc-queue', (state) => sendToRenderer('colrev:rpc-queue', state));
  b.on('late-response', (info) => sendToRenderer('colrev:late-response', info));
}

// Connector API keys outlive the backend process (and the app): see connector-keys.ts.
const connectorKeys = new ConnectorKeyStore(
  path.join(app.getPath('userData'), 'connector-keys.json'),
  safeStorage,
);

const session = new BackendSession<ColrevBackend>({
  create: () => {
    const launch = resolveBackendLaunch({
      isPackaged: app.isPackaged,
      platform: process.platform,
      resourcesPath: process.resourcesPath,
      gitEnv: setupGitEnvironment(),
      userDataDir: app.getPath('userData'),
      env: process.env,
    });
    const backend = new ColrevBackend(launch.command, launch.args, launch.env, {
      // The backend keeps connector API keys only in its own process.
      handshakeCalls: () => connectorKeys.handshakeCalls(),
    });
    forwardBackendEvents(backend);
    return backend;
  },
  isLockFreeMethod: isLockFreeRpcMethod,
  withGitLock,
});

// --- Dialog + file handlers ------------------------------------------------

interface DialogFilters {
  filters?: { name: string; extensions: string[] }[];
}

async function chooseSavePath(options: DialogFilters & { defaultName?: string }) {
  if (!mainWindow) return { success: false, error: 'No window' };
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: options.defaultName,
    filters: options.filters || [{ name: 'All Files', extensions: ['*'] }],
  });
  if (result.canceled || !result.filePath) return { success: false, canceled: true };
  return { success: true, filePath: result.filePath };
}

async function saveFileDialog(options: DialogFilters & { defaultName: string; content: string }) {
  const chosen = await chooseSavePath(options);
  if (!chosen.success || !chosen.filePath) return chosen;
  fs.writeFileSync(chosen.filePath, options.content, 'utf-8');
  return chosen;
}

async function openFileDialog(options: DialogFilters & { title?: string }) {
  if (!mainWindow) return { success: false, error: 'No window' };
  const result = await dialog.showOpenDialog(mainWindow, {
    title: options.title,
    properties: ['openFile'],
    filters: options.filters || [{ name: 'All Files', extensions: ['*'] }],
  });
  if (result.canceled || result.filePaths.length === 0) {
    return { success: false, canceled: true };
  }
  return { success: true, filePath: result.filePaths[0] };
}

/**
 * Resolve a project-relative path inside the active account's projects root,
 * refusing anything that escapes it. Shared by `pdf:exists` and the
 * `colrev-pdf://` protocol handler.
 */
function resolveAccountFile(projectId: string, relativePath: string): string | null {
  const login = authManager.getActiveLogin();
  if (!login) return null;
  return resolveInsideRoot(projectPaths.projectsRootForAccount(login), projectId, relativePath);
}

function pdfExists(params: { projectId: string; relativePath: string }) {
  if (!params?.projectId || !params?.relativePath) return { exists: false };
  const filePath = resolveAccountFile(params.projectId, params.relativePath);
  return { exists: filePath !== null && fs.existsSync(filePath) };
}

function appInfo() {
  const login = authManager.getActiveLogin();
  return {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    version: app.getVersion(),
    projectsPath: login
      ? projectPaths.projectsRootForAccount(login)
      : projectPaths.projectsRoot,
  };
}

// --- Registration ----------------------------------------------------------

function setupIPC() {
  // Commits are made as the signed-in GitHub account (see git-identity.ts).
  const userDataDir = app.getPath('userData');
  // The preview has no other identity to fall back on when nobody is signed in.
  const nobody = webBridgePort ? { login: 'colrev-preview', name: null, email: null } : null;
  const writeIdentity = (user: GitIdentitySource | null) =>
    writeGitIdentity(userDataDir, user ?? nobody);
  writeIdentity(authManager.getCachedSession()?.user ?? null);
  authManager.setActiveUserCallback(writeIdentity);

  let activeLogin = authManager.getCachedSession()?.user.login ?? null;
  authManager.setAuthUpdateCallback((session) => {
    const login = session?.user.login ?? null;
    if (login !== activeLogin) {
      activeLogin = login;
      gitState.resetForAccountSwitch();
    }
    sendToRenderer('auth:update', session);
  });
  authManager.setDeviceFlowCallback((status) => {
    // The account is already the active one when the flow succeeds.
    if (status.status === 'success') bridgeGuard?.signedIn(authManager.getActiveLogin());
    sendToRenderer('auth:device-flow-status', status);
  });

  registerHandlers(
    [
      ...createAppHandlers({
        startBackend: async () => {
          const result = await session.start();
          // Another browser on the bridge saw it stop: tell it to look again.
          if (result.success && !result.message) webBridge?.broadcast('colrev:started');
          return result;
        },
        stopBackend: async () => {
          await session.stop();
          return { success: true };
        },
        callRpc: async (method, params) => {
          const response = await session.callRpc(method, params);
          if (response.ok) connectorKeys.rememberFromRpc(method, params);
          return response;
        },
        saveFileDialog,
        chooseSavePath,
        openFileDialog,
        pdfExists,
        appInfo,
        auth: authManager,
        includeTestHandlers: !!process.env.COLREV_FAKE_GITHUB_REGISTRY,
      }),
      ...createGitHandlers({
        git: realGitOps,
        getToken: () => authManager.getToken(),
        callBackend: <T,>(method: string, params: Record<string, unknown>) =>
          session.callBackend<T>(method, params),
        refreshGitState: (projectId, projectPath) => gitState.refresh(projectId, projectPath),
        getGitState: (projectId) => gitState.get(projectId),
        forgetGitState: (projectId) => gitState.forget(projectId),
      }),
      ...createGitHubHandlers({
        gh: getGitHubClient(),
        getToken: () => authManager.getToken(),
        getActiveLogin: () => authManager.getActiveLogin(),
        projectsRootForAccount: (login) => projectPaths.projectsRootForAccount(login),
        git: realGitHubGitOps,
        fs,
      }),
    ],
    (channel, handler) => {
      ipcMain.handle(channel, handler);
      webBridge?.register(channel, handler);
    },
  );
}

async function startWebBridge(): Promise<void> {
  const transferDir = path.join(app.getPath('temp'), 'colrev-web-bridge');
  bridgeGuard = new BridgeGuard({
    ownersFile: path.join(app.getPath('userData'), 'web-bridge-owners.json'),
    transferDir,
    projectsRoot: () => appInfo().projectsPath,
    activeLogin: () => authManager.getActiveLogin(),
  });
  webBridge = new WebBridge({
    port: webBridgePort,
    guard: bridgeGuard,
    resolvePdf: (projectId, relativePath) => {
      const project = resolveAccountFile(projectId, '.');
      return project && pdfInsideProject(project, resolveAccountFile(projectId, relativePath));
    },
    transferDir,
  });
  const port = await webBridge.listen();
  console.log(`[colrev] web bridge listening on http://127.0.0.1:${port}/__bridge`);
}

app.whenReady().then(() => {
  // Lost the single-instance lock: this process is quitting, open nothing.
  if (!hasSingleInstanceLock) return;

  // Must run before the first window exists: an accessory app is never made
  // frontmost on launch, so the human's current app keeps the keyboard.
  if (backgroundLaunch) {
    console.log('[colrev] background launch: window shown without taking focus');
    if (process.platform === 'darwin') {
      app.setActivationPolicy('accessory');
    }
  }

  // The headless preview runs on a Linux VM with no keyring, where safeStorage
  // is unavailable: connector API keys would never be kept (connector-keys.ts
  // refuses to store them in the clear) and the GitHub token would sit in
  // auth.json as plain base64. Chromium's basic store encrypts with a fixed
  // key: no real secrecy on that machine, but keys and the sign-in then
  // survive restarts as they do on a desktop. Must precede any safeStorage use.
  if (headless && process.platform === 'linux') {
    safeStorage.setUsePlainTextEncryption(true);
  }

  // Configure dugite's git binary path before any dugite call. This sets
  // LOCAL_GIT_DIRECTORY on process.env so github:* / git:* IPC handlers work
  // regardless of whether the Python backend has been started yet.
  setupGitEnvironment();

  // Register colrev-pdf:// protocol handler for serving PDFs from project directories
  // URL format: colrev-pdf://pdf/<project-id>/<relative-path>
  protocol.handle('colrev-pdf', (request) => {
    const url = new URL(request.url);
    // With standard protocol, "pdf" in colrev-pdf://pdf/... is the hostname
    // pathname: /<project-id>/<relative-path>
    const parts = url.pathname.split('/').filter(Boolean);
    // parts[0] = projectId, parts[1...] = relative path
    if (url.hostname !== 'pdf' || parts.length < 2) {
      return new Response('Invalid PDF URL', { status: 400 });
    }

    const projectId = decodeURIComponent(parts[0]);
    const relativePath = parts.slice(1).map(decodeURIComponent).join('/');
    const filePath = resolveAccountFile(projectId, relativePath);
    if (!filePath) {
      return new Response('Access denied', { status: 403 });
    }

    if (!fs.existsSync(filePath)) {
      console.warn(
        `[pdf-debug] 404 for ${request.url} -> resolved=${filePath} (projectId=${projectId}, relativePath=${relativePath})`,
      );
      return new Response('PDF not found', { status: 404 });
    }

    // pathToFileURL, not `file://${filePath}`: on Windows that would be
    // file://D:\…, which is not a valid file URL.
    return net.fetch(pathToFileURL(filePath).toString());
  });

  if (webBridgePort) {
    disableGitSymlinks();
    startWebBridge().catch((err) => console.error('[colrev] web bridge failed to start:', err));
  }
  setupIPC();
  if (!headless) createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    // 'before-quit' stops the backend.
    app.quit();
    return;
  }
  // The app stays alive without a window on macOS. Stop the backend and drop
  // it: the next window's `colrev:start` then spawns a new one.
  void session.stop();
});

app.on('activate', () => {
  if (mainWindow === null && !headless) {
    createWindow();
  }
});

// Quitting waits for the backend to finish the request it is in the middle of
// (bounded) instead of killing it: a kill during a write can truncate
// data/records.bib or leave .git/index.lock behind.
let backendStoppedForQuit = false;
app.on('before-quit', (event) => {
  if (backendStoppedForQuit) return;
  event.preventDefault();
  void session.stop().finally(() => {
    backendStoppedForQuit = true;
    app.quit();
  });
});
