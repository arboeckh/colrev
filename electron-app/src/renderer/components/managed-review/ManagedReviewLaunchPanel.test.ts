/**
 * The launch panel shows a task's reviewers and progress. It reads them from
 * the managed-review store rather than a copy loaded on mount, so a colleague's
 * progress — brought in by a background fetch — shows up without leaving and
 * re-entering the page, and a Prescreen panel never shows Screen's task.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import {
  setupRendererTest,
  tasksResponse,
  TEST_PROJECT_ID,
  type RendererTestContext,
} from '@/test/harness';
import { useAuthStore } from '@/stores/auth';
import { useBackendStore } from '@/stores/backend';
import { useGitStore } from '@/stores/git';
import { useManagedReviewStore } from '@/stores/managedReview';
import { useSyncStore } from '@/stores/sync';
import type { ManagedReviewTask } from '@/types/generated/rpc';
import ManagedReviewLaunchPanel from './ManagedReviewLaunchPanel.vue';

const routerPush = vi.fn();
vi.mock('vue-router', () => ({ useRouter: () => ({ push: routerPush }) }));

vi.mock('@/components/review-definition', () => ({
  CriteriaList: { name: 'CriteriaList', template: '<div />' },
}));

function task(kind: 'prescreen' | 'screen', bobCompleted: number): ManagedReviewTask {
  return {
    id: `${kind}-1`,
    kind,
    state: 'active',
    mode: 'double_screen_same_set',
    base_branch: 'dev',
    base_commit: 'abc',
    eligible_state: 'md_processed',
    created_by: 'alice',
    created_at: '2026-09-10T00:00:00Z',
    record_ids: [],
    record_count: 10,
    reviewers: [
      { role: 'reviewer_a', github_login: 'alice', branch_name: `review/${kind}/1/alice` },
      { role: 'reviewer_b', github_login: 'bob', branch_name: `review/${kind}/1/bob` },
    ],
    reviewer_progress: [
      {
        role: 'reviewer_a',
        github_login: 'alice',
        branch_name: `review/${kind}/1/alice`,
        available: true,
        completed_count: 2,
        pending_count: 8,
      },
      {
        role: 'reviewer_b',
        github_login: 'bob',
        branch_name: `review/${kind}/1/bob`,
        available: true,
        completed_count: bobCompleted,
        pending_count: 10 - bobCompleted,
      },
    ],
  } as ManagedReviewTask;
}

let ctx: RendererTestContext;
let bobCompleted: number;

beforeEach(() => {
  bobCompleted = 0;
  routerPush.mockReset();
  ctx = setupRendererTest();
  ctx.openProject();
  ctx.setGitState({ branch: 'dev', remoteUrl: null });
  useGitStore().branches = [{ name: 'dev' } as never];
  useAuthStore().session = {
    user: { login: 'alice', name: null, avatarUrl: '', email: null },
    authenticatedAt: '2026-01-01T00:00:00Z',
  } as never;
  ctx.mock.rpc
    .on('list_managed_review_tasks', (p) => tasksResponse(p.kind, [task(p.kind, bobCompleted)]))
    .on('get_managed_review_task_readiness', (p) => ({
      success: true,
      project_id: TEST_PROJECT_ID,
      kind: p.kind,
      ready: false,
      current_branch: 'dev',
      eligible_count: 0,
      eligible_record_ids: [],
      eligible_state: 'md_processed',
      issues: [],
      tracking: {} as never,
    }))
    .on('get_current_managed_review_task', (p) => ({
      success: true,
      project_id: TEST_PROJECT_ID,
      kind: p.kind,
      current_branch: 'dev',
      task: null,
    }));
});

describe('ManagedReviewLaunchPanel', () => {
  it("shows a colleague's progress once a background fetch brings it in", async () => {
    ctx.setGitState({ branch: 'dev', remoteUrl: 'https://github.com/acme/lit-review.git' });
    const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'prescreen' } });
    await flushPromises();
    expect(wrapper.get('[data-testid="reviewer-progress-bob"]').text()).toBe('0 / 10');

    bobCompleted = 6;
    ctx.mock.git.fetch.mockResolvedValueOnce({ success: true, refsChanged: true });
    await useSyncStore().fetchNow();
    await flushPromises();

    expect(wrapper.get('[data-testid="reviewer-progress-bob"]').text()).toBe('6 / 10');
  });

  it('follows the store when the header refresh reloads the tasks', async () => {
    const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'prescreen' } });
    await flushPromises();

    bobCompleted = 3;
    await useManagedReviewStore().refresh();
    await flushPromises();

    expect(wrapper.get('[data-testid="reviewer-progress-bob"]').text()).toBe('3 / 10');
  });

  it('cancels the task of its own kind', async () => {
    ctx.mock.rpc.on('cancel_managed_review_task', () => ({
      success: true,
      project_id: TEST_PROJECT_ID,
      task: { ...task('screen', 0), state: 'aborted' },
    }));
    const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'screen' } });
    await flushPromises();

    const cancel = wrapper.findAll('button').find((b) => b.text() === 'Cancel Task')!;
    await cancel.trigger('click');
    await flushPromises();

    expect(ctx.mock.rpc.callsTo('cancel_managed_review_task')[0].params.task_id).toBe('screen-1');
  });
  describe('with no task running', () => {
    function launchable() {
      ctx.mock.rpc
        .on('list_managed_review_tasks', (p) => tasksResponse(p.kind, []))
        .on('get_managed_review_task_readiness', (p) => ({
          success: true,
          project_id: TEST_PROJECT_ID,
          kind: p.kind,
          ready: true,
          current_branch: 'dev',
          eligible_count: 5,
          eligible_record_ids: ['R1'],
          eligible_state: 'md_processed',
          issues: [],
          tracking: {} as never,
        }))
        .on('create_managed_review_task', (p) => {
          const logins = p.reviewer_logins as string[];
          const created = task(p.kind, 0);
          created.reviewers = created.reviewers.slice(0, logins.length);
          return {
            success: true,
            project_id: TEST_PROJECT_ID,
            task: created,
            launch_ref: 'abc',
            enriched_count: 0,
            enrichment_failed_count: 0,
            enrichment_skipped_count: 0,
          };
        });
    }

    it('defaults to a pair and needs two reviewers', async () => {
      launchable();
      const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'prescreen' } });
      await flushPromises();

      expect(wrapper.find('[data-testid="reviewer-a-selector"]').exists()).toBe(true);
      expect(wrapper.get('[data-testid="review-mode-pair"]').attributes('aria-checked')).toBe('true');
      expect(
        wrapper.get('[data-testid="launch-managed-task-btn"]').attributes('disabled'),
      ).toBeDefined();
    });

    it('alone: asks for no reviewer and launches with only the signed-in user', async () => {
      launchable();
      const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'prescreen' } });
      await flushPromises();

      await wrapper.get('[data-testid="review-mode-alone"]').trigger('click');

      expect(wrapper.find('[data-testid="reviewer-a-selector"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="reviewer-b-selector"]').exists()).toBe(false);
      expect(wrapper.get('[data-testid="alone-reviewer"]').text()).toContain('alice');
      const launch = wrapper.get('[data-testid="launch-managed-task-btn"]');
      expect(launch.attributes('disabled')).toBeUndefined();

      await launch.trigger('click');
      await flushPromises();

      const call = ctx.mock.rpc.callsTo('create_managed_review_task')[0];
      expect(call.params.reviewer_logins).toEqual(['alice']);
      expect(ctx.mock.git.createLocalBranch).toHaveBeenCalledTimes(1);
    });
  });

  describe('with a task reviewed alone', () => {
    function soloTask(state: 'active' | 'completed', done: number): ManagedReviewTask {
      const base = task('prescreen', 0);
      return {
        ...base,
        state,
        mode: 'single_reviewer',
        reviewers: base.reviewers.slice(0, 1),
        reviewer_progress: [
          { ...base.reviewer_progress[0], completed_count: done, pending_count: 10 - done },
        ],
        reconciliation_summary:
          state === 'completed'
            ? {
              resolved_by: 'alice',
              resolved_at: '2026-09-11T00:00:00Z',
              auto_resolved_count: 10,
              manual_conflict_count: 0,
              record_count: 10,
            }
            : null,
      } as ManagedReviewTask;
    }

    it('offers to finish once every record is decided, not to reconcile', async () => {
      ctx.mock.rpc.on('list_managed_review_tasks', (p) =>
        tasksResponse(p.kind, p.kind === 'prescreen' ? [soloTask('active', 10)] : []),
      );
      const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'prescreen' } });
      await flushPromises();

      expect(wrapper.find('[data-testid="continue-to-reconcile-btn"]').exists()).toBe(false);
      const finish = wrapper.get('[data-testid="finish-solo-btn"]');
      expect(finish.text()).toContain('Finish prescreen');
      await finish.trigger('click');
      expect(wrapper.emitted('navigateReconcile')).toHaveLength(1);
    });

    it('describes a finished round as applied, not reconciled', async () => {
      ctx.mock.rpc.on('list_managed_review_tasks', (p) =>
        tasksResponse(p.kind, p.kind === 'prescreen' ? [soloTask('completed', 10)] : []),
      );
      const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'prescreen' } });
      await flushPromises();

      expect(wrapper.get('[data-testid="solo-finished-summary"]').text()).toBe(
        'Finished by alice — 10 decisions applied',
      );
      expect(wrapper.text()).not.toContain('Reconciled by');
    });

    // BOE-1014: finishing alone lands on Launch, where readiness says "no
    // records are ready" — true of a new round, but it read as a warning to
    // complete the earlier steps, above a launch form that could launch nothing.
    it('says the step is done once finished, and offers the next step', async () => {
      ctx.mock.rpc
        .on('list_managed_review_tasks', (p) =>
          tasksResponse(p.kind, p.kind === 'prescreen' ? [soloTask('completed', 10)] : []),
        )
        .on('get_managed_review_task_readiness', (p) => ({
          success: true,
          project_id: TEST_PROJECT_ID,
          kind: p.kind,
          ready: false,
          current_branch: 'dev',
          eligible_count: 0,
          eligible_record_ids: [],
          eligible_state: 'md_processed',
          issues: ['No records are ready for managed prescreen review.'],
          tracking: {} as never,
        }));
      const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'prescreen' } });
      await flushPromises();

      expect(wrapper.get('[data-testid="round-done"]').text()).toContain('prescreened');
      expect(wrapper.text()).not.toContain('Not ready');
      expect(wrapper.text()).not.toContain('Complete the earlier steps first');
      expect(wrapper.find('[data-testid="launch-managed-task-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="solo-finished-summary"]').exists()).toBe(true);

      const next = wrapper.get('[data-testid="round-done-next-btn"]');
      expect(next.text()).toContain('Continue to PDFs');
      await next.trigger('click');
      expect(routerPush).toHaveBeenCalledWith(`/project/${TEST_PROJECT_ID}/pdfs`);
    });

    it('offers a new round again once new records are eligible', async () => {
      ctx.mock.rpc
        .on('list_managed_review_tasks', (p) =>
          tasksResponse(p.kind, p.kind === 'prescreen' ? [soloTask('completed', 10)] : []),
        )
        .on('get_managed_review_task_readiness', (p) => ({
          success: true,
          project_id: TEST_PROJECT_ID,
          kind: p.kind,
          ready: true,
          current_branch: 'dev',
          eligible_count: 3,
          eligible_record_ids: ['R1', 'R2', 'R3'],
          eligible_state: 'md_processed',
          issues: [],
          tracking: {} as never,
        }));
      const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'prescreen' } });
      await flushPromises();

      expect(wrapper.find('[data-testid="round-done"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="launch-managed-task-btn"]').exists()).toBe(true);
      expect(wrapper.text()).toContain('3 eligible records');
    });
  });

  describe('prescreen order', () => {
    function launchable(prescreenSettings: unknown = null) {
      ctx.mock.rpc
        .on('list_managed_review_tasks', (p) => tasksResponse(p.kind, []))
        .on('get_managed_review_task_readiness', (p) => ({
          success: true,
          project_id: TEST_PROJECT_ID,
          kind: p.kind,
          ready: true,
          current_branch: 'dev',
          eligible_count: 5,
          eligible_record_ids: ['R1'],
          eligible_state: 'md_processed',
          issues: [],
          tracking: {} as never,
          prescreen_settings: p.kind === 'prescreen' ? (prescreenSettings as never) : null,
        }))
        .on('create_managed_review_task', (p) => ({
          success: true,
          project_id: TEST_PROJECT_ID,
          task: { ...task(p.kind, 0), reviewers: task(p.kind, 0).reviewers.slice(0, 1) },
          launch_ref: 'abc',
          enriched_count: 0,
          enrichment_failed_count: 0,
          enrichment_skipped_count: 0,
        }));
    }

    async function mountAlone(kind: 'prescreen' | 'screen' = 'prescreen') {
      const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind } });
      await flushPromises();
      await wrapper.get('[data-testid="review-mode-alone"]').trigger('click');
      return wrapper;
    }

    async function launch(wrapper: ReturnType<typeof mount>) {
      await wrapper.get('[data-testid="launch-managed-task-btn"]').trigger('click');
      await flushPromises();
      return ctx.mock.rpc.callsTo('create_managed_review_task')[0].params;
    }

    it("starts from the project's default and launches with it", async () => {
      launchable({
        ranking: 'asreview',
        model: 'elas_u5',
        stopping: { rule: 'n_consecutive_irrelevant', n: 30 },
      });
      const wrapper = await mountAlone();

      expect(
        wrapper.get('[data-testid="prescreen-ranking-asreview"]').attributes('aria-checked'),
      ).toBe('true');
      expect(
        (wrapper.get('[data-testid="prescreen-stopping-n"]').element as HTMLInputElement).value,
      ).toBe('30');

      expect((await launch(wrapper)).prescreen).toEqual({
        ranking: 'asreview',
        model: 'elas_u5',
        stopping: { rule: 'n_consecutive_irrelevant', n: 30 },
      });
    });

    it('launches in dataset order when the project has no default', async () => {
      launchable();
      const wrapper = await mountAlone();

      expect(
        wrapper.get('[data-testid="prescreen-ranking-dataset_order"]').attributes('aria-checked'),
      ).toBe('true');
      expect(wrapper.find('[data-testid="prescreen-stopping"]').exists()).toBe(false);
      expect((await launch(wrapper)).prescreen).toMatchObject({ ranking: 'dataset_order' });
    });

    it('saves the choice made at launch, with its stopping rule', async () => {
      launchable();
      const wrapper = await mountAlone();

      await wrapper.get('[data-testid="prescreen-ranking-asreview"]').trigger('click');
      expect(
        (wrapper.get('[data-testid="prescreen-stopping-n"]').element as HTMLInputElement).value,
      ).toBe('50');
      await wrapper.get('[data-testid="prescreen-stopping-n"]').setValue('75');

      expect((await launch(wrapper)).prescreen).toEqual({
        ranking: 'asreview',
        model: 'elas_u5',
        stopping: { rule: 'n_consecutive_irrelevant', n: 75 },
      });
    });

    it('needs a whole number of at least one to stop after', async () => {
      launchable();
      const wrapper = await mountAlone();
      await wrapper.get('[data-testid="prescreen-ranking-asreview"]').trigger('click');

      for (const bad of ['0', '2.5', '']) {
        await wrapper.get('[data-testid="prescreen-stopping-n"]').setValue(bad);
        expect(
          wrapper.get('[data-testid="launch-managed-task-btn"]').attributes('disabled'),
        ).toBeDefined();
      }
    });

    it('is not offered for the full-text screen', async () => {
      launchable();
      const wrapper = await mountAlone('screen');
      expect(wrapper.find('[data-testid="prescreen-ranking"]').exists()).toBe(false);
    });

    it('shows the feature build while the launch runs', async () => {
      launchable({ ranking: 'asreview', stopping: { rule: 'n_consecutive_irrelevant', n: 50 } });
      // The harness marks the backend running without subscribing it to
      // events: start it again for real.
      const backend = useBackendStore();
      backend.status = 'stopped';
      await backend.start();
      let finish: () => void = () => {};
      ctx.mock.rpc.on(
        'create_managed_review_task',
        (p) =>
          new Promise((resolve) => {
            finish = () =>
              resolve({
                success: true,
                project_id: TEST_PROJECT_ID,
                task: { ...task(p.kind, 0), reviewers: task(p.kind, 0).reviewers.slice(0, 1) },
                launch_ref: 'abc',
                enriched_count: 0,
                enrichment_failed_count: 0,
                enrichment_skipped_count: 0,
              });
          }),
      );
      const wrapper = await mountAlone();
      await wrapper.get('[data-testid="launch-managed-task-btn"]').trigger('click');
      await flushPromises();

      ctx.mock.emitProgress({
        kind: 'generic',
        message: 'Building ASReview features for 5 records',
        current: 0,
        total: 5,
        source: 'prescreen_ranking_features',
      });
      await flushPromises();
      expect(wrapper.get('[data-testid="launch-managed-task-btn"]').text()).toContain(
        'Preparing the ASReview ranking',
      );
      expect(wrapper.get('[data-testid="prescreen-ranking-progress"]').text()).toBe(
        'Building ASReview features for 5 records',
      );

      finish();
      await flushPromises();
      expect(wrapper.find('[data-testid="prescreen-ranking-progress"]').exists()).toBe(false);
    });
  });

  describe('with a task ranked with ASReview', () => {
    function rankedTask(): ManagedReviewTask {
      const base = task('prescreen', 0);
      return {
        ...base,
        prescreen: {
          ranking: 'asreview',
          model: 'elas_u5',
          stopping: { rule: 'n_consecutive_irrelevant', n: 50 },
        },
        reviewer_progress: [
          { ...base.reviewer_progress[0], completed_count: 4, pending_count: 0, stopped: true, not_screened_count: 6 },
          { ...base.reviewer_progress[1], completed_count: 10, pending_count: 0 },
        ],
      } as ManagedReviewTask;
    }

    it('says how it ranks, and who stopped with how many unread', async () => {
      ctx.mock.rpc.on('list_managed_review_tasks', (p) =>
        tasksResponse(p.kind, p.kind === 'prescreen' ? [rankedTask()] : []),
      );
      const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'prescreen' } });
      await flushPromises();

      expect(wrapper.get('[data-testid="launch-task-ranking"]').text()).toBe(
        'Ranked with ASReview (ELAS u5) · stop after 50 irrelevant in a row',
      );
      expect(wrapper.get('[data-testid="reviewer-stopped-alice"]').text()).toBe(
        'stopped · 6 not screened',
      );
      expect(wrapper.find('[data-testid="reviewer-stopped-bob"]').exists()).toBe(false);
      // A reviewer who stopped is through: reconciliation is next.
      expect(wrapper.find('[data-testid="continue-to-reconcile-btn"]').exists()).toBe(true);
    });
  });

  it('tells the workflow page which mode the form is set to', async () => {
    const wrapper = mount(ManagedReviewLaunchPanel, { props: { kind: 'prescreen' } });
    await flushPromises();
    expect(wrapper.emitted('reviewModeChange')).toEqual([['pair']]);
  });
});
