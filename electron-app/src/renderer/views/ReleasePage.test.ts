/**
 * The Release page: releases are cut from the approved version only, and the
 * page says so, including what is not approved yet.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { branchDeltaResponse, setupRendererTest, TEST_PROJECT_ID, TEST_PROJECT_PATH, type RendererTestContext } from '@/test/harness';
import { useGitStore } from '@/stores/git';
import ReleasePage from './ReleasePage.vue';

const push = vi.fn();
vi.mock('vue-router', () => ({ useRouter: () => ({ push }), useRoute: () => ({ meta: {} }) }));
vi.mock('@/components/layout/StepPageShell.vue', () => ({
  default: { name: 'StepPageShell', template: '<div><slot /></div>' },
}));

let ctx: RendererTestContext;

async function mountPage(): Promise<VueWrapper> {
  const wrapper = mount(ReleasePage, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  push.mockReset();
  ctx = setupRendererTest();
  ctx.openProject();
  ctx.setGitState({ branch: 'dev' });
  const git = useGitStore();
  git.branches = [{ name: 'main' }, { name: 'dev' }] as never;
  git.releasesLoaded = true;
});

describe('ReleasePage', () => {
  it('says that changes not approved yet stay out, and leads to Approve', async () => {
    useGitStore().devAheadOfMain = 7;
    useGitStore().branchDelta = branchDeltaResponse({ new_record_count: 2 });

    const wrapper = await mountPage();

    expect(wrapper.get('[data-testid="release-unapproved-note"]').text()).toContain(
      '2 records not approved yet would not be in a release',
    );
    await wrapper.get('[data-testid="release-go-to-approve"]').trigger('click');
    expect(push).toHaveBeenCalledWith(`/project/${TEST_PROJECT_ID}/approve`);
    wrapper.unmount();
  });

  it('creates a release from the dialog', async () => {
    const wrapper = await mountPage();
    expect(wrapper.find('[data-testid="release-unapproved-note"]').exists()).toBe(false);

    await wrapper.get('[data-testid="new-release-button"]').trigger('click');
    await flushPromises();
    (document.querySelector('[data-testid="submit-create-release"]') as HTMLButtonElement).click();
    await flushPromises();

    expect(ctx.mock.github.createRelease).toHaveBeenCalledWith(
      expect.objectContaining({ tagName: 'v1.0', projectPath: TEST_PROJECT_PATH }),
    );
    wrapper.unmount();
  });

  it('holds a release back while the last approval is not uploaded', async () => {
    ctx.setGitState({ branch: 'dev', mainAhead: 1 });

    const wrapper = await mountPage();

    expect(wrapper.get('[data-testid="new-release-button"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-testid="release-not-ready"]').text()).toContain('on this computer only');
    wrapper.unmount();
  });

  it('offers to get a newer approved version from a collaborator first', async () => {
    ctx.setGitState({ branch: 'dev', mainBehind: 1 });

    const wrapper = await mountPage();

    expect(wrapper.get('[data-testid="new-release-button"]').attributes('disabled')).toBeDefined();
    await wrapper.get('[data-testid="release-update-approved"]').trigger('click');
    await vi.waitFor(() => expect(ctx.mock.git.fastForwardMain).toHaveBeenCalledWith(TEST_PROJECT_PATH));
    wrapper.unmount();
  });
});
