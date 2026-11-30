import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebBridge } from './web-bridge';

let dir: string;
let bridge: WebBridge;
let base: string;
/** Lets everything through; a test refuses, or narrows the audience, itself. */
let guard: { check: (...a: unknown[]) => void; begin: () => void; audience: () => string | null };

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-bridge-'));
  fs.mkdirSync(path.join(dir, 'projects', 'p1', 'data', 'pdfs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects', 'p1', 'data', 'pdfs', 'a b#1.pdf'), '%PDF-1.4 fake');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'secret');
  guard = { check: () => {}, begin: () => {}, audience: () => null };
  bridge = new WebBridge({
    port: 0,
    transferDir: path.join(dir, 'transfer'),
    guard,
    waitMs: 50,
    resolvePdf: (projectId, relativePath) => {
      const root = path.join(dir, 'projects', projectId);
      const resolved = path.resolve(root, relativePath);
      return resolved.startsWith(root + path.sep) ? resolved : null;
    },
  });
  const port = await bridge.listen();
  base = `http://127.0.0.1:${port}/__bridge`;
});

afterEach(async () => {
  await bridge.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function invoke(channel: string, ...args: unknown[]) {
  const res = await fetch(`${base}/invoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel, args }),
  });
  return res.json();
}

describe('WebBridge /invoke', () => {
  it('runs the registered handler with the arguments and returns its value', async () => {
    bridge.register('math:add', async (_event, a: number, b: number) => a + b);
    expect(await invoke('math:add', 2, 3)).toEqual({ ok: true, value: 5 });
  });

  it('reports a thrown error with the text ipcRenderer.invoke rejects with', async () => {
    bridge.register('boom', async () => {
      throw new Error('nope');
    });
    expect(await invoke('boom')).toEqual({
      ok: false,
      error: { message: "Error invoking remote method 'boom': Error: nope" },
    });
  });

  it('refuses a channel nothing registered', async () => {
    expect(await invoke('missing')).toMatchObject({ ok: false });
  });

  it('never serves the GitHub token, even when its handler is registered', async () => {
    bridge.register('auth:get-token', async () => 'gho_secret');
    const response = await invoke('auth:get-token');
    expect(response).toMatchObject({ ok: false });
    expect(JSON.stringify(response)).not.toContain('gho_secret');
  });
});

describe('WebBridge viewers', () => {
  const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0];

  it('knows a browser by a cookie its scripts cannot read', async () => {
    const first = await fetch(`${base}/hello`, { headers: { 'x-forwarded-proto': 'https' } });
    expect(first.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict;.*; Secure$/);
    const again = await fetch(`${base}/hello`, { headers: { cookie: cookieOf(first) } });
    expect(again.headers.get('set-cookie')).toBeNull();
  });

  it('runs no handler the guard refuses, and gives it the viewer', async () => {
    let ran = false;
    const seen: unknown[] = [];
    bridge.register('thing', async () => (ran = true));
    guard.check = (viewer, channel) => {
      seen.push(viewer, channel);
      throw new Error('not yours');
    };
    const response = await invoke('thing');
    expect(response).toMatchObject({ ok: false });
    expect(JSON.stringify(response)).toContain('not yours');
    expect(ran).toBe(false);
    expect(seen).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), 'thing']);
  });

  it.each(['cross-site', 'same-site'])('refuses a %s page', async (site) => {
    bridge.register('thing', async () => 'ran');
    const res = await fetch(`${base}/invoke`, {
      method: 'POST',
      headers: { 'sec-fetch-site': site },
      body: JSON.stringify({ channel: 'thing', args: [] }),
    });
    expect(res.status).toBe(403);
  });
});

describe('WebBridge long and large calls', () => {
  const cookie = `colrev_viewer=${'a'.repeat(64)}`;
  const as = (who: string) => ({ headers: { cookie: who } });
  const post = (body: unknown, who = cookie) =>
    fetch(`${base}/invoke`, { method: 'POST', body: JSON.stringify(body), ...as(who) });

  it('answers pending before a proxy gives up, then the result, to that viewer alone', async () => {
    let finish!: (value: string) => void;
    bridge.register('slow', () => new Promise((resolve) => (finish = resolve)));
    const { pending } = (await (await post({ channel: 'slow', args: [] })).json()) as { pending: string };
    const result = (who = cookie) => fetch(`${base}/result?id=${pending}`, as(who));
    expect(await (await result()).json()).toEqual({ pending });
    expect((await result(`colrev_viewer=${'b'.repeat(64)}`)).status).toBe(404);
    finish('done');
    expect(await (await result()).json()).toEqual({ ok: true, value: 'done' });
    // Kept: the answer may not have reached the page.
    expect(await (await result()).json()).toEqual({ ok: true, value: 'done' });
  });

  it('takes a call uploaded in pieces, in order, from the viewer who uploaded it', async () => {
    bridge.register('echo', async (_event, value) => value);
    const send = async (query: string, body: string, who = cookie) =>
      fetch(`${base}/upload?${query}`, { method: 'POST', body, ...as(who) });
    const text = JSON.stringify({ channel: 'echo', args: ['xyz'] });
    const { id, filePath } = (await (await send('name=c', text.slice(0, 5))).json()) as Record<string, string>;
    expect((await send(`id=${id}&offset=9`, 'x')).status).toBe(409);
    const other = `colrev_viewer=${'b'.repeat(64)}`;
    expect((await send(`id=${id}&offset=5`, 'x', other)).status).toBe(404);
    expect((await send(`id=${id}&offset=5`, text.slice(5))).status).toBe(200);
    expect((await post({ upload: id }, other)).status).toBe(404);
    expect(await (await post({ upload: id })).json()).toEqual({ ok: true, value: 'xyz' });
    expect(fs.existsSync(filePath)).toBe(false);
    expect((await post({ upload: id })).status).toBe(404);
  });

  it('refuses what makes no sense as the caller’s mistake', async () => {
    const invokeWith = (body: string) => fetch(`${base}/invoke`, { method: 'POST', body });
    expect((await invokeWith('{')).status).toBe(400);
    expect((await invokeWith('null')).status).toBe(400);
    expect((await fetch(`${base}/pdf/p/%E0%A4%A`)).status).toBe(400);
  });
});

describe('WebBridge /events', () => {
  it('streams each broadcast to connected clients', async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/events`, { signal: controller.signal });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    // The connected comment arrives first; then broadcast and read until the event shows up.
    text += decoder.decode((await reader.read()).value);
    bridge.broadcast('colrev:log', 'hello');
    while (!text.includes('colrev:log')) text += decoder.decode((await reader.read()).value);
    const data = text.split('\n').find((line) => line.startsWith('data: '))!;
    expect(JSON.parse(data.slice('data: '.length))).toEqual({
      channel: 'colrev:log',
      args: ['hello'],
    });
    controller.abort();
  });
});

