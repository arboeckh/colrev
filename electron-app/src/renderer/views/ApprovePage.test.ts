/**
 * The Approve step: it says what the approved version (main) lacks, approves
 * it (dev merged into main) after saving what is unsaved, and points on to
 * Release once nothing waits.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import {
  setupRendererTest,
  makeProjectStatus,
  statusResponse,
  settingsResponse,
  branchDeltaResponse,
  tasksResponse,
  TEST_PROJECT_ID,
  TEST_PROJECT_PATH,
  type RendererTestContext,
} from '@/test/harness';
import { makeGitSnapshot } from '@/test/window-mock';
import { useGitStore } from '@/stores/git';
import { useProjectsStore } from '@/stores/projects';
import ApprovePage from './ApprovePage.vue';

const push = vi.fn();
vi.mock('vue-router', () => ({ useRouter: () => ({ push }), useRoute: () => ({ meta: {} }) }));
vi.mock('@/components/layout/StepPageShell.vue', () => ({
  default: {
    name: 'StepPageShell',
    props: ['nextOverride', 'nextLabel'],
    template: '<div><span data-testid="cta" :data-route="nextOverride">{{ nextLabel }}</span><slot /></div>',
  },
}));

let ctx: RendererTestContext;

async function mountPage(): Promise<VueWrapper> {
  const wrapper = mount(ApprovePage);
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  push.mockReset();
  ctx = setupRendererTest();
  ctx.openProject();
  ctx.setGitState({ branch: 'dev' });
  ctx.mock.rpc
    .on('get_status', statusResponse(makeProjectStatus({ total_records: 4 })))
    .on('get_settings', settingsResponse())
    .on('get_branch_delta', branchDeltaResponse())
    .on('list_managed_review_tasks', (p) => tasksResponse(p.kind));
  const git = useGitStore();
  git.branches = [{ name: 'main' }, { name: 'dev' }] as never;
  useProjectsStore().currentProject!.status = makeProjectStatus({ total_records: 4 });
});

describe('ApprovePage', () => {
  it('shows what waits for approval and approves it into main', async () => {
    const git = useGitStore();
    git.devAheadOfMain = 3;
    git.branchDelta = {
      ...branchDeltaResponse({
        new_record_count: 2,
        delta_by_state: { rev_synthesized: 2 },
        source_branch_counts: { rev_synthesized: 2, rev_excluded: 4 },
      }),
    };

    const wrapper = await mountPage();

    expect(wrapper.get('[data-testid="approve-ready-count"]').text()).toBe('2');
    expect(wrapper.get('[data-testid="approve-changes"]').text()).toBe('Approve 2 records');
    expect(wrapper.find('[data-testid="approve-other-records"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="approve-approved-count"]').text()).toContain('4');
    expect(wrapper.find('[data-testid="approve-funnel"]').exists()).toBe(true);

    await wrapper.get('[data-testid="approve-changes"]').trigger('click');
    await vi.waitFor(() =>
      expect(ctx.mock.git.merge).toHaveBeenCalledWith(TEST_PROJECT_PATH, 'dev', true),
    );
    expect(ctx.mock.git.checkout).toHaveBeenCalledWith(TEST_PROJECT_PATH, 'main');
  });

  it('counts only the records that have passed every step, and names the rest', async () => {
    const git = useGitStore();
    git.devAheadOfMain = 5;
    git.branchDelta = branchDeltaResponse({
      new_record_count: 129,
      delta_by_state: { rev_prescreen_excluded: 112, pdf_imported: 9, rev_excluded: 5, rev_synthesized: 3 },
      source_branch_counts: { rev_prescreen_excluded: 112, pdf_imported: 9, rev_excluded: 5, rev_synthesized: 3 },
    });

    const wrapper = await mountPage();

    expect(wrapper.get('[data-testid="approve-ready-count"]').text()).toBe('3');
    expect(wrapper.get('[data-testid="approve-changes"]').text()).toBe('Approve 3 records');
    expect(wrapper.get('[data-testid="approve-other-records"]').text()).toContain(
      'Approving also takes along 126 other new or changed records',
    );
  });

  it('says that no record has passed every step while records are on their way', async () => {
    const git = useGitStore();
    git.devAheadOfMain = 2;
    git.branchDelta = branchDeltaResponse({
      new_record_count: 129,
      delta_by_state: { md_processed: 129 },
      source_branch_counts: { md_processed: 129 },
    });

    const wrapper = await mountPage();

    expect(wrapper.find('[data-testid="approve-ready-count"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="approve-none-ready"]').text()).toContain(
      'No record has passed every step yet. 129 records are new or changed',
    );
    expect(wrapper.get('[data-testid="approve-changes"]').text()).toBe('Approve changes');
  });

  it('says so when no record is new or moved on, rather than counting commits', async () => {
    const git = useGitStore();
    git.devAheadOfMain = 7;
    git.branchDelta = branchDeltaResponse();

    const wrapper = await mountPage();

    expect(wrapper.find('[data-testid="approve-ready-count"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="approve-unapproved-other"]').text()).toContain('No record is new');
    expect(wrapper.get('[data-testid="approve-changes"]').text()).toBe('Approve changes');
  });

  it('saves unsaved work before approving it', async () => {
    useGitStore().devAheadOfMain = 1;
    ctx.setGitState({ branch: 'dev', isClean: false, uncommittedChanges: 2 });
    const order: string[] = [];
    ctx.mock.rpc.on('commit_changes', (params) => {
      order.push(`commit:${params.message as string}`);
      ctx.mock.setGitSnapshot(makeGitSnapshot({ projectId: TEST_PROJECT_ID, branch: 'dev' }));
      return { success: true, committed: true, message: 'ok' } as never;
    });
    ctx.mock.git.merge.mockImplementation(async () => {
      order.push('merge');
      return { success: true };
    });

    const wrapper = await mountPage();
    expect(wrapper.get('[data-testid="approve-unsaved-note"]').text()).toContain('2 unsaved changes');

    await wrapper.get('[data-testid="approve-changes"]').trigger('click');
    await vi.waitFor(() => expect(order).toContain('merge'));

    expect(order).toEqual(['commit:Save before approving', 'merge']);
  });

  it('does not approve while the branches have diverged', async () => {
    useGitStore().devAheadOfMain = 1;
    ctx.setGitState({ branch: 'dev', ahead: 1, behind: 1 });

    const wrapper = await mountPage();

    expect(wrapper.get('[data-testid="approve-changes"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-testid="approve-sync-blocked"]').exists()).toBe(true);
  });

  it('points to Release once everything is approved', async () => {
    useGitStore().devAheadOfMain = 0;

    const wrapper = await mountPage();

    expect(wrapper.find('[data-testid="approve-all-approved"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="approve-changes"]').exists()).toBe(false);
    await wrapper.get('[data-testid="approve-go-to-release"]').trigger('click');
    expect(push).toHaveBeenCalledWith(`/project/${TEST_PROJECT_ID}/release`);
    expect(wrapper.get('[data-testid="cta"]').attributes('data-route')).toBe(
      `/project/${TEST_PROJECT_ID}/release`,
    );
  });
});
