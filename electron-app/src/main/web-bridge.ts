import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes, randomUUID } from 'crypto';
import type { IpcHandler } from './ipc/registry';
import type { BridgeGuard } from './bridge-guard';

/**
 * The web bridge: the renderer's IPC over HTTP, so the app can be used from a
 * browser while the main process and the Python backend run on another machine
 * (the agentixxx preview, scripts/agentixxx/preview.sh).
 *
 * In the browser, renderer/lib/web-bridge.ts defines the same `window.*` APIs
 * the preload does, on top of these routes (all under `/__bridge`, which the
 * renderer's Vite dev server proxies here):
 *
 * - `POST /invoke` `{channel, args}`: runs the handler registered for the
 *   channel, as `ipcRenderer.invoke` would. Always 200 with
 *   `{ok: true, value}` or `{ok: false, error: {message}}`, or, when that takes
 *   longer than a proxy may wait (Cloudflare: 100 s), `{pending: <id>}`. A call
 *   too large for one request (Cloudflare: 100 MB) is uploaded: `{upload: <id>}`.
 * - `GET /result?id=`: a pending call's answer, or `{pending}` again.
 * - `GET /events`: server-sent events, one `{channel, args}` per
 *   `webContents.send` the main process makes.
 * - `GET /pdf/<projectId>/<path…>`: what the `colrev-pdf://` protocol serves.
 * - `POST /upload?name=<file name>` (raw body; the next pieces with `?id=&offset=`) and `POST /save-path`
 *   `{defaultName}`: paths in the bridge's transfer directory, standing in for
 *   the native open and save dialogs; `GET /download?path=<path>` hands a file
 *   written there to the browser.
 *
 * It listens on localhost only: whatever exposes the preview is in front of it.
 * That may be anyone with the preview's link, so the channels in
 * `MAIN_PROCESS_ONLY` are never registered here: the GitHub token stays on
 * this machine, and the renderer has no use for it. Each browser is a viewer,
 * known by a cookie (`GET /hello` sets it); what a viewer may ask is `BridgeGuard`'s.
 */

export interface WebBridgeOptions {
  port: number;
  host?: string;
  /** Resolve a project-relative PDF path, or null when it is out of bounds. */
  resolvePdf: (projectId: string, relativePath: string) => string | null;
  /** Decides what a viewer may ask. */
  guard: Pick<BridgeGuard, 'check' | 'begin' | 'audience'>;
  /** How long a request waits for a call before it answers `pending`. */
  waitMs?: number;
  /** Where uploads land and saves are written. Created on demand. */
  transferDir: string;
}

/** Channels the bridge refuses: secrets a browser must never receive. */
const MAIN_PROCESS_ONLY = new Set(['auth:get-token']);

const MAX_UPLOAD_BYTES = 2 * 1024 ** 3;
const MAX_REQUEST_BYTES = 64 * 1024 ** 2;
/** A call uploaded in pieces. (A string holds about 512 MB.) */
const MAX_CALL_BYTES = 400 * 1024 ** 2;
/** The page takes a stream that is silent for longer than a few of these for dead. */
const HEARTBEAT_MS = 5_000;
const WAIT_MS = 20_000;
/** How long an answer is kept for a page that lost its connection. */
const KEEP_ANSWER_MS = 5 * 60_000;
const VIEWER_COOKIE = 'colrev_viewer';

const CONTENT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.csv': 'text/csv; charset=utf-8',
  '.bib': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

// Handlers receive the Electron event as their first argument; none of ours
// read it, and there is no WebContents behind a browser.
const BRIDGE_EVENT = { sender: null } as unknown as Electron.IpcMainInvokeEvent;

type Answer = { ok: true; value: unknown } | { ok: false; error: { message: string } };

/** A request that makes no sense: the caller's mistake, not the server's. */
class BadRequest extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export class WebBridge {
  private readonly handlers = new Map<string, IpcHandler>();
  /** The event streams, with the viewer each is for. */
  private readonly clients = new Map<http.ServerResponse, string>();
  /** Calls being run or just answered, with the viewer who made them. */
  private readonly calls = new Map<string, { viewer: string; answer: Promise<Answer> }>();
  private readonly uploads = new Map<string, { viewer: string; filePath: string; size: number }>();
  private server: http.Server | null = null;
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(private readonly options: WebBridgeOptions) {}

  register(channel: string, handler: IpcHandler): void {
    if (MAIN_PROCESS_ONLY.has(channel)) return;
    this.handlers.set(channel, handler);
  }

  broadcast(channel: string, ...args: unknown[]): void {
    if (this.clients.size === 0) return;
    let payload: string;
    try {
      payload = `data: ${JSON.stringify({ channel, args })}\n\n`;
    } catch (err) {
      console.warn(`[web-bridge] could not serialize "${channel}":`, err);
      return;
    }
    const audience = this.options.guard.audience(channel);
    for (const [res, viewer] of this.clients) {
      if (audience === null || audience === viewer) res.write(payload);
    }
  }

