/**
 * The renderer in a plain browser (the agentixxx preview): the `window.*` APIs
 * the preload defines in Electron, defined here over the main process's web
 * bridge (main/web-bridge.ts) at `/__bridge`, which the Vite dev server proxies.
 *
 * Calls and events are the same channels as the preload's; only the native
 * dialogs differ: saving downloads the file, opening uploads it.
 */

const BASE = '/__bridge';

/** A request's largest body (Cloudflare takes 100 MB): more goes up in pieces. */
const PIECE_BYTES = 16 * 1024 ** 2;
const RECONNECT_MS = 1_000;
/** The bridge sends something every 5 s. */
const SILENCE_MS = 17_000;
/** Longer than the bridge takes to answer, shorter than the proxy waits. */
const REQUEST_MS = 90_000;
/** How often a pending call's answer is asked for again when a request for it fails. */
const RESULT_RETRIES = 5;

type Listener = (...args: unknown[]) => void;

/** True in a browser on the web bridge, false inside Electron. */
export function isWebBridge(): boolean {
  if (typeof window === 'undefined') return false;
  return (window as { __colrevWebBridge?: boolean }).__colrevWebBridge === true;
}

export function installWebBridge(): void {
  const listeners = new Map<string, Set<Listener>>();

  // The first answer makes this browser a viewer (a cookie). Everything else
  // waits for it, or the first requests would each be made another one.
  const ready = fetch(`${BASE}/hello`).then(
    () => undefined,
    () => undefined,
  );
  const emit = (channel: string, ...args: unknown[]) => {
    for (const listener of listeners.get(channel) ?? []) listener(...args);
  };

  // Two things the browser does not see or recover from when the main process restarts:
  // Vite's proxy leaves the stream open, silent; and a stream answered with an error, as
  // until the bridge listens again, is given up for good. So open a new one ourselves.
  let connectedBefore = false;
  function connect(): void {
    const events = new EventSource(`${BASE}/events`);
    let heard = Date.now();
    const watch = setInterval(() => {
      if (events.readyState !== EventSource.CLOSED && Date.now() - heard < SILENCE_MS) return;
      clearInterval(watch);
      events.close();
      connect();
    }, RECONNECT_MS);
    events.onopen = () => {
      heard = Date.now();
      // Whatever happened in between was missed.
      if (connectedBefore) emit('bridge:resync', 'reconnected');
      connectedBefore = true;
    };
    events.onmessage = (message) => {
      heard = Date.now();
      const { channel, args } = JSON.parse(message.data) as { channel: string; args: unknown[] };
      if (channel === 'colrev:started') emit('bridge:resync', 'started');
      else emit(channel, ...args);
    };
  }
  void ready.then(connect);

  const on =
    (channel: string) =>
    (callback: Listener): (() => void) => {
      let set = listeners.get(channel);
      if (!set) listeners.set(channel, (set = new Set()));
      set.add(callback);
      return () => set.delete(callback);
    };

  async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    // JSON turns an undefined argument into null: drop trailing ones so an
    // omitted optional parameter stays omitted.
    while (args.length && args[args.length - 1] === undefined) args.pop();
    await ready;
    const call = new Blob([JSON.stringify({ channel, args })]);
    const response = await fetch(`${BASE}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body:
        call.size > PIECE_BYTES ? JSON.stringify({ upload: (await upload(call, 'call.json')).id }) : call,
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!response.ok) {
      throw new Error(`Error invoking remote method '${channel}': HTTP ${response.status}`);
    }
    let body = (await response.json()) as Answer | { pending: string };
    while ('pending' in body) body = await result(channel, body.pending);
    if (!body.ok) throw new Error(body.error.message);
    return body.value;
  }

  type Answer = { ok: true; value?: unknown } | { ok: false; error: { message: string } };

  async function result(channel: string, id: string): Promise<Answer | { pending: string }> {
    for (let tries = 0; ; tries++) {
      const response = await fetch(`${BASE}/result?id=${id}`, {
        signal: AbortSignal.timeout(REQUEST_MS),
      }).catch(() => null);
      if (response?.ok) return (await response.json()) as Answer | { pending: string };
      if (response?.status === 404) {
        throw new Error(
          `The app restarted while '${channel}' was running. Check whether it finished before trying again.`,
        );
      }
      if (tries === RESULT_RETRIES) {
        throw new Error(`Lost the connection while '${channel}' was running. It may still finish.`);
      }
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS));
    }
  }

  async function upload(content: Blob, name: string): Promise<{ id: string; filePath: string }> {
    let sent = { id: '', filePath: '' };
    let offset = 0;
    do {
      const query = sent.id
        ? `id=${sent.id}&offset=${offset}`
        : `name=${encodeURIComponent(name)}`;
      const piece = content.slice(offset, offset + PIECE_BYTES);
      const response = await fetch(`${BASE}/upload?${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: piece,
      });
      if (!response.ok) throw new Error(`Upload failed: HTTP ${response.status}`);
      sent = (await response.json()) as { id: string; filePath: string };
      offset += piece.size;
    } while (offset < content.size);
    return sent;
  }

  const call =
    (channel: string) =>
    (...args: unknown[]) =>
      invoke(channel, ...args);

  type Filters = { name: string; extensions: string[] }[] | undefined;

  function download(href: string, name: string): void {
    const link = document.createElement('a');
    link.href = href;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  async function postJson<T>(route: string, body: unknown): Promise<T> {
    const response = await fetch(`${BASE}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${route} failed: HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  function pickFile(filters: Filters): Promise<File | null> {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      const extensions = (filters ?? [])
        .flatMap((f) => f.extensions)
        .filter((ext) => ext !== '*')
        .map((ext) => `.${ext}`);
      if (extensions.length) input.accept = extensions.join(',');
      input.addEventListener('change', () => resolve(input.files?.[0] ?? null));
      input.addEventListener('cancel', () => resolve(null));
      input.click();
    });
  }

  const fileOps = {
    async saveDialog(options: { defaultName: string; content: string }) {
      const url = URL.createObjectURL(new Blob([options.content], { type: 'text/plain' }));
      download(url, options.defaultName);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return { success: true, filePath: options.defaultName };
    },
    // A path on the machine the app runs on; the caller writes the file there
    // and then calls deliverSavedFile, which downloads it to this browser.
    async chooseSavePath(options: { defaultName?: string }) {
      const { filePath } = await postJson<{ filePath: string }>('/save-path', {
        defaultName: options.defaultName ?? 'download',
      });
      return { success: true, filePath };
    },
    async deliverSavedFile(filePath: string) {
      const name = filePath.split(/[\\/]/).pop() ?? 'download';
      download(`${BASE}/download?path=${encodeURIComponent(filePath)}`, name);
    },
    // Uploads the chosen file to the machine the app runs on and returns its path there.
    async openDialog(options: { filters?: Filters }) {
      const file = await pickFile(options.filters);
      if (!file) return { success: false, canceled: true };
      try {
        await ready;
        return { success: true, filePath: (await upload(file, file.name)).filePath };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : 'Upload failed' };
      }
    },
  };

  const w = window as unknown as Record<string, unknown>;
  w.__colrevWebBridge = true;

  w.colrev = {
    start: call('colrev:start'),
    call: call('colrev:call'),
    stop: call('colrev:stop'),
    onLog: on('colrev:log'),
    onError: on('colrev:error'),
    onClose: on('colrev:close'),
    onProgress: on('colrev:progress'),
    onRestarting: on('colrev:restarting'),
    onRestarted: on('colrev:restarted'),
    onLateResponse: on('colrev:late-response'),
    onRestartFailed: on('colrev:restart-failed'),
    onRpcQueue: on('colrev:rpc-queue'),
    onResync: on('bridge:resync'),
  };

  w.fileOps = fileOps;

  w.pdfFiles = { exists: call('pdf:exists') };

  w.auth = {
    getSession: call('auth:get-session'),
    getCachedSession: call('auth:get-cached-session'),
    login: call('auth:login'),
    cancelLogin: call('auth:cancel-login'),
    logout: call('auth:logout'),
    // The token stays on the machine the app runs on (main/web-bridge.ts refuses it).
    getToken: async () => null,
    listAccounts: call('auth:list-accounts'),
    switchAccount: call('auth:switch-account'),
    removeAccount: call('auth:remove-account'),
    onAuthUpdate: on('auth:update'),
    onDeviceFlowStatus: on('auth:device-flow-status'),
  };

  w.github = {
    createRepoAndPush: call('github:create-repo-and-push'),
    listColrevRepos: call('github:list-colrev-repos'),
    cloneRepo: call('github:clone-repo'),
    listReleases: call('github:list-releases'),
    listCollaborators: call('github:list-collaborators'),
    addCollaborator: call('github:add-collaborator'),
    inviteUserSuggestions: call('github:invite-user-suggestions'),
    listPendingInvitations: call('github:list-pending-invitations'),
    listInvitations: call('github:list-invitations'),
    acceptInvitation: call('github:accept-invitation'),
    declineInvitation: call('github:decline-invitation'),
    createRelease: call('github:create-release'),
  };

  w.git = {
    fetch: call('git:fetch'),
    pull: call('git:pull'),
    fastForwardMain: call('git:fast-forward-main'),
    push: call('git:push'),
    pushBranch: call('git:push-branch'),
    listBranches: call('git:list-branches'),
    createBranch: call('git:create-branch'),
    createLocalBranch: call('git:create-local-branch'),
    deleteLocalBranch: call('git:delete-local-branch'),
    deleteRemoteBranch: call('git:delete-remote-branch'),
    checkout: call('git:checkout'),
    merge: call('git:merge'),
    log: call('git:log'),
    dirtyState: call('git:dirty-state'),
    abortMerge: call('git:abort-merge'),
    hasMergeConflict: call('git:has-merge-conflict'),
    revListCount: call('git:rev-list-count'),
    analyzeDivergence: call('git:analyze-divergence'),
    applyMerge: call('git:apply-merge'),
  };

  w.gitState = {
    refresh: call('git-state:refresh'),
    get: call('git-state:get'),
    forget: call('git-state:forget'),
    onChanged: on('git-state-changed'),
  };

  w.appInfo = { get: call('app:info') };
}

/** The URL a project's PDF is served at: the colrev-pdf:// protocol in Electron, the bridge in a browser. */
export function pdfFileUrl(projectId: string, relativePath: string, suffix = ''): string {
  // The handlers decode each path segment, so encode each one: a `#`, `?` or
  // `%` in a file name would otherwise cut or break the URL.
  const encodedPath = relativePath.split('/').map(encodeURIComponent).join('/');
  const root = isWebBridge() ? `${BASE}/pdf` : 'colrev-pdf://pdf';
  return `${root}/${encodeURIComponent(projectId)}/${encodedPath}${suffix}`;
}
