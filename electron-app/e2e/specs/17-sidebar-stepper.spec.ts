import {
  test as baseTest,
  expect,
  seedAccounts,
  seedAliceProject,
  ALICE,
} from '../fixtures/test-workspace.fixture';
import { TestWorkspace } from '../lib/test-workspace';

const test = baseTest.extend({
  workspace: async ({}, use, testInfo) => {
    const safeName = testInfo.title.replace(/[^a-zA-Z0-9-]/g, '-').substring(0, 80);
    const ws = new TestWorkspace(safeName);
    seedAccounts(ws, [ALICE]);
    seedAliceProject(ws);
    await use(ws);
  },
});

test.describe('sidebar stepper', () => {
  test('the line between steps runs without gaps', async ({ window }, testInfo) => {
    await window.waitForSelector('h2:has-text("Reviews")', { timeout: 15_000 });
    const projectRow = window.locator('[data-testid="project-row-lit-review"]');
    await projectRow.waitFor({ state: 'visible', timeout: 30_000 });
    await projectRow.click();
    await window.waitForFunction(() => location.hash.includes('/project/lit-review'), {
      timeout: 15_000,
    });

    const rails = window.locator('[data-testid="sidebar-step-rail"]');
    await expect(rails.first()).toBeVisible({ timeout: 15_000 });
    const count = await rails.count();
    expect(count).toBeGreaterThan(1);

    await window
      .locator('nav:has([data-testid="sidebar-step-rail"])')
      .screenshot({ path: testInfo.outputPath('sidebar-stepper.png') });

    for (let i = 0; i < count - 1; i++) {
      const below = await rails.nth(i).locator('[data-testid="sidebar-step-line-below"]').boundingBox();
      const above = await rails.nth(i + 1).locator('[data-testid="sidebar-step-line-above"]').boundingBox();
      expect(below, `step ${i} has a line below`).not.toBeNull();
      expect(above, `step ${i + 1} has a line above`).not.toBeNull();
      // The two segments meet: no vertical gap, and they sit on one x.
      expect(above!.y - (below!.y + below!.height), `gap after step ${i}`).toBeLessThanOrEqual(0);
      expect(Math.abs(above!.x - below!.x), `x offset after step ${i}`).toBeLessThan(0.5);
    }
  });
});
