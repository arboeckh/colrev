import * as path from 'path';
import { app } from 'electron';
import { gitConfigHome } from './git-identity';

/**
 * Setup Git environment using dugite's bundled Git.
 *
 * dugite bundles Git binaries that work across platforms.
 * We need to set PATH and GIT_EXEC_PATH so that the colrev-jsonrpc
 * subprocess can find and use Git.
 */
export function setupGitEnvironment(): Record<string, string> {
  // dugite stores its Git binaries in node_modules/dugite/git
  // In packaged app, they're in app.asar.unpacked or resources

  let dugiteGitPath: string;

  if (app.isPackaged) {
    // In packaged app, Git binaries are in resources/git (via extraResources)
    dugiteGitPath = path.join(process.resourcesPath, 'git');
  } else {
    // In development, use node_modules directly
    dugiteGitPath = path.join(
      __dirname,
      '../..',
      'node_modules',
      'dugite',
      'git'
    );
  }

  // Platform-specific paths
  const platform = process.platform;
  let gitBinPath: string;
  let gitExecPath: string;

  if (platform === 'darwin') {
    // macOS
    gitBinPath = path.join(dugiteGitPath, 'bin');
    gitExecPath = path.join(dugiteGitPath, 'libexec', 'git-core');
  } else if (platform === 'win32') {
    // Windows
    gitBinPath = path.join(dugiteGitPath, 'cmd');
    gitExecPath = path.join(dugiteGitPath, 'mingw64', 'libexec', 'git-core');
  } else {
    // Linux
    gitBinPath = path.join(dugiteGitPath, 'bin');
    gitExecPath = path.join(dugiteGitPath, 'libexec', 'git-core');
  }

  // Prepend Git to PATH
  const currentPath = process.env.PATH || '';
  const newPath = `${gitBinPath}${path.delimiter}${currentPath}`;

  // dugite reads LOCAL_GIT_DIRECTORY to locate its git binary. In packaged
  // apps __dirname resolves inside app.asar where child_process.spawn cannot
  // execute, so this must be set explicitly for dugite calls in the main
  // process (github-manager, git-manager).
  process.env.LOCAL_GIT_DIRECTORY = dugiteGitPath;

  // The app-owned git identity (see git-identity.ts). On process.env too, so
  // dugite calls from the main process (merges, pulls) see it.
  const xdgConfigHome = gitConfigHome(app.getPath('userData'));
  process.env.XDG_CONFIG_HOME = xdgConfigHome;

  // Never let a dugite call from the main process block on a credential
  // prompt (a terminal in dev, an askpass dialog elsewhere) while it holds the
  // git mutex. Network commands also get a full no-prompt environment and an
  // empty credential.helper from git-network.ts; this covers the rest.
  process.env.GIT_TERMINAL_PROMPT = '0';

  return {
    PATH: newPath,
    GIT_EXEC_PATH: gitExecPath,
    XDG_CONFIG_HOME: xdgConfigHome,
    // Disable Git's pager for subprocess use
    GIT_PAGER: '',
    // Ensure Git doesn't prompt for credentials interactively
    GIT_TERMINAL_PROMPT: '0',
  };
}

/**
 * For the web preview, whose files are reached over HTTP: check out the links a
 * repository carries as plain files, so that a cloned one cannot point anywhere.
 * On `process.env`, which dugite and the backend both inherit.
 */
export function disableGitSymlinks(env: NodeJS.ProcessEnv = process.env): void {
  const count = Number(env.GIT_CONFIG_COUNT) || 0;
  env[`GIT_CONFIG_KEY_${count}`] = 'core.symlinks';
  env[`GIT_CONFIG_VALUE_${count}`] = 'false';
  env.GIT_CONFIG_COUNT = String(count + 1);
}

/**
 * Check if Git is available (for diagnostics).
 */
export async function checkGitAvailable(): Promise<{ available: boolean; version?: string; error?: string }> {
  const { exec } = await import('dugite');

  try {
    const result = await exec(['--version'], process.cwd());
    if (result.exitCode === 0) {
      return {
        available: true,
        version: result.stdout.trim(),
      };
    }
    return {
      available: false,
      error: result.stderr || 'Git exited with non-zero code',
    };
  } catch (err) {
    return {
      available: false,
      error: err instanceof Error ? err.message : 'Unknown error',
    };
  }
}