describe('WebBridge files', () => {
  it('serves a project PDF, with each path segment URL-encoded', async () => {
    const res = await fetch(`${base}/pdf/p1/data/pdfs/${encodeURIComponent('a b#1.pdf')}?v=2`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(await res.text()).toBe('%PDF-1.4 fake');
  });

  it('refuses a PDF path that leaves the project', async () => {
    const res = await fetch(`${base}/pdf/p1/${encodeURIComponent('../../secret.txt')}`);
    expect(res.status).toBe(403);
  });

  it('stores an upload in the transfer directory under its own base name', async () => {
    const res = await fetch(`${base}/upload?name=${encodeURIComponent('../evil.zip')}`, {
      method: 'POST',
      body: 'zip bytes',
    });
    const { filePath } = (await res.json()) as { filePath: string };
    expect(path.basename(filePath)).toBe('evil.zip');
    expect(filePath.startsWith(path.join(dir, 'transfer') + path.sep)).toBe(true);
    expect(fs.readFileSync(filePath, 'utf-8')).toBe('zip bytes');
  });

  it('downloads a file written to a path it handed out, and nothing else', async () => {
    const saved = await fetch(`${base}/save-path`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultName: 'export.zip' }),
    });
    const { filePath } = (await saved.json()) as { filePath: string };
    fs.writeFileSync(filePath, 'exported');

    const ok = await fetch(`${base}/download?path=${encodeURIComponent(filePath)}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-disposition')).toContain('attachment');
    expect(await ok.text()).toBe('exported');

    const outside = path.join(dir, 'secret.txt');
    const denied = await fetch(`${base}/download?path=${encodeURIComponent(outside)}`);
    expect(denied.status).toBe(403);
    const sneaky = path.join(dir, 'transfer', '..', 'secret.txt');
    const alsoDenied = await fetch(`${base}/download?path=${encodeURIComponent(sneaky)}`);
    expect(alsoDenied.status).toBe(403);
  });
});
