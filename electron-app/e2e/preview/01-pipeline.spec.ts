import * as fs from 'fs';
import * as path from 'path';
import { ALICE, BOB, createReview, expect, expectBackend, openApp, rpc, test } from './preview.fixture';

// The whole flow a person tries in a preview, on a machine with an empty home: a search up
// to prepared PDFs as one account, then the same review cloned by a colleague.
test.describe.configure({ mode: 'serial' });

const ID = 'pipeline-review';
// The review's pre-commit hooks build an environment on their first run, which takes minutes.
const noHooks = ['-c', 'core.hooksPath=/dev/null'];

test('a review from search to prepared PDFs', async ({ app, preview }) => {
  await createReview(app, 'Pipeline Review');

  await app.getByTestId('sidebar-search').click();
  await app.getByTestId('add-source-card').click();
  await app.getByTestId('db-tile-pubmed').click();
  await app.getByTestId('search-query-input').fill('sotatercept[Title/Abstract]');
  await app.getByTestId('submit-add-source').click();
  await app.getByTestId('run-search-pubmed').click();
  await expect(app.getByTestId('record-count-pubmed')).toBeVisible({ timeout: 60_000 });

  await app.getByTestId('sidebar-preprocessing').click();
  await app.getByTestId('preprocessing-run-all-button').click();
  await expect(app.getByTestId('view-results-button')).toBeVisible({ timeout: 90_000 });

  await app.getByTestId('sidebar-prescreen').click();
  await app.getByTestId('review-mode-alone').click();
  await app.getByTestId('launch-managed-task-btn').click();
  await app.getByTestId('continue-to-review-btn').click({ timeout: 30_000 });
  const include = app.getByTestId('prescreen-btn-include');
  const done = app.getByTestId('prescreen-complete');
  await expect(include).toBeVisible({ timeout: 30_000 });
  while (!(await done.isVisible())) {
    await include.click({ timeout: 5_000 }).catch(() => undefined);
    await app.waitForTimeout(700);
  }
  // Alone there is nobody to reconcile with: finishing applies the decisions to dev.
  await expect(app.getByTestId('workflow-phase-reconcile')).toHaveCount(0);
  await app.getByTestId('prescreen-finish-solo-btn').click({ timeout: 30_000 });
  await expect(app.getByTestId('solo-finished-summary')).toBeVisible({ timeout: 60_000 });

  await app.getByTestId('sidebar-pdfs').click();
  await app.getByTestId('pdfs-retrieve-cta').click();
  await app.getByTestId('pdfs-batch-upload-btn').click({ timeout: 90_000 });
  const names = fs.readdirSync(preview.pdfs).map((name) => path.join(preview.pdfs, name));
  await app.getByTestId('pdfs-batch-upload-input').setInputFiles(names);
  await app.getByTestId('batch-upload-submit').click({ timeout: 60_000 });
  await expect(app.getByTestId('batch-upload-submit')).toBeHidden({ timeout: 60_000 });
  const stored = path.join(preview.project(ALICE.login, ID), 'data/pdfs');
  await expect.poll(() => fs.readdirSync(stored).length, { timeout: 60_000 }).toBeGreaterThan(3);
  await expect(app.getByTestId('batch-upload-close')).toBeHidden({ timeout: 60_000 });

  const download = app.waitForEvent('download');
  await app.getByTestId('pdf-share-export').first().click();
  expect((await download).suggestedFilename()).toMatch(/\.zip$/);
  await (await download).saveAs(path.join(preview.root, 'pdfs.zip'));
  expect(preview.tracebacks()).toEqual([]);

  // What a colleague clones next.
  await app.getByTestId('push-button').click({ timeout: 10_000 }).catch(() => undefined);
  const repo = preview.project(ALICE.login, ID);
  await expect.poll(() => preview.git(repo, 'status', '--porcelain', '-b'), { timeout: 30_000 }).not.toMatch(/ahead|\nM/);

  // Reviews made before the app stopped using Docker list these steps: some need Docker,
  // others a directory in ~/.colrev that only creating a review makes.
  const settingsFile = path.join(repo, 'settings.json');
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
  settings.pdf_prep.pdf_prep_package_endpoints = [
    'colrev.ocrmypdf', 'colrev.remove_coverpage', 'colrev.remove_last_page', 'colrev.grobid_tei',
  ].map((endpoint) => ({ endpoint }));
  fs.writeFileSync(settingsFile, `${JSON.stringify(settings, null, 4)}\n`);
  preview.git(repo, ...noHooks, 'commit', '-qam', 'Steps of an older review');
  preview.git(repo, ...noHooks, 'push', '-q', 'origin', 'dev');
});

test('a colleague who clones it on a fresh home puts the PDFs back', async ({ page, preview }) => {
  const registry = JSON.parse(fs.readFileSync(preview.registry, 'utf-8'));
  registry.repos.forEach((repo: { isColrev: boolean }) => (repo.isColrev = true));
  registry.collaborators = [{ login: BOB.login, name: BOB.name, avatarUrl: '', repoFullName: `alice/${ID}` }];
  fs.writeFileSync(preview.registry, JSON.stringify(registry));
  preview.signInOnDisk(BOB);
  await preview.signIn(page.context());
  fs.rmSync(path.join(preview.userData, '.colrev'), { recursive: true, force: true });
  await preview.restartMain();
  try {
    await openApp(page, preview);
    await page.getByTestId('tab-github').click({ timeout: 30_000 });
    await page.getByTestId(`clone-repo-${ID}`).click({ timeout: 30_000 });
    await expect(page.getByTestId(`open-repo-${ID}`)).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('tab-reviews').click();
    await expect(page.getByTestId(`project-row-${ID}`)).toBeVisible({ timeout: 30_000 });
    await page.evaluate((id) => (location.hash = `#/project/${id}/pdfs`), ID);
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('pdf-share-import').first().click({ timeout: 30_000 });
    await (await chooser).setFiles(path.join(preview.root, 'pdfs.zip'));
    const stored = path.join(preview.project(BOB.login, ID), 'data/pdfs');
    await expect.poll(() => fs.existsSync(stored) && fs.readdirSync(stored).length, { timeout: 30_000 }).toBeTruthy();

    // A PDF uploaded here is also prepared, with the review's own steps.
    const { records } = await rpc(page, 'get_records', { project_id: ID });
    const missing = records.find((r: { colrev_status: string }) => r.colrev_status === 'pdf_needs_manual_retrieval');
    const name = fs.readdirSync(preview.pdfs)[0];
    const content = fs.readFileSync(path.join(preview.pdfs, name)).toString('base64');
    const upload = await rpc(page, 'upload_pdf', { project_id: ID, record_id: missing.ID, filename: name, content });
    expect(upload.prep_status, upload.prep_message).not.toBe('skipped');
    expect(preview.tracebacks()).toEqual([]);
  } finally {
    preview.signInOnDisk(ALICE);
    await preview.restartMain();
    await openApp(page, preview);
    await expectBackend(page, 'running');
  }
});
