import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { useBackendStore } from './backend';
import { useProjectsStore } from './projects';
import { useNotificationsStore } from './notifications';
import { useGitStore } from './git';

/**
 * Uncommitted work, read off the one git snapshot (WP-07 §2).
 *
 * This store used to call `get_git_status` itself, which meant the header's
 * "unsaved changes" count and the git store's cleanliness flag could disagree
 * whenever one refreshed and the other didn't. It now derives everything from
 * `git.snapshot` and owns only the write actions (commit / discard).
 *
 * It does not decide *when* to save. People do, through `commit`; and the sync
 * coordinator does, through `save` (ADR 0007).
 */
export const usePendingChangesStore = defineStore('pendingChanges', () => {
  const backend = useBackendStore();
  const projects = useProjectsStore();
  const notifications = useNotificationsStore();
  const git = useGitStore();

  const isCommitting = ref(false);
  const isDiscarding = ref(false);

  const stagedRecordChanges = computed(() => git.snapshot?.stagedRecordChanges ?? []);

  const pendingCount = computed(() => {
    const status = git.snapshot;
    if (!status) return 0;
    return status.uncommittedChanges + status.untrackedFiles.length;
  });

  const hasPending = computed(() => pendingCount.value > 0);

  const stagedRecordCountsByType = computed(() => {
    const counts: Record<string, number> = {};
    for (const change of stagedRecordChanges.value) {
      counts[change.changeType] = (counts[change.changeType] ?? 0) + 1;
    }
    return counts;
  });

  /**
   * `saved`: a commit was written. `nothing`: there was nothing to commit.
   * `failed`: there was, and it could not be committed.
   */
  type CommitOutcome = 'saved' | 'nothing' | 'failed';

  /** The commit in flight, so a second caller waits for it instead of racing it. */
  let inFlight: Promise<CommitOutcome> | null = null;

  async function runCommit(message: string, quiet: boolean): Promise<CommitOutcome> {
    const projectId = projects.currentProjectId;
    if (!projectId || !backend.isRunning) return 'failed';

    isCommitting.value = true;
    try {
      const response = await backend.call('commit_changes', {
        project_id: projectId,
        message,
      });
      await git.refreshStatus();
      return response.committed ? 'saved' : 'nothing';
    } catch (err) {
      if (!quiet) {
        notifications.error(
          'Commit failed',
          err instanceof Error ? err.message : 'Unknown error',
        );
      }
      return 'failed';
    } finally {
      isCommitting.value = false;
    }
  }

  /**
   * Commit everything that is uncommitted, and say which of the three things
   * happened. `quiet` is the automatic path (ADR 0007): no toast either way,
   * the caller decides what a failure is worth saying.
   *
   * A save can be asked for while another is running: the Save button against
   * an automatic save, most often. The second caller waits for the first and
   * then finds its work already done, rather than committing an empty index
   * and reporting "nothing to commit" for a click that did reach its goal.
   */
  async function save(message: string, opts: { quiet?: boolean } = {}): Promise<CommitOutcome> {
    const trimmed = message.trim();
    if (!trimmed) return 'failed';
    while (inFlight) {
      await inFlight;
      if (!hasPending.value) return 'saved';
    }
    const run = runCommit(trimmed, opts.quiet === true);
    inFlight = run;
    try {
      return await run;
    } finally {
      inFlight = null;
    }
  }

  async function commit(message: string): Promise<boolean> {
    if (!projects.currentProjectId || !backend.isRunning) return false;
    const outcome = await save(message);
    if (outcome === 'saved') {
      notifications.success('Saved');
      return true;
    }
    if (outcome === 'nothing') notifications.info('Nothing to commit', 'No changes to commit');
    return false;
  }

  /**
   * Save what is unsaved, if anything. For operations that refuse to run on
   * uncommitted records. False only when there is unsaved work that could not
   * be saved, so the caller must not go on.
   */
  async function saveIfPending(message: string): Promise<boolean> {
    // Read git again: the last write's own refresh may still be under way.
    await git.refreshStatus();
    if (!hasPending.value) return true;
    const committed = await commit(message);
    return committed || !hasPending.value;
  }

  async function discardAll(): Promise<boolean> {
    if (!projects.currentProjectId || !backend.isRunning) return false;

    isDiscarding.value = true;
    try {
      const response = await backend.call('discard_changes', {
        project_id: projects.currentProjectId,
        confirm: true,
      });

      const discardedCount = response.discarded_files?.length ?? 0;
      notifications.success(
        'Discarded',
        `${discardedCount} file(s) reverted`,
      );
      await git.refreshStatus();
      return true;
    } catch (err) {
      notifications.error(
        'Discard failed',
        err instanceof Error ? err.message : 'Unknown error',
      );
      return false;
    } finally {
      isDiscarding.value = false;
    }
  }

  return {
    // state
    isCommitting,
    isDiscarding,
    // getters
    pendingCount,
    hasPending,
    stagedRecordChanges,
    stagedRecordCountsByType,
    // actions
    commit,
    save,
    saveIfPending,
    discardAll,
  };
});
