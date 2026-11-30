/**
 * The sidebar's pipeline ends at Approve, and Release sits under it. Records
 * finished at the last step (data) are counted there, and what waits for
 * approval is counted on Approve.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import {
  makeProjectStatus,
  makeRecordCounts,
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

  it('counts records finished at data on the approved version too', async () => {
    ctx.setGitState({ branch: 'main' });
    useProjectsStore().currentProject!.status = makeProjectStatus({
      total_records: 2,
      currently: makeRecordCounts({ rev_synthesized: 2 }),
    });

    const wrapper = await mountSidebar();

    expect(wrapper.get('[data-testid="sidebar-data"]').text()).toContain('+2');
  });
});
