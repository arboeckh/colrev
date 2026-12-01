import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import {
  test as baseTest,
  expect,
  SnapshotCache,
  SNAPSHOT_SOURCE_ROOTS,
  ALICE,
  DEFAULT_PROJECT_ID,
} from '../fixtures/test-workspace.fixture';
import { TestWorkspace } from '../lib/test-workspace';
import { createDevBranches } from '../helpers/multi-reviewer';
import * as fs from 'fs';
import { clickWhenEnabled } from '../helpers/test-utils';
import type { Page } from '@playwright/test';

const CACHE_DIR = path.join(os.homedir(), '.cache', 'colrev-test-fixtures');
const BACKEND_TIMEOUT = 45_000;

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

async function openReview(window: Page): Promise<void> {
  await window.waitForSelector('#app', { timeout: 15_000 });
  await window.waitForSelector('h2:has-text("Reviews")', { timeout: 15_000 });
  await window.waitForFunction(
    () => (self as any).__pinia__?._s.get('backend')?.status === 'running',
    { timeout: BACKEND_TIMEOUT },
  );
  const projectRow = window.locator('[data-testid="project-row-lit-review"]');
  await projectRow.waitFor({ state: 'visible', timeout: 30_000 });
  await projectRow.click();
  await window.waitForFunction(() => location.hash.includes('/project/lit-review'), {
    timeout: 15_000,
  });
  await waitForBranch(window, 'dev');
}

async function waitForBranch(window: Page, prefix: string, timeout = 60_000): Promise<void> {
  await window.waitForFunction(
    (expected) => {
      const branch = (self as any).__pinia__?._s.get('git')?.currentBranch as string | undefined;
      return typeof branch === 'string' && branch.startsWith(expected);
    },
    prefix,
    { timeout },
  );
}

async function gotoStep(window: Page, step: string): Promise<void> {
  await window.evaluate((to) => {
    location.hash = location.hash.replace(/\/project\/([^/]+).*$/, `/project/$1${to}`);
  }, step);
}

/**
 * ADR 0007: work is committed, and then pushed, without anyone pressing Save.
 * The fixture turns auto-save off for every other spec, so this one starts
 * from the manual behaviour and switches it on from the sync menu.
 */
test.describe('auto-save', () => {
  test('work is saved and shared without a click once auto-save is on', async ({
    workspace,
    window,
  }) => {
    test.setTimeout(300_000);
    const project = path.join(workspace.userDataDir, 'projects', ALICE.login, DEFAULT_PROJECT_ID);
    const bare = workspace.bareRemotePath(ALICE.login, DEFAULT_PROJECT_ID);
    const pushButton = window.locator('[data-testid="push-button"]');
    const dialog = '[data-testid="branch-switch-blocked-dialog"]';

    // Unsaved work from before the app was opened.
    fs.writeFileSync(path.join(project, 'notes.md'), 'Notes kept next to the review.\n');
    const headBefore = git(project, ['rev-parse', 'HEAD']);

    await openReview(window);

    // --- Off: the work waits for a click, for as long as nobody makes one ---
    await expect(pushButton).toContainText('Save (1)', { timeout: 30_000 });
    await window.waitForTimeout(8_000);
    await expect(pushButton).toContainText('Save (1)');
    expect(git(project, ['status', '--porcelain'])).not.toBe('');
    expect(git(project, ['rev-parse', 'HEAD'])).toBe(headBefore);

    // --- On: it is committed, named as automatic, and pushed -----------------
    await window.evaluate(() => {
      localStorage.removeItem('sync.autoPush');
      (self as any).__pinia__._s.get('sync').loadPreferences();
    });
    await window.click('[data-testid="sync-status-indicator"]');
    // Dispatched rather than clicked: an unfocused (COLREV_BACKGROUND) window
    // does not run the frame that positions the menu, so the item never
    // enters the viewport there. The item's own handler is what runs.
    await window.locator('[data-testid="toggle-auto-save"]').dispatchEvent('click');
    await expect
      .poll(() => window.evaluate(() => localStorage.getItem('sync.autoSave')))
      .toBe('true');
    await window.keyboard.press('Escape');

    await expect
      .poll(() => git(project, ['status', '--porcelain']), { timeout: 30_000 })
      .toBe('');
    expect(git(project, ['log', '-1', '--format=%s'])).toBe('Auto-save: notes.md');
    await expect
      .poll(() => git(bare, ['rev-parse', 'dev']), { timeout: 30_000 })
      .toBe(git(project, ['rev-parse', 'HEAD']));
    await expect(pushButton).not.toContainText('Save');

    // --- A review: decisions are held while screening, saved on the way out --
    await gotoStep(window, '/prescreen');
    await window.waitForSelector('[data-testid="reviewer-a-selector"]', { timeout: 30_000 });
    await window.click('[data-testid="reviewer-a-selector"] button[role="combobox"]');
    await window.click('[data-testid="reviewer-option-alice"]');
    await window.click('[data-testid="reviewer-b-selector"] button[role="combobox"]');
    await window.click('[data-testid="reviewer-option-bob"]');
    await clickWhenEnabled(window, '[data-testid="launch-managed-task-btn"]', 10_000);
    await window.waitForSelector('[data-testid="workflow-phase-review"]:not([disabled])', {
      timeout: 60_000,
    });
    await window.click('[data-testid="workflow-phase-review"]');
    await window.waitForSelector('[data-testid="prescreen-record-card"]', { timeout: 30_000 });
    await waitForBranch(window, 'review/');
    const reviewerBranch = git(project, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const reviewerHeadBefore = git(project, ['rev-parse', 'HEAD']);

    await clickWhenEnabled(window, '[data-testid="prescreen-btn-include"]', 60_000);
    await expect
      .poll(() => git(project, ['status', '--porcelain']), { timeout: 30_000 })
      .not.toBe('');

    // Held: a commit here would queue ahead of the reviewer's next decisions.
    await window.waitForTimeout(8_000);
    expect(git(project, ['status', '--porcelain'])).not.toBe('');
    expect(git(project, ['rev-parse', 'HEAD'])).toBe(reviewerHeadBefore);

    // Leaving the review switches back to dev. The decision is saved and
    // shared on the way out, and nobody is asked to choose.
    await window.evaluate((selector) => {
      (self as any).__dialogSeen = false;
      new MutationObserver(() => {
        if (document.querySelector(selector)) (self as any).__dialogSeen = true;
      }).observe(document.body, { childList: true, subtree: true });
    }, dialog);
    await gotoStep(window, '');
    await waitForBranch(window, 'dev');

    expect(await window.evaluate(() => (self as any).__dialogSeen)).toBe(false);
    expect(git(project, ['status', '--porcelain'])).toBe('');
    expect(git(project, ['stash', 'list'])).toBe('');
    expect(git(project, ['log', '-1', '--format=%s', reviewerBranch])).toBe(
      'Auto-save: records.bib',
    );
    await expect
      .poll(() => git(bare, ['rev-parse', reviewerBranch]), { timeout: 60_000 })
      .toBe(git(project, ['rev-parse', reviewerBranch]));
  });
});
