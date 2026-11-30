import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import {
  ALICE, backendStatus, createReview, expect, expectBackend, invoke, knownBug, openApp, rpc, test,
} from './preview.fixture';

// What is different in an agentixxx preview: the machine's git identity, a proxy with limits
// in front, main-process restarts, several viewers, and a link that opens the app to anyone.

/* eslint-disable @typescript-eslint/no-explicit-any */

test('commits and the review name the signed-in account', async ({ app, preview }, info) => {
  const id = await createReview(app, 'Identity Review');
  const repo = preview.project(ALICE.login, id);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, 'settings.json'), 'utf-8'));
  const authors = preview.git(repo, 'log', '--format=%an').split('\n');
  expect(authors.length).toBeGreaterThan(0);
  await knownBug(info, 'the review and its commits name the machine (agentixxx), not the person',
    () => settings.project.authors[0].name === 'agentixxx' && authors.includes('agentixxx'));
});

test('a call longer than the proxy waits', async ({ app, preview }, info) => {
  const pid = preview.backendPid();
  process.kill(pid, 'SIGSTOP');
  const thaw = setTimeout(() => process.kill(pid, 'SIGCONT'), 9_000);
  const { ms } = preview.limits;
  preview.limits.ms = 6_000;
  let answer: unknown;
  try {
    answer = await rpc(app, 'list_projects', {}).catch((err: Error) => err.message);
  } finally {
    preview.limits.ms = ms;
    clearTimeout(thaw);
    process.kill(pid, 'SIGCONT');
  }
  await knownBug(info, 'a call over 100 s is reported as failed (524) while the app still runs it',
    () => String(answer).includes('HTTP 524'));
});

test('an open page when the main process restarts', async ({ app, preview }, info) => {
  await preview.restartMain();
  await app.waitForTimeout(15_000);
  const status = await backendStatus(app);
  // The app works again for anyone who opens it now.
  await openApp(app, preview);
  await knownBug(info, 'an open page stays without a backend after a main-process restart',
    () => status === 'stopped');
});

test("one viewer's backend restart", async ({ app, context, preview }, info) => {
  const other = await context.newPage();
  await openApp(other, preview);
  await other.evaluate(() => (window as any).__pinia__._s.get('backend').restart());
  await expectBackend(other, 'running');
  await app.waitForTimeout(10_000);
  const status = await backendStatus(app);
  await knownBug(info, "one viewer's backend restart leaves the others without a backend",
    () => status === 'stopped');
});

test('a PDF of 55 MB', async ({ app }, info) => {
  const error = await app.evaluate(async () => {
    const content = 'A'.repeat(Math.ceil((55 * 1024 ** 2 * 4) / 3));
    return (window as any).colrev.call('ping', { content }).then(() => '', (e: Error) => e.message);
  });
  await knownBug(info, 'a PDF over 48 MB cannot be uploaded (HTTP 500: 64 MB limit on a call)',
    () => error.includes('HTTP 500'));
});

test('a zip of 130 MB of PDFs', async ({ app }, info) => {
  const status = await app.evaluate(async () => {
    const body = new Blob([new Uint8Array(130 * 1024 ** 2)]);
    return (await fetch('/__bridge/upload?name=pdfs.zip', { method: 'POST', body })).status;
  });
  await knownBug(info, "a zip over Cloudflare's 100 MB cannot be imported", () => status === 413);
});

test('the GitHub token cannot be asked for', async ({ app }) => {
  expect((await invoke(app, 'auth:get-token')).ok).toBe(false);
});

test('git sends the token to GitHub only', async ({ app }) => {
  // Another host is never even contacted.
  let contacted = 0;
  const server = http.createServer((_req, res) => {
    contacted += 1;
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const cloneUrl = `http://127.0.0.1:${port}/x.git`;
  const answer = await invoke(app, 'github:clone-repo', { cloneUrl, projectId: 'elsewhere' });
  server.close();
  expect(answer.value).toEqual({ success: false, error: 'Not a GitHub URL' });
  expect(contacted).toBe(0);
});

test('a visitor cannot act as the signed-in account', async ({ app, browser, preview }) => {
  const id = await createReview(app, 'Visited Review');
  const context = await browser.newContext();
  const visitor = await context.newPage();
  await openApp(visitor, preview);
  const project = preview.project(ALICE.login, id);
  for (const [channel, ...args] of [
    ['github:list-colrev-repos'],
    ['github:add-collaborator', { remoteUrl: 'https://github.com/a/b', username: 'x' }],
    ['git:push', project],
    ['git:delete-remote-branch', project, 'dev'],
    ['auth:logout'],
  ] as [string, ...unknown[]][]) {
    expect(await invoke(visitor, channel, ...args), channel).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('another browser') },
    });
  }
  // The review itself is open to them.
  expect(await rpc(visitor, 'get_status', { project_id: id })).toMatchObject({ success: true });
  await context.close();
  expect((await invoke(app, 'git:push', project)).value).toMatchObject({ success: true });
});

test('the PDF route serves the PDFs of a project only', async ({ app, preview }) => {
  const outside = path.join(preview.root, 'outside.pdf');
  fs.writeFileSync(outside, 'outside');
  const project = path.join(preview.userData, 'projects', ALICE.login, 'files');
  const dir = path.join(project, 'data/pdfs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.pdf'), 'inside');
  fs.writeFileSync(path.join(project, 'settings.json'), '{}');
  fs.symlinkSync(outside, path.join(dir, 'link.pdf'));
  const get = (file: string) => app.request.get(`${preview.url}/__bridge/pdf/files/${file}`);
  const [pdf, settings, link] = [await get('data/pdfs/a.pdf'), await get('settings.json'), await get('data/pdfs/link.pdf')];
  fs.rmSync(project, { recursive: true });
  expect(await pdf.text()).toBe('inside');
  expect(settings.status()).toBe(403);
  expect(link.status()).toBe(403);
});

test('an export is written to the transfer directory only', async ({ app, preview }) => {
  const id = await createReview(app, 'Write Review');
  const target = path.join(preview.root, 'elsewhere.zip');
  await expect(rpc(app, 'export_pdfs', { project_id: id, output_path: target })).rejects.toThrow(/transfer/);
  expect(fs.existsSync(target)).toBe(false);
});

test('requests that make no sense', async ({ app, preview }, info) => {
  const undecodable = await app.request.get(`${preview.url}/__bridge/pdf/x/%E0%A4%A`);
  const notJson = await app.request.post(`${preview.url}/__bridge/invoke`, {
    data: '{',
    headers: { 'content-type': 'text/plain' },
  });
  await knownBug(info, 'a malformed request is a server error (500), not a 400',
    () => undecodable.status() === 500 && notJson.status() === 500);
});
