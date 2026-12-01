import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { usePendingChangesStore } from './pendingChanges';
import { useGitStore } from './git';
import { useBackendStore } from './backend';
import { useProjectsStore } from './projects';
import { useNotificationsStore } from './notifications';
import type { GitStateSnapshot } from '@/types/window';

function snapshot(uncommittedChanges: number): GitStateSnapshot {
  return {
    projectId: 'lit-review',
    branch: 'dev',
    ahead: 0,
    behind: 0,
    mainAhead: 0,
    mainBehind: 0,
    isClean: uncommittedChanges === 0,
    remoteUrl: null,
    hasMergeConflict: false,
    uncommittedChanges,
    modifiedFiles: [],
    stagedFiles: [],
    untrackedFiles: [],
    stagedRecordChanges: [],
    lastCommit: null,
    refreshedAt: 1,
  };
}

/** A backend whose `commit_changes` resolves when the test says so. */
function stubBackend() {
  const git = useGitStore();
  const backend = useBackendStore();
  const settle: Array<(response: { committed: boolean }) => void> = [];
  const call = vi.fn(
    () =>
      new Promise<{ committed: boolean }>((resolve) => {
        settle.push((response) => {
          // The commit cleaned the tree; the refresh that follows reads that.
          if (response.committed) git.applySnapshot(snapshot(0));
          resolve(response);
        });
      }),
  );
  backend.call = call as unknown as typeof backend.call;
  git.refreshStatus = vi.fn(async () => true);
  return { call, settle };
}

describe('pending changes', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useProjectsStore().currentProjectId = 'lit-review';
    useBackendStore().status = 'running';
    useGitStore().applySnapshot(snapshot(2));
  });

  it('commits and confirms', async () => {
    const { call, settle } = stubBackend();
    const pending = usePendingChangesStore();

    const done = pending.commit('Save changes');
    settle[0]({ committed: true });

    expect(await done).toBe(true);
    expect(call).toHaveBeenCalledWith('commit_changes', {
      project_id: 'lit-review',
      message: 'Save changes',
    });
    expect(useNotificationsStore().history.map((n) => n.title)).toEqual(['Saved']);
  });

  it('keeps quiet on the automatic path', async () => {
    const { settle } = stubBackend();
    const pending = usePendingChangesStore();

    const done = pending.save('Auto-save: records.bib', { quiet: true });
    settle[0]({ committed: true });

    expect(await done).toBe('saved');
    expect(useNotificationsStore().history).toHaveLength(0);
  });

  it('a Save click that lands during an automatic save waits for it and succeeds', async () => {
    const { call, settle } = stubBackend();
    const pending = usePendingChangesStore();

    const auto = pending.save('Auto-save: records.bib', { quiet: true });
    const click = pending.commit('Save changes');
    settle[0]({ committed: true });

    expect(await auto).toBe('saved');
    // The work the click was for is saved: it must not report "nothing to
    // commit" or make its caller give up before pushing.
    expect(await click).toBe(true);
    expect(call).toHaveBeenCalledOnce();
    expect(useNotificationsStore().history.map((n) => n.title)).toEqual(['Saved']);
  });

  it('commits again when the first save left work behind', async () => {
    const { call, settle } = stubBackend();
    const pending = usePendingChangesStore();

    const auto = pending.save('Auto-save', { quiet: true });
    const click = pending.commit('Save changes');
    settle[0]({ committed: false });
    await auto;
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
    settle[1]({ committed: true });

    expect(await click).toBe(true);
  });

  it('says so when there is nothing to commit', async () => {
    const { settle } = stubBackend();
    const pending = usePendingChangesStore();

    const done = pending.commit('Save changes');
    settle[0]({ committed: false });

    expect(await done).toBe(false);
    expect(useNotificationsStore().history.map((n) => n.title)).toEqual(['Nothing to commit']);
  });
});
