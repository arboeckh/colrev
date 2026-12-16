import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import {
  test as baseTest,
  expect,
  switchAccount,
  SnapshotCache,
  SNAPSHOT_SOURCE_ROOTS,
  ALICE,
  BOB,
  DEFAULT_PROJECT_ID,
} from '../fixtures/test-workspace.fixture';
import { TestWorkspace } from '../lib/test-workspace';
import { clickWhenEnabled } from '../helpers/test-utils';
import { createDevBranches, prescreenDecide, type Decision } from '../helpers/multi-reviewer';
import type { Page } from '@playwright/test';

const CACHE_DIR = path.join(os.homedir(), '.cache', 'colrev-test-fixtures');
const BACKEND_TIMEOUT = 45_000;
/** The stopping rule's n: two irrelevant records in a row. */
const STOP_AFTER = 2;

/**
 * A prescreen ranked with ASReview, driven through the UI from the launch to
 * the end of the round (`plans/asreview-prescreen.md`): the Launch panel's
 * "Rank with ASReview", the ranked queue, the stopping rule's progress,
 * "Stop screening", and the round's end — finishing alone, or reconciling a
 * pair, with the records nobody read excluded as not screened.
 *
 * Starts from post-preprocessing (the records at md_processed on dev).
 */
const test = baseTest.extend({
  workspace: async ({}, use, testInfo) => {
    const safeName = testInfo.title.replace(/[^a-zA-Z0-9-]/g, '-').substring(0, 80);
    const ws = new TestWorkspace(safeName);
    new SnapshotCache({ cacheDir: CACHE_DIR, sourceRoots: SNAPSHOT_SOURCE_ROOTS })
      .load('post-preprocessing', ws.root);
    createDevBranches(ws);
    await use(ws);
  },
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function countStatuses(bib: string, status: string): number {
  return (bib.match(new RegExp(`colrev_status\\s*=\\s*\\{${status}\\}`, 'g')) ?? []).length;
}

function projectPath(workspace: TestWorkspace, login: string): string {
  return path.join(workspace.userDataDir, 'projects', login, DEFAULT_PROJECT_ID);
}

async function waitForBackendReady(window: Page): Promise<void> {
  await window.waitForFunction(
    () => {
      // @ts-expect-error pinia on window
      const pinia = window.__pinia__;
      return pinia?._s.get('backend')?.status === 'running';
    },
    { timeout: BACKEND_TIMEOUT },
  );
}

async function waitForBranch(window: Page, expected: string, timeout = 60_000) {
  await window.waitForFunction(
    (want) => {
      const branch = (self as any).__pinia__?._s.get('git')?.currentBranch as string | undefined;
      if (typeof branch !== 'string') return false;
      return want.endsWith('/') ? branch.startsWith(want) : branch === want;
    },
    expected,
    { timeout },
  );
}

async function openPrescreen(window: Page): Promise<void> {
  const projectRow = window.locator('[data-testid="project-row-lit-review"]');
  await projectRow.waitFor({ state: 'visible', timeout: 30_000 });
  await projectRow.click();
  await window.waitForFunction(() => location.hash.includes('/project/lit-review'), {
    timeout: 15_000,
  });
  await waitForBranch(window, 'dev', 30_000);
  await window.evaluate(() => {
    location.hash = location.hash.replace(/\/project\/([^/]+).*$/, '/project/$1/prescreen');
  });
  await window.waitForSelector('[data-testid="managed-review-prescreen"]', { timeout: 30_000 });
}

/** Choose "Rank with ASReview" with the test's stopping rule, on the Launch panel. */
async function chooseAsreview(window: Page): Promise<void> {
  await window.click('[data-testid="prescreen-ranking-asreview"]');
  await window.fill('[data-testid="prescreen-stopping-n"]', String(STOP_AFTER));
}

async function launchAndEnterReview(window: Page, reviewerBranch: string): Promise<void> {
  await clickWhenEnabled(window, '[data-testid="launch-managed-task-btn"]', 10_000);
  await window.waitForSelector('[data-testid="workflow-phase-review"]:not([disabled])', {
    timeout: 120_000,
  });
  await window.click('[data-testid="workflow-phase-review"]');
  await enterRankedQueue(window, reviewerBranch);
}

async function enterRankedQueue(window: Page, reviewerBranch: string): Promise<void> {
  await window.waitForSelector('[data-testid="prescreen-page"]', { timeout: 30_000 });
  await waitForBranch(window, reviewerBranch);
  await window.waitForSelector('[data-testid="prescreen-record-card"]', { timeout: 120_000 });
  await window.waitForSelector('[data-testid="prescreen-ranking-bar"]', { timeout: 30_000 });
}

/**
 * Decide the records shown, in order, until the stopping rule fires; then
 * stop. Returns the records decided and how many were left unread.
 */
async function screenUntilStopped(
  window: Page,
  decisions: Decision[],
): Promise<{ decided: Map<string, Decision>; notScreened: number }> {
  const decide = prescreenDecide(60_000);
  const decided = new Map<string, Decision>();
  // Random order until the model has an inclusion and an exclusion.
  await expect(window.locator('[data-testid="prescreen-random-phase"]')).toBeVisible();
  await expect(window.locator('[data-testid="prescreen-find-relevant-btn"]')).toBeVisible();

  for (const decision of decisions) {
    const id = (await window.textContent('[data-testid="prescreen-record-id"]'))!.trim();
    await decide(window, decision);
    decided.set(id, decision);
    await window.waitForFunction(
      (prev) =>
        (document.querySelector('[data-testid="prescreen-record-id"]')?.textContent ?? '').trim() !==
        prev,
      id,
      { timeout: 30_000 },
    );
  }

  const progress = window.locator('[data-testid="prescreen-stopping-progress"]');
  await expect(progress).toHaveText(`${STOP_AFTER} of ${STOP_AFTER} irrelevant in a row`, {
    timeout: 30_000,
  });
  // Both labels exist: ASReview ranks the rest.
  await expect(window.locator('[data-testid="prescreen-ranked-phase"]')).toBeVisible({
    timeout: 30_000,
  });

  const remaining = Number(
    (await window.textContent('[data-testid="prescreen-remaining-count"]'))?.match(/\d+/)?.[0],
  );
  expect(remaining).toBeGreaterThan(0);

  await clickWhenEnabled(window, '[data-testid="prescreen-stop-btn"]', 30_000);
  const description = window.locator('[data-testid="prescreen-stop-description"]');
  await expect(description).toContainText(`${remaining} record`);
  // The rule fired: no warning about stopping early.
  await expect(window.locator('[data-testid="prescreen-stop-early-warning"]')).toHaveCount(0);
  await clickWhenEnabled(window, '[data-testid="prescreen-stop-confirm"]', 10_000);

  await window.waitForSelector('[data-testid="prescreen-complete"]', { timeout: 60_000 });
  await expect(window.locator('[data-testid="prescreen-stopped-title"]')).toHaveText(
    'Screening stopped',
  );
  await expect(window.locator('[data-testid="prescreen-complete-unread"]')).toHaveText(
    String(remaining),
  );
  return { decided, notScreened: remaining };
}

type AuditRow = { record_id: string; resolved_status: string; exclusion_source: string | null };

function lastAudit(project: string): { records: AuditRow[]; screening?: Record<string, unknown> } {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(project, 'colrev_app.json'), 'utf-8'),
  );
  return manifest.reconciliation_audit.at(-1);
}