  listen(): Promise<number> {
    // What an earlier process was handed is nobody's any more.
    fs.rmSync(this.options.transferDir, { recursive: true, force: true });
    fs.mkdirSync(this.options.transferDir, { recursive: true });
    const server = http.createServer((req, res) => {
      this.route(req, res).catch((err) => {
        const bad = err instanceof BadRequest ? err : null;
        if (!bad) console.error('[web-bridge] request failed:', err);
        if (!res.headersSent) sendJson(res, bad?.status ?? 500, { error: bad?.message ?? String(err) });
        else res.end();
      });
    });
    this.server = server;
    this.heartbeat = setInterval(() => {
      for (const res of this.clients.keys()) res.write('data: {"channel":"bridge:ping","args":[]}\n\n');
    }, HEARTBEAT_MS);
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port, this.options.host ?? '127.0.0.1', () => {
        const address = server.address();
        resolve(typeof address === 'object' && address ? address.port : this.options.port);
      });
    });
  }

  close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const res of this.clients.keys()) res.end();
    this.clients.clear();
    const server = this.server;
    this.server = null;
    return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://bridge');
    const route = url.pathname.replace(/^\/__bridge/, '');

    // Another site's page must not act in a viewer's name. (Browsers always say.)
    const site = req.headers['sec-fetch-site'];
    if (site === 'cross-site' || site === 'same-site') {
      sendJson(res, 403, { error: 'Only the preview itself may ask' });
      return;
    }
    const viewer = viewerOf(req) ?? setViewer(req, res);

    if (req.method === 'GET' && route === '/hello') return sendJson(res, 200, {});
    if (req.method === 'POST' && route === '/invoke') return this.invoke(req, res, viewer);
    if (req.method === 'GET' && route === '/events') return this.events(req, res, viewer);
    if (req.method === 'GET' && route === '/result') return this.result(url, res, viewer);
    if (req.method === 'GET' && route.startsWith('/pdf/')) return this.pdf(route, res);
    if (req.method === 'POST' && route === '/upload') return this.upload(req, url, res, viewer);
    if (req.method === 'POST' && route === '/save-path') return this.savePath(req, res);
    if (req.method === 'GET' && route === '/download') return this.download(url, res);
    sendJson(res, 404, { error: 'Not found' });
  }

  private async invoke(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    viewer: string,
  ): Promise<void> {
    let body = await readJson(req, MAX_REQUEST_BYTES);
    if (typeof body.upload === 'string') body = await this.uploadedCall(body.upload, viewer);
    const channel = typeof body.channel === 'string' ? body.channel : '';
    const args = Array.isArray(body.args) ? body.args : [];
    const id = randomUUID();
    const answer = this.run(viewer, channel, args);
    this.calls.set(id, { viewer, answer });
    if (await this.answered(res, id, answer)) this.calls.delete(id);
    else void answer.then(() => setTimeout(() => this.calls.delete(id), KEEP_ANSWER_MS).unref());
  }

  /** The answer of a call that was still running when `/invoke` answered. */
  private async result(url: URL, res: http.ServerResponse, viewer: string): Promise<void> {
    const id = url.searchParams.get('id') ?? '';
    const call = this.calls.get(id);
    if (!call || call.viewer !== viewer) throw new BadRequest('No such call', 404);
    await this.answered(res, id, call.answer);
  }

  /** Sends the call's answer, or `pending` when it takes too long; says which. */
  private async answered(
    res: http.ServerResponse,
    id: string,
    answer: Promise<Answer>,
  ): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.options.waitMs ?? WAIT_MS);
    });
    const value = await Promise.race([answer, late]);
    clearTimeout(timer);
    sendJson(res, 200, value ?? { pending: id });
    return value !== null;
  }

  private async run(viewer: string, channel: string, args: unknown[]): Promise<Answer> {
    const handler = this.handlers.get(channel);
    if (!handler) return { ok: false, error: { message: `No handler registered for '${channel}'` } };
    try {
      this.options.guard.check(viewer, channel, args);
      this.options.guard.begin(viewer, channel);
      // An undefined value drops out of the JSON and arrives as undefined, as over IPC.
      return { ok: true, value: await handler(BRIDGE_EVENT, ...args) };
    } catch (err) {
      // The message ipcRenderer.invoke rejects with, so the renderer sees the same text.
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return { ok: false, error: { message: `Error invoking remote method '${channel}': ${message}` } };
    }
  }

  /** A call whose JSON was uploaded, because it is too large for one request. */
  private async uploadedCall(id: string, viewer: string): Promise<Record<string, unknown>> {
    const upload = this.uploads.get(id);
    if (!upload || upload.viewer !== viewer) throw new BadRequest('No such upload', 404);
    this.uploads.delete(id);
    try {
      if (upload.size > MAX_CALL_BYTES) throw new BadRequest('The call is too large', 413);
      return parseObject(await fs.promises.readFile(upload.filePath, 'utf-8'));
    } finally {
      fs.rmSync(path.dirname(upload.filePath), { recursive: true, force: true });
    }
  }

  private events(req: http.IncomingMessage, res: http.ServerResponse, viewer: string): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // nginx-style proxies buffer responses unless told not to.
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    this.clients.set(res, viewer);
    req.on('close', () => this.clients.delete(res));
  }

  private pdf(route: string, res: http.ServerResponse): void {
    const parts = route.slice('/pdf/'.length).split('/').filter(Boolean);
    if (parts.length < 2) {
      sendJson(res, 400, { error: 'Invalid PDF URL' });
      return;
    }
    const [projectId, ...segments] = parts.map(decodeSegment);
    const relativePath = segments.join('/');
    const filePath = this.options.resolvePdf(projectId, relativePath);
    if (!filePath) {
      sendJson(res, 403, { error: 'Access denied' });
      return;
    }
    sendFile(res, filePath, 'inline');
  }

  private async upload(
    req: http.IncomingMessage,
    url: URL,
    res: http.ServerResponse,
    viewer: string,
  ): Promise<void> {
    const known = url.searchParams.get('id');
    const id = known ?? randomUUID();
    const upload = known
      ? this.uploads.get(known)
      : { viewer, filePath: this.newTransferPath(url.searchParams.get('name') ?? 'upload'), size: 0 };
    if (!upload || upload.viewer !== viewer) throw new BadRequest('No such upload', 404);
    if (known && Number(url.searchParams.get('offset')) !== upload.size) {
      throw new BadRequest('Not the next piece of the upload', 409);
    }
    this.uploads.set(id, upload);
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(upload.filePath, { flags: 'a' });
      const fail = (err: Error) => {
        // A piece that broke off is never continued: what is on disk is not known.
        this.uploads.delete(id);
        out.destroy();
        reject(err);
      };
      req.on('data', (chunk: Buffer) => {
        upload.size += chunk.length;
        if (upload.size > MAX_UPLOAD_BYTES) fail(new BadRequest('Upload too large', 413));
      });
      req.pipe(out);
      out.on('finish', resolve);
      out.on('error', fail);
      req.on('error', fail);
      req.on('aborted', () => fail(new BadRequest('The upload broke off')));
    });
    sendJson(res, 200, { id, filePath: upload.filePath });
  }

  private async savePath(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJson(req, 64 * 1024);
    const name = typeof body.defaultName === 'string' ? body.defaultName : 'download';
    sendJson(res, 200, { filePath: this.newTransferPath(name) });
  }

  private download(url: URL, res: http.ServerResponse): void {
    const requested = url.searchParams.get('path') ?? '';
    const root = path.resolve(this.options.transferDir);
    const filePath = path.resolve(requested);
    // Only what the bridge itself handed out: never an arbitrary path on the machine.
    if (!filePath.startsWith(root + path.sep)) {
      sendJson(res, 403, { error: 'Access denied' });
      return;
    }
    sendFile(res, filePath, 'attachment');
  }

  /** A fresh path in the transfer directory that keeps the file's own name. */
  private newTransferPath(name: string): string {
    const dir = path.join(this.options.transferDir, randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(name).replace(/[\\/:*?"<>|\0]/g, '_') || 'file';
    return path.join(dir, base);
  }
}

/** The viewer a request comes from, by its cookie; null for one that has none yet. */
function viewerOf(req: http.IncomingMessage): string | null {
  const match = (req.headers.cookie ?? '').match(/(?:^|;\s*)colrev_viewer=([0-9a-f]{64})(?:;|$)/);
  return match ? match[1] : null;
}

/** Makes the browser a viewer. The page's scripts cannot read the id. */
function setViewer(req: http.IncomingMessage, res: http.ServerResponse): string {
  const viewer = randomBytes(32).toString('hex');
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${VIEWER_COOKIE}=${viewer}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure}`,
  );
  return viewer;
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object') return value as Record<string, unknown>;
  } catch {
    // Said below.
  }
  throw new BadRequest('The body is not a JSON object');
}

async function readJson(req: http.IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  return parseObject((await readBody(req, limit)).toString('utf-8'));
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new BadRequest('The URL does not decode');
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function sendFile(
  res: http.ServerResponse,
  filePath: string,
  disposition: 'inline' | 'attachment',
): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  if (!stat.isFile()) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  const name = path.basename(filePath);
  res.writeHead(200, {
    'Content-Type':
      CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).pipe(res);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        // Read on, and drop it: an answer to a request cut short would be lost.
        chunks.length = 0;
        reject(new BadRequest('Request body too large', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
