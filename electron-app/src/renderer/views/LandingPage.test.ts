/**
 * Home: the reviews on this computer, the invitations waiting for an answer,
 * and adding a review from GitHub.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { setupRendererTest, type RendererTestContext } from '@/test/harness';
import { useAuthStore } from '@/stores/auth';
import { useBackendStore } from '@/stores/backend';
import { useConnectionStore } from '@/stores/connection';
import { useProjectsStore } from '@/stores/projects';
import { getLastStep, rememberLastStep } from '@/lib/lastStep';
import type { GitHubRepo, RepoInvitation } from '@/types/window';
import LandingPage from './LandingPage.vue';

const push = vi.fn();
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }));
vi.mock('@/components/common', () => ({
  UserMenu: { template: '<i />' },
  RepoVisibilityToggle: { template: '<i />' },
  EmptyState: { props: ['title'], template: '<div data-testid="empty">{{ title }}<slot name="action" /></div>' },
}));

const REPO: GitHubRepo = {
  name: 'remote-review',
  fullName: 'alice/remote-review',
  owner: 'alice',
  htmlUrl: '',
  description: null,
  isPrivate: true,
  updatedAt: '2026-01-02T00:00:00Z',
  cloneUrl: 'https://example.test/remote-review.git',
};
const INVITATION: RepoInvitation = {
  id: 7,
  repoFullName: 'mkeller/shared-review',
  repoUrl: '',
  inviter: 'mkeller',
  inviterAvatarUrl: '',
  permission: 'write',
  createdAt: '',
};

let ctx: RendererTestContext;
let onDisk: { id: string; path: string; title: string; updated_at: string | null }[];
let wrapper: VueWrapper;

async function mountHome({ signedIn = true } = {}) {
  useBackendStore().status = 'running';
  if (signedIn) {
    useAuthStore().session = {
      user: { login: 'alice', name: 'Alice', avatarUrl: '', email: null },
      authenticatedAt: '',
    };
  }
  wrapper = mount(LandingPage, { attachTo: document.body });
  await flushPromises();
}

const byId = (id: string) => wrapper.find(`[data-testid="${id}"]`);
const click = async (id: string) => {
  await byId(id).trigger('click');
  await flushPromises();
};
const switchTo = async (tab: 'reviews' | 'github') => {
  await byId(`tab-${tab}`).trigger('mousedown', { button: 0 });
  await flushPromises();
};

beforeEach(() => {
  ctx = setupRendererTest();
  push.mockClear();
  document.body.innerHTML = '';
  onDisk = [
    { id: 'older', path: '/p/older', title: 'Older review', updated_at: '2026-01-01T00:00:00Z' },
    { id: 'newer', path: '/p/newer', title: 'Newer review', updated_at: '2026-02-01T00:00:00Z' },
    { id: 'undated', path: '/p/undated', title: 'Undated review', updated_at: null },
  ];
  ctx.mock.rpc.on('list_projects', () => ({ success: true, projects: onDisk }));
  ctx.mock.github.listColrevRepos.mockImplementation(async () => ({ success: true, repos: [REPO] }));
});

describe('My reviews', () => {
  it('lists the newest activity first, with the step noted when each was last open', async () => {
    rememberLastStep('/p/newer', 'Screen');
    await mountHome();
    expect(wrapper.findAll('[data-testid^="project-row-"]').map((r) => r.attributes('data-testid'))).toEqual([
      'project-row-newer',
      'project-row-older',
      'project-row-undated',
    ]);
    expect(byId('project-step-newer').text()).toBe('Screen');
    expect(byId('project-step-older').text()).toBe('–');
  });

  it('asks the backend for the list only, never for a review’s status', async () => {
    await mountHome();
    expect(new Set(ctx.mock.rpc.calls.map((c) => c.method))).toEqual(new Set(['list_projects']));
  });

  it('opens a review once, from the row and from its name', async () => {
    await mountHome();
    await click('project-row-older');
    await click('project-name-newer');
    expect(push.mock.calls).toEqual([['/project/older'], ['/project/newer']]);
  });

  it('refreshes the title and date of a review already listed', async () => {
    useProjectsStore().addProject('older', '/p/older', 'older');
    await mountHome();
    expect(byId('project-name-older').text()).toBe('Older review');
  });

  it('deletes only after confirming, and forgets the step', async () => {
    rememberLastStep('/p/older', 'Data');
    ctx.mock.rpc.on('delete_project', () => ({ success: true, message: '', project_id: 'older' }));
    await mountHome();
    await byId('project-menu-older').trigger('pointerdown', { button: 0, pointerType: 'mouse' });
    await byId('project-menu-older').trigger('click');
    await flushPromises();
    expect(push).not.toHaveBeenCalled();
    document.querySelector<HTMLElement>('[data-testid="delete-project-older"]')!.click();
    await flushPromises();
    expect(byId('project-row-older').exists()).toBe(true);
    document.querySelector<HTMLElement>('[data-testid="confirm-delete-project"]')!.click();
    await flushPromises();
    expect(byId('project-row-older').exists()).toBe(false);
    expect(getLastStep('/p/older')).toBeNull();
  });

  it('says there are none only once the list was read', async () => {
    onDisk = [];
    await mountHome();
    expect(byId('empty').text()).toContain('No reviews yet');
  });

  it('offers a retry when the list cannot be read', async () => {
    ctx.mock.rpc.on('list_projects', () => {
      throw new Error('boom');
    });
    await mountHome();
    expect(byId('empty').exists()).toBe(false);
    expect(wrapper.text()).toContain('could not be read');
  });
});

describe('invitations', () => {
  beforeEach(() => {
    ctx.mock.github.listInvitations.mockImplementation(async () => ({ success: true, invitations: [INVITATION] }));
  });

  it('shows who invited you to what, and adds the review on Accept', async () => {
    ctx.mock.github.cloneRepo.mockImplementation(async () => {
      onDisk.push({ id: 'shared-review', path: '/p/shared-review', title: 'Shared review', updated_at: null });
      return { success: true, path: '/p/shared-review' };
    });
    await mountHome();
    expect(byId('pending-invitations').text()).toContain('mkeller/shared-review');
    expect(byId('pending-invitations').text()).toContain('mkeller invited you to this review');
    await click('accept-invitation');
    expect(byId('pending-invitations').exists()).toBe(false);
    expect(byId('project-name-shared-review').text()).toBe('Shared review');
  });

  it('goes away on Decline without adding anything', async () => {
    await mountHome();
    await click('decline-invitation');
    expect(byId('pending-invitations').exists()).toBe(false);
    expect(ctx.mock.github.cloneRepo).not.toHaveBeenCalled();
  });

  it('cannot be answered offline', async () => {
    await mountHome();
    useConnectionStore().isOnline = false;
    await flushPromises();
    expect(byId('accept-invitation').attributes('disabled')).toBeDefined();
    expect(byId('decline-invitation').attributes('disabled')).toBeDefined();
  });
});

describe('Add from GitHub', () => {
  it('turns Add into Open and lists the review under My reviews', async () => {
    ctx.mock.github.cloneRepo.mockImplementation(async () => {
      onDisk.push({ id: 'remote-review', path: '/p/remote-review', title: 'Remote review', updated_at: null });
      return { success: true, path: '/p/remote-review' };
    });
    await mountHome();
    expect(byId('project-row-remote-review').exists()).toBe(false);
    await switchTo('github');
    await click('clone-repo-remote-review');
    await click('open-repo-remote-review');
    expect(push).toHaveBeenCalledWith('/project/remote-review');
    await switchTo('reviews');
    expect(byId('project-name-remote-review').text()).toBe('Remote review');
  });

  it('keeps Add when the clone fails', async () => {
    ctx.mock.github.cloneRepo.mockImplementation(async () => ({ success: false, error: 'nope' }));
    await mountHome();
    await switchTo('github');
    await click('clone-repo-remote-review');
    expect(byId('clone-repo-remote-review').exists()).toBe(true);
    expect(byId('open-repo-remote-review').exists()).toBe(false);
  });

  it('leaves out what is already on this computer', async () => {
    ctx.mock.github.listColrevRepos.mockImplementation(async () => ({
      success: true,
      repos: [{ ...REPO, name: 'older', fullName: 'alice/older' }],
    }));
    await mountHome();
    await switchTo('github');
    expect(byId('github-empty').text()).toContain('already on this computer');
  });

  it('is not offered without an account', async () => {
    await mountHome({ signedIn: false });
    expect(byId('tab-github').exists()).toBe(false);
    expect(byId('project-row-older').exists()).toBe(true);
  });
});

describe('the step home shows', () => {
  it('is the open review’s, and leaving the review does not change it', async () => {
    const { useRememberStep } = await import('@/composables/useRememberStep');
    ctx.openProject();
    ctx.setGitState({ branch: 'dev' });
    const projects = useProjectsStore();
    const host = mount({ setup: () => useRememberStep(), template: '<i />' });
    const path = projects.currentProject!.path;
    const noted = getLastStep(path);
    expect(noted).not.toBeNull();
    projects.clearCurrentProject();
    await flushPromises();
    expect(getLastStep(path)).toBe(noted);
    host.unmount();
  });
});
