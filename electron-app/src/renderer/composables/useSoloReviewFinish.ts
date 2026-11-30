import { ref } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useBackendStore } from '@/stores/backend';
import { useGitStore } from '@/stores/git';
import { useManagedReviewStore } from '@/stores/managedReview';
import { useNotificationsStore } from '@/stores/notifications';
import { usePendingChangesStore } from '@/stores/pendingChanges';
import { useProjectsStore } from '@/stores/projects';
import { ensureWorkingBranch, retireReviewerBranches } from './useManagedTaskAccess';
import type { ManagedReviewTask } from '@/types/generated/rpc';

/** A task one person reviews alone: nobody to reconcile against. */
export function isSoloTask(task: Pick<ManagedReviewTask, 'mode'> | null | undefined): boolean {
  return task?.mode === 'single_reviewer';
}

const isFinishing = ref(false);

/**
 * Finish a task reviewed alone: what reconciliation does for a pair, without
 * the Reconcile step.
 *
 * A lone reviewer has nobody to disagree with, so every decision resolves
 * automatically and there is nothing for a person to look at. Saves the
 * decisions still in the working tree onto the review branch, moves to dev,
 * applies them there (the same `apply_reconciliation` a pair's walkthrough
 * ends with, so the audit trail is the same), and retires the review branch.
 *
 * Records whose metadata changed on dev or on the review branch since the
 * launch block a pair's reconciliation until someone overrides them. Alone,
 * that someone is the reviewer, and there is no other screen for it: the
 * override is applied here (dev's metadata is kept, the decision applied on
 * top). Records missing from a branch stay blocked, and the error says so.
 *
 * Returns true once the decisions are on dev.
 */
export function useSoloReviewFinish() {
  async function finishSoloReview(task: ManagedReviewTask): Promise<boolean> {
    if (isFinishing.value) return false;
    const auth = useAuthStore();
    const backend = useBackendStore();
    const git = useGitStore();
    const managedReview = useManagedReviewStore();
    const notifications = useNotificationsStore();
    const pending = usePendingChangesStore();
    const projects = useProjectsStore();

    const projectId = projects.currentProjectId;
    if (!projectId || !isSoloTask(task)) return false;
    const kindLabel = task.kind === 'screen' ? 'Screen' : 'Prescreen';

    isFinishing.value = true;
    try {
      // Decisions live in the working tree until they are committed, and
      // apply reads the review branch's commits.
      if (!(await pending.saveIfPending(`${kindLabel}: save decisions`))) return false;
      if (!(await ensureWorkingBranch())) return false;

      let response;
      try {
        response = await backend.call('apply_reconciliation', {
          project_id: projectId,
          task_id: task.id,
          resolutions: [],
          resolved_by: auth.user?.login ?? 'local-user',
          override_blocks: true,
        });
      } catch (err) {
        notifications.error(
          `${kindLabel} could not be finished`,
          err instanceof Error ? err.message : 'Unknown error',
        );
        return false;
      }

      notifications.success(
        `${kindLabel} finished`,
        `${response.resolved_count} decision${response.resolved_count === 1 ? '' : 's'} applied to dev.`,
      );
      await git.refreshStatus();
      await managedReview.refresh();

      // The review branch has done its job: its decisions are on dev and in
      // the audit trail. A failure here leaves a branch behind, nothing more.
      try {
        const retired = await retireReviewerBranches(response.retired_branches ?? []);
        if (retired.failed.length > 0) {
          notifications.info(
            'Your review branch remains',
            `${retired.failed.join(', ')} could not be deleted. Your decisions are applied.`,
          );
        }
      } catch (err) {
        notifications.info(
          'Your review branch was not cleaned up',
          `${err instanceof Error ? err.message : 'Unknown error'}. Your decisions are applied.`,
        );
      }
      return true;
    } finally {
      isFinishing.value = false;
    }
  }

  return { isFinishing, finishSoloReview };
}