test.describe('prescreen ranked with ASReview', () => {
  test('alone: launch with ASReview, stop when the rule fires, finish', async ({
    workspace,
    electronApp,
    window,
  }) => {
    test.setTimeout(420_000);
    const aliceProject = projectPath(workspace, ALICE.login);

    await window.waitForSelector('#app', { timeout: 15_000 });
    await waitForBackendReady(window);
    await openPrescreen(window);

    // --- Launch ---------------------------------------------------------
    await window.waitForSelector('[data-testid="review-mode-alone"]', { timeout: 30_000 });
    await window.click('[data-testid="review-mode-alone"]');
    await expect(
      window.locator('[data-testid="prescreen-ranking-dataset_order"]'),
    ).toHaveAttribute('aria-checked', 'true');
    await chooseAsreview(window);
    const roundSize = countStatuses(
      fs.readFileSync(path.join(aliceProject, 'data', 'records.bib'), 'utf-8'),
      'md_processed',
    );
    expect(roundSize).toBeGreaterThan(STOP_AFTER + 1);
    await launchAndEnterReview(window, 'review/prescreen/');
    await workspace.markPhase(electronApp, 'solo-launched');

    // The choice is the project's default now, frozen into the task.
    const manifest = JSON.parse(
      fs.readFileSync(path.join(aliceProject, 'colrev_app.json'), 'utf-8'),
    );
    expect(manifest.app_settings.prescreen).toMatchObject({
      ranking: 'asreview',
      stopping: { n: STOP_AFTER },
    });
    expect(manifest.managed_tasks.at(-1).prescreen).toMatchObject({ ranking: 'asreview' });

    // --- Screen until the rule fires, and stop ---------------------------
    const { decided, notScreened } = await screenUntilStopped(window, [
      'include',
      'exclude',
      'exclude',
    ]);
    expect(decided.size + notScreened).toBe(roundSize);
    await expect(window.locator('[data-testid="prescreen-stopped-text"]')).toContainText(
      'Finishing the prescreen excludes them as not screened',
    );
    await workspace.markPhase(electronApp, 'solo-stopped');

    // --- Finish -----------------------------------------------------------
    await clickWhenEnabled(window, '[data-testid="prescreen-finish-solo-btn"]', 30_000);
    await window.getByText('Prescreen finished').waitFor({ state: 'visible', timeout: 120_000 });
    await waitForBranch(window, 'dev');
    await workspace.markPhase(electronApp, 'solo-finished');

    const bib = fs.readFileSync(path.join(aliceProject, 'data', 'records.bib'), 'utf-8');
    expect(countStatuses(bib, 'md_processed')).toBe(0);
    expect(countStatuses(bib, 'rev_prescreen_included')).toBe(1);
    expect(countStatuses(bib, 'rev_prescreen_excluded')).toBe(2 + notScreened);

    const audit = lastAudit(aliceProject);
    const notScreenedRows = audit.records.filter((r) => r.exclusion_source === 'not_screened');
    expect(notScreenedRows).toHaveLength(notScreened);
    for (const row of notScreenedRows) expect(decided.has(row.record_id)).toBe(false);
    expect(audit.screening).toBeDefined();

    // The finished round says how many records nobody read.
    await expect(window.locator('[data-testid="solo-finished-summary"]')).toContainText(
      `${notScreened} excluded as not screened`,
      { timeout: 30_000 },
    );
  });

  test('pair: both reviewers stop, reconciliation excludes what nobody read', async ({
    workspace,
    electronApp,
    window,
  }) => {
    test.setTimeout(600_000);
    const aliceProject = projectPath(workspace, ALICE.login);
    const bobProject = projectPath(workspace, BOB.login);

    await window.waitForSelector('#app', { timeout: 15_000 });
    await waitForBackendReady(window);
    await openPrescreen(window);

    // --- Alice launches for both, ranked with ASReview --------------------
    await window.waitForSelector('[data-testid="reviewer-a-selector"]', { timeout: 30_000 });
    await window.click('[data-testid="reviewer-a-selector"] button[role="combobox"]');
    await window.click('[data-testid="reviewer-option-alice"]');
    await window.click('[data-testid="reviewer-b-selector"] button[role="combobox"]');
    await window.click('[data-testid="reviewer-option-bob"]');
    await chooseAsreview(window);
    await launchAndEnterReview(window, `review/prescreen/`);
    await workspace.markPhase(electronApp, 'pair-launched');

    // --- Alice screens until the rule fires, stops, and shares it ---------
    const alice = await screenUntilStopped(window, ['include', 'exclude', 'exclude']);
    await expect(window.locator('[data-testid="prescreen-stopped-text"]')).toContainText(
      'unless the other reviewer includes them',
    );
    await clickWhenEnabled(window, '[data-testid="prescreen-save-to-remote"]', 10_000);
    await window.waitForFunction(
      () => !document.querySelector('[data-testid="prescreen-unsaved-hint"]'),
      { timeout: 60_000 },
    );
    await workspace.markPhase(electronApp, 'alice-stopped');

    // --- Bob screens his own ranking, stops, and shares it ----------------
    git(bobProject, ['fetch', 'origin']);
    git(bobProject, ['merge', 'origin/dev', '--ff-only']);
    await switchAccount(electronApp, BOB.login);
    await window.waitForSelector('h2:has-text("Reviews")', { timeout: 15_000 });
    await openPrescreen(window);
    await clickWhenEnabled(window, '[data-testid="workflow-phase-review"]', 60_000);
    await enterRankedQueue(window, `review/prescreen/`);
    const bob = await screenUntilStopped(window, ['include', 'exclude', 'exclude']);
    await clickWhenEnabled(window, '[data-testid="prescreen-save-to-remote"]', 10_000);
    await window.waitForFunction(
      () => !document.querySelector('[data-testid="prescreen-unsaved-hint"]'),
      { timeout: 60_000 },
    );
    await workspace.markPhase(electronApp, 'bob-stopped');

    // --- Reconcile: both stopped, so nothing is pending -------------------
    await clickWhenEnabled(window, '[data-testid="prescreen-continue-reconcile-btn"]', 60_000);
    await waitForBranch(window, 'dev');
    // The panel starts the walkthrough by itself once both reviewers are
    // through, which they are after a stop.
    const walkthrough = window.locator('[data-testid="reconcile-walkthrough"]');
    await walkthrough.waitFor({ state: 'visible', timeout: 60_000 });
    await workspace.markPhase(electronApp, 'walkthrough-open');

    const summary = window.locator('[data-testid="reconcile-not-screened-summary"]');
    await expect(summary).toBeVisible({ timeout: 30_000 });
    await expect(window.locator('[data-testid="reconcile-stopped-reviewer_a"]')).toContainText(
      `alice stopped screening when the stopping rule fired (${STOP_AFTER} irrelevant in a row)`,
    );
    await expect(window.locator('[data-testid="reconcile-stopped-reviewer_b"]')).toContainText(
      'bob stopped screening',
    );

    // Resolve whatever conflicts there are by excluding. A record one reviewer
    // included and the other never read is a conflict whose Exclude sides
    // with the reviewer who did not read it.
    const readByOne = [...alice.decided.keys(), ...bob.decided.keys()].filter(
      (id) => !alice.decided.has(id) || !bob.decided.has(id),
    );
    const includedUnreadByOther = [
      ...[...alice.decided].filter(([id, d]) => d === 'include' && !bob.decided.has(id)),
      ...[...bob.decided].filter(([id, d]) => d === 'include' && !alice.decided.has(id)),
    ].map(([id]) => id);
    const applyBtn = window.locator('[data-testid="reconcile-apply-btn"]');
    const decisionBar = window.locator('[data-testid="reconcile-decision-bar"]');
    let sawNotScreenedConflict = false;
    for (let i = 0; i < 20; i++) {
      if (await applyBtn.isVisible().catch(() => false)) break;
      await decisionBar.waitFor({ state: 'visible', timeout: 30_000 });
      const recordId = (await window.textContent('[data-testid="reconcile-record-id"]'))?.trim();
      if (recordId && includedUnreadByOther.includes(recordId)) {
        sawNotScreenedConflict = true;
        await expect(window.locator('[data-testid="reconcile-not-screened-note"]')).toBeVisible();
        await expect(window.locator('[data-testid="reconcile-btn-exclude"]')).toContainText(
          'not screened',
        );
      }
      await clickWhenEnabled(window, '[data-testid="reconcile-btn-exclude"]', 30_000);
      await window.waitForFunction(
        (prev) => {
          const txt = (
            document.querySelector('[data-testid="reconcile-record-id"]')?.textContent ?? ''
          ).trim();
          return !!document.querySelector('[data-testid="reconcile-apply-btn"]') || txt !== prev;
        },
        recordId,
        { timeout: 30_000 },
      );
    }
    expect(sawNotScreenedConflict).toBe(includedUnreadByOther.length > 0);
    console.log(
      `[asreview-pair] read by one reviewer: ${readByOne.length}, ` +
        `included and unread by the other: ${includedUnreadByOther.length}`,
    );

    await clickWhenEnabled(window, '[data-testid="reconcile-apply-btn"]', 30_000);
    await window.getByText('Reconciliation applied').waitFor({ state: 'visible', timeout: 120_000 });
    await workspace.markPhase(electronApp, 'applied');

    const bib = fs.readFileSync(path.join(bobProject, 'data', 'records.bib'), 'utf-8');
    expect(countStatuses(bib, 'md_processed')).toBe(0);

    // The records neither reviewer read are excluded as not screened.
    const audit = lastAudit(bobProject);
    const unreadByBoth = audit.records.filter((r) => r.exclusion_source === 'not_screened');
    for (const row of unreadByBoth) {
      expect(alice.decided.has(row.record_id)).toBe(false);
      expect(bob.decided.has(row.record_id)).toBe(false);
      expect(row.resolved_status).toBe('rev_prescreen_excluded');
    }
    const readIds = new Set([...alice.decided.keys(), ...bob.decided.keys()]);
    expect(unreadByBoth.length).toBe(audit.records.length - readIds.size);
    expect(Object.keys(audit.screening ?? {})).toEqual(['reviewer_a', 'reviewer_b']);
    expect(fs.existsSync(aliceProject)).toBe(true);
  });
});
