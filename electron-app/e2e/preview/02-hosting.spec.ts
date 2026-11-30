import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import {
  ALICE, createReview, expect, expectBackend, invoke, openApp, rpc, test,
} from './preview.fixture';

// What is different in an agentixxx preview: the machine's git identity, a proxy with limits
// in front, main-process restarts, several viewers, and a link that opens the app to anyone.

/* eslint-disable @typescript-eslint/no-explicit-any */

test('commits and the review name the signed-in account', async ({ app, preview }) => {
  const id = await createReview(app, 'Identity Review');
  const repo = preview.project(ALICE.login, id);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, 'settings.json'), 'utf-8'));
  expect(settings.project.authors[0].name).toBe(ALICE.name);
  const people = preview.git(repo, 'log', '--all', '--format=%an%n%cn').split('\n');
  expect(people).toContain(ALICE.name);
  expect(people).not.toContain('agentixxx');
});

test('a call longer than the proxy waits', async ({ app, preview }) => {
  const pid = preview.backendPid();
  process.kill(pid, 'SIGSTOP');
  const thaw = setTimeout(() => process.kill(pid, 'SIGCONT'), 32_000);
  const { ms } = preview.limits;
  // Past the bridge's own 20 s, short of the call.
  preview.limits.ms = 25_000;
  try {
    // Not a method of the `fast` class, which has a timeout of its own.
    const answer = await rpc(app, 'init_project', { project_id: 'slow-review', title: 'Slow', review_type: 'colrev.literature_review' });
    expect(answer).toMatchObject({ success: true });
  } finally {
    preview.limits.ms = ms;
    clearTimeout(thaw);
    process.kill(pid, 'SIGCONT');
  }
});

test('an open page when the main process restarts', async ({ app, preview }) => {
  const before = preview.backendPid();
  await preview.restartMain();
  await expect.poll(() => preview.backendPid(false), { timeout: 60_000 }).not.toBe(0);
  expect(preview.backendPid()).not.toBe(before);
  await expectBackend(app, 'running', 30_000);
  expect(await rpc(app, 'list_projects', {})).toMatchObject({ success: true });
});

test("one viewer's backend restart", async ({ app, context, preview }) => {
  const other = await context.newPage();
  await openApp(other, preview);
  const before = preview.backendPid();
  await other.evaluate(() => (window as any).__pinia__._s.get('backend').restart());
  await expectBackend(other, 'running');
  await expectBackend(app, 'running', 30_000);
  expect(preview.backendPid()).not.toBe(before);
  expect(await rpc(app, 'list_projects', {})).toMatchObject({ success: true });
});

test('a PDF of 80 MB', async ({ app, preview }) => {
  const id = await createReview(app, 'Large Review');
  // Over Cloudflare's 100 MB as the call that carries it, in base64.
  const answer = await app.evaluate(async (project_id) => {
    const content = 'A'.repeat(Math.ceil((80 * 1024 ** 2) / 3) * 4);
    const store = (window as any).__pinia__._s.get('backend');
    return store.callUntyped('upload_search_file', { project_id, filename: 'large.bib', content, encoding: 'base64' })
      .then(() => '', (err: Error) => err.message);
  }, id);
  expect(answer).toBe('');
  const file = path.join(preview.project(ALICE.login, id), 'data/search/large.bib');
  expect(fs.statSync(file).size).toBeGreaterThanOrEqual(80 * 1024 ** 2);
});

test('a zip of 130 MB of PDFs', async ({ app, preview }) => {
  const zip = path.join(preview.root, 'large.zip');
  fs.writeFileSync(zip, crypto.randomBytes(130 * 1024 ** 2));
  const chooser = app.waitForEvent('filechooser');
  const opened = app.evaluate(() => (window as any).fileOps.openDialog({}));
  await (await chooser).setFiles(zip);
  const { success, filePath } = await opened;
  expect(success).toBe(true);
  expect(fs.readFileSync(filePath).equals(fs.readFileSync(zip))).toBe(true);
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

test('requests that make no sense', async ({ app, preview }) => {
  const undecodable = await app.request.get(`${preview.url}/__bridge/pdf/x/%E0%A4%A`);
  const notJson = await app.request.post(`${preview.url}/__bridge/invoke`, {
    data: '{',
    headers: { 'content-type': 'text/plain' },
  });
  expect([undecodable.status(), notJson.status()]).toEqual([400, 400]);
});
