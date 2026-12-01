/**
 * The sidebar's pipeline ends at Approve, and Release sits under it. Records
 * finished at the last step (data) are counted there while they are not
 * approved yet, and what waits for approval is counted on Approve once the
 * pipeline has reached it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import {
  makeProjectStatus,
  makeRecordCounts,
  makeStatusStep,
  setupRendererTest,
  TEST_PROJECT_ID,
  type RendererTestContext,
} from '@/test/harness';
import { useGitStore } from '@/stores/git';
import { useProjectsStore } from '@/stores/projects';
import Sidebar from './Sidebar.vue';

const route = reactive<{ name: string; meta: Record<string, unknown> }>({ name: 'project-overview', meta: {} });
vi.mock('vue-router', () => ({
  useRoute: () => route,
  RouterLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}));
vi.mock('@/components/common', () => ({ UserMenu: { template: '<i />' } }));

let ctx: RendererTestContext;

async function mountSidebar(): Promise<VueWrapper> {
  const wrapper = mount(Sidebar, { props: { projectId: TEST_PROJECT_ID } });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  ctx = setupRendererTest();
  ctx.openProject();
  ctx.setGitState({ branch: 'dev' });
});

describe('Sidebar', () => {
  it('lists Approve last in the pipeline, and Release before Settings', async () => {
    const wrapper = await mountSidebar();
    const ids = wrapper.findAll('a').map((a) => a.attributes('data-testid'));
    expect(ids.indexOf('sidebar-data')).toBeLessThan(ids.indexOf('sidebar-approve'));
    expect(ids.indexOf('sidebar-approve')).toBeLessThan(ids.indexOf('sidebar-release'));
    expect(ids.indexOf('sidebar-release')).toBeLessThan(ids.indexOf('sidebar-settings'));
    expect(wrapper.get('[data-testid="sidebar-release"]').attributes('href')).toBe(
      `/project/${TEST_PROJECT_ID}/release`,
    );
  });

  it('counts records finished at data, and the records waiting for approval', async () => {
    useProjectsStore().currentProject!.status = makeProjectStatus({
      total_records: 2,
      currently: makeRecordCounts({ rev_synthesized: 2 }),
      steps: [makeStatusStep('data', { state: 'complete' })],
    });
    const git = useGitStore();
    git.branches = [{ name: 'main' }, { name: 'dev' }] as never;
    git.devAheadOfMain = 3;
    git.branchDelta = {
      base_branch: 'main',
      current_branch: 'dev',
      source_branch: 'dev',
      new_record_count: 2,
      removed_record_count: 0,
      changed_record_count: 0,
      delta_by_state: { rev_synthesized: 2 },
      source_branch_counts: { rev_synthesized: 2 },
    };

    const wrapper = await mountSidebar();

    expect(wrapper.get('[data-testid="sidebar-data"]').text()).toContain('+2');
    expect(wrapper.get('[data-testid="sidebar-approve"]').text()).toMatch(/Approve\s*2/);
  });

  it('counts on Approve only the records that have passed every step', async () => {
    useProjectsStore().currentProject!.status = makeProjectStatus({
      total_records: 129,
      currently: makeRecordCounts({ rev_prescreen_excluded: 112, pdf_not_available: 9, rev_excluded: 5, rev_synthesized: 3 }),
      steps: [makeStatusStep('data', { state: 'complete' })],
    });
    const git = useGitStore();
    git.branches = [{ name: 'main' }, { name: 'dev' }] as never;
    git.devAheadOfMain = 6;
    git.branchDelta = {
      base_branch: 'main',
      current_branch: 'dev',
      source_branch: 'dev',
      new_record_count: 129,
      removed_record_count: 0,
      changed_record_count: 0,
      delta_by_state: { rev_prescreen_excluded: 112, pdf_not_available: 9, rev_excluded: 5, rev_synthesized: 3 },
      source_branch_counts: { rev_prescreen_excluded: 112, pdf_not_available: 9, rev_excluded: 5, rev_synthesized: 3 },
    };

    const wrapper = await mountSidebar();

    expect(wrapper.get('[data-testid="sidebar-data"]').text()).toContain('+3');
    expect(wrapper.get('[data-testid="sidebar-approve"]').text()).toMatch(/Approve\s*3$/);
  });

  it('has no count on Approve while records are still at earlier steps', async () => {
    useProjectsStore().currentProject!.status = makeProjectStatus({
      total_records: 129,
      currently: makeRecordCounts({ md_needs_manual_preparation: 3, md_processed: 126 }),
      steps: [
        makeStatusStep('prep', { state: 'in_progress', pending_records: 3 }),
        makeStatusStep('data', { state: 'locked' }),
      ],
    });
    const git = useGitStore();
    git.branches = [{ name: 'main' }, { name: 'dev' }] as never;
    git.devAheadOfMain = 7;
    git.branchDelta = {
      base_branch: 'main',
      current_branch: 'dev',
      source_branch: 'dev',
      new_record_count: 129,
      removed_record_count: 0,
      changed_record_count: 0,
      delta_by_state: { md_needs_manual_preparation: 3, md_processed: 126 },
      source_branch_counts: { md_needs_manual_preparation: 3, md_processed: 126 },
    };

    const wrapper = await mountSidebar();

    expect(wrapper.get('[data-testid="sidebar-prescreen"]').text()).toContain('126');
    expect(wrapper.get('[data-testid="sidebar-approve"]').text()).toBe('Approve');
  });

  // "+n" means new, not approved yet. Once approved, the records finished at
  // data are the review's result and nothing is new: no "+n" on Data.
  it('has no count on Data once its records are approved', async () => {
    useProjectsStore().currentProject!.status = makeProjectStatus({
      total_records: 3,
      currently: makeRecordCounts({ rev_synthesized: 3 }),
      steps: [makeStatusStep('data', { state: 'complete' })],
    });
    const git = useGitStore();
    git.branches = [{ name: 'main' }, { name: 'dev' }] as never;
    git.devAheadOfMain = 0;
    git.branchDelta = {
      base_branch: 'main',
      current_branch: 'dev',
      source_branch: 'dev',
      new_record_count: 0,
      removed_record_count: 0,
      changed_record_count: 0,
      delta_by_state: {},
      changed_by_state: {},
      source_branch_counts: { rev_synthesized: 3 },
    };

    const wrapper = await mountSidebar();

    expect(wrapper.get('[data-testid="sidebar-data"]').text()).toBe('Data');
    expect(wrapper.get('[data-testid="sidebar-approve"]').text()).toBe('Approve');
  });

  it('has no count on Data on the approved version', async () => {
    ctx.setGitState({ branch: 'main' });
    useProjectsStore().currentProject!.status = makeProjectStatus({
      total_records: 2,
      currently: makeRecordCounts({ rev_synthesized: 2 }),
    });

    const wrapper = await mountSidebar();

    expect(wrapper.get('[data-testid="sidebar-data"]').text()).toBe('Data');
  });

  it('still counts records a step passed on to the next', async () => {
    ctx.setGitState({ branch: 'main' });
    useProjectsStore().currentProject!.status = makeProjectStatus({
      total_records: 4,
      currently: makeRecordCounts({ rev_prescreen_included: 4 }),
    });

    const wrapper = await mountSidebar();

    expect(wrapper.get('[data-testid="sidebar-prescreen"]').text()).toContain('+4');
  });
});
