import { defineStore } from 'pinia';
import { ref, computed, toRaw, watch } from 'vue';
import { useProjectsStore } from './projects';
import { useNotificationsStore } from './notifications';
import { useConnectionStore } from './connection';
import type {
  GitBranchInfo,
  GitLogEntry,
  GitHubRelease,
  GitStateSnapshot,
  MergeAnalysis,
  MergeConflictResolution,
} from '@/types/window';
import type { BranchDelta } from '@/types/project';
import { useBackendStore } from './backend';
import { useProjectDataStore } from './projectData';
import { describeGitFailure, type GitOperation } from '@/lib/gitFailure';

// No interval polling. Remote state refreshes on: (a) window focus,
// (b) explicit user action (Refresh / Fetch buttons), (c) after a write
// operation's success hook. See `AppLayout.vue` and `Header.vue`.

export const useGitStore = defineStore('git', () => {
  const projects = useProjectsStore();
  const notifications = useNotificationsStore();
  const connection = useConnectionStore();

  // The one git snapshot, owned by the main process (WP-07 §2). Nothing in
  // this store writes git facts: every field below is derived from `snapshot`,
  // which is only ever replaced by `applySnapshot`.
  // Keyed by project id: the landing page lists branch/cleanliness for projects
  // that have been opened, and the current project's entry is `snapshot`.
  const snapshots = ref<Record<string, GitStateSnapshot>>({});
  const lastRefreshError = ref<string | null>(null);

  const snapshot = computed<GitStateSnapshot | null>(() =>
    projects.currentProjectId ? snapshots.value[projects.currentProjectId] ?? null : null,
  );

  function snapshotFor(projectId: string): GitStateSnapshot | null {
    return snapshots.value[projectId] ?? null;
  }

  const currentBranch = computed(() => snapshot.value?.branch ?? 'main');
  const ahead = computed(() => snapshot.value?.ahead ?? 0);
  const behind = computed(() => snapshot.value?.behind ?? 0);
  // main-vs-origin/main counts — independent of current branch so the
  // "collaborator pushed" banner can appear while on dev.
  const mainAhead = computed(() => snapshot.value?.mainAhead ?? 0);
  const mainBehind = computed(() => snapshot.value?.mainBehind ?? 0);
  const isClean = computed(() => snapshot.value?.isClean ?? true);
  const remoteUrl = computed(() => snapshot.value?.remoteUrl ?? null);
  const hasMergeConflict = computed(() => snapshot.value?.hasMergeConflict ?? false);
  const lastCommit = computed(() => snapshot.value?.lastCommit ?? null);

  const branches = ref<GitBranchInfo[]>([]);
  const isFetching = ref(false);
  const isPulling = ref(false);
  const isPushing = ref(false);
  const isSwitchingBranch = ref(false);
  const lastFetchTime = ref<number | null>(null);
  const recentCommits = ref<GitLogEntry[]>([]);
  const isOffline = computed(() => !connection.isOnline);

  // Conflict resolution state
  const isResolving = ref(false);
  const mergeAnalysis = ref<MergeAnalysis | null>(null);
  const showConflictDialog = ref(false);

  // Pull blocked by dirty working tree (uncommitted local changes). When this
  // is true, the UI shows PullBlockedDialog so the user can save-then-pull,
  // discard-then-pull, or reset to remote — without touching the terminal.
  const showPullBlockedDialog = ref(false);

  // Reset-to-remote (nuclear) recovery dialog. Opened from Recover menu or
  // from PullBlockedDialog as a last-resort escape hatch.
  const showResetToRemoteDialog = ref(false);
  const isResettingToRemote = ref(false);

  // Branch switch blocked by a dirty working tree. `git:checkout` refuses to
  // move HEAD while there are uncommitted changes (see gitCheckout) so the
  // user chooses save-or-discard instead of having decisions silently stashed
  // or carried onto the wrong branch.
  const showBranchSwitchBlockedDialog = ref(false);
  const blockedSwitchTarget = ref<string | null>(null);
  const blockedSwitchDirty = ref<{ uncommittedCount: number; untrackedCount: number } | null>(null);
  // Optional continuation for callers whose switch was only the first step of
  // a larger operation (e.g. publishing dev into main). Run once, after the
  // user resolved the dirty tree and the switch went through.
  const blockedSwitchResume = ref<null | (() => void | Promise<void>)>(null);

  // New state for dev/release model
  const releases = ref<GitHubRelease[]>([]);
  const isLoadingReleases = ref(false);
  const releasesLoaded = ref(false);
  const devAheadOfMain = ref(0);
  const mainAheadOfDev = ref(0);

  // Branch delta (record-level diff between dev and main)
  /**
   * The error code (or raw stderr) of the most recent failed push / pull /
   * `pushBranch`, cleared by the next success. The coordinator reads these to
   * tell a rejected push (fetch first) from a rejected credential (sign in)
   * from anything else (back off) — the primitives return a boolean, and a
   * boolean cannot carry that.
   */
  /** The branch to return to once a diverged `main` has been combined. */
  const returnBranchAfterMerge = ref<string | null>(null);
  const lastPushError = ref<string | null>(null);
  const lastPullError = ref<string | null>(null);
  const lastPushBranchError = ref<string | null>(null);
  const branchDelta = ref<BranchDelta | null>(null);
  const isLoadingDelta = ref(false);
  // Per-state record counts on dev (mirrored from branch delta's source).
  // Set whenever we have visibility into dev's state — i.e. when on dev itself
  // or on a review/* branch. Used by the sidebar to render dev's badges even
  // when the user is checked out on a temporary reviewer branch.
  const devRecordCounts = ref<Record<string, number> | null>(null);

  // Computed
  const hasRemote = computed(() => remoteUrl.value !== null);
  const isGitHubRemote = computed(() => remoteUrl.value?.includes('github.com') ?? false);
  const isDiverged = computed(() => ahead.value > 0 && behind.value > 0);
  const hasUnsavedChanges = computed(() => ahead.value > 0);
  const canPush = computed(() => ahead.value > 0 && !isDiverged.value && !isPushing.value);
  const canPull = computed(() => behind.value > 0 && ahead.value === 0 && !isPulling.value);

  const hasDevBranch = computed(() => branches.value.some((b) => b.name === 'dev'));
  const isOnMain = computed(() => currentBranch.value === 'main');
  const isOnDev = computed(() => currentBranch.value === 'dev');

  const latestRelease = computed(() => releases.value.length > 0 ? releases.value[0] : null);

  function nextReleaseVersion(bump: 'minor' | 'major' = 'minor'): string {
    const latest = latestRelease.value;
    if (!latest) return 'v1.0';

    const match = latest.tagName.match(/^v?(\d+)\.(\d+)/);
    if (!match) return 'v1.0';

    const major = parseInt(match[1], 10);
    const minor = parseInt(match[2], 10);

    if (bump === 'major') return `v${major + 1}.0`;
    return `v${major}.${minor + 1}`;
  }

  // Helpers
  function getProjectPath(): string | null {
    return projects.currentProject?.path ?? null;
  }

  /**
   * Report a failed sync operation as an actionable message.
   *
   * `git-manager` classifies remote failures into codes (REJECTED_FETCH_FIRST,
   * AUTH_FAILED, OFFLINE, …); this maps them to copy plus the single obvious
   * recovery, so a non-fast-forward push offers "Pull first" rather than
   * printing git's stderr.
   */
  function reportGitFailure(operation: GitOperation, error: string | undefined): void {
    if (error === 'OFFLINE') connection.markOffline();

    const copy = describeGitFailure(operation, error);
    if (copy.remedy === 'pull') {
      notifications.error(copy.title, copy.detail, {
        label: 'Pull now',
        onClick: () => void pull(),
      });
      return;
    }
    if (copy.remedy === 'signIn') {
      notifications.error(copy.title, copy.detail, {
        label: 'Sign in',
        onClick: () => {
          void import('./auth').then((m) => m.useAuthStore().login());
        },
      });
      return;
    }
    notifications.error(copy.title, copy.detail);
  }

  // Actions — serialization against concurrent git ops is handled by the
  // main-process git mutex (see `electron-app/src/main/gitMutex.ts`).
  async function fetch(): Promise<boolean> {
    const path = getProjectPath();
    if (!path || isFetching.value) return false;

    isFetching.value = true;
    try {
      const result = await window.git.fetch(path);
      if (result.success) {
        lastFetchTime.value = Date.now();
        connection.markOnline();
        await refreshStatus();
        // Another reviewer's progress lives on refs this fetch may have just
        // moved, and git state alone does not show it (their branch is not the
        // checked-out one). Task state only changes with remote refs, so only
        // a fetch that moved some pays for the re-read; panels read the store.
        if (result.refsChanged !== false) {
          const { useManagedReviewStore } = await import('./managedReview');
          await useManagedReviewStore().refresh();
        }
        return true;
      } else {
        // Offline is classified in the main process (dugite's parseError plus
        // the transport patterns in git-manager) — no stderr matching here.
        if (result.error === 'OFFLINE') connection.markOffline();
        return false;
      }
    } catch {
      connection.markOffline();
      return false;
    } finally {
      isFetching.value = false;
    }
  }

  /**
   * Pull the checked-out branch.
   *
   * `quiet` is the coordinator's automatic path: it records why a pull failed
   * in `lastPullError` and otherwise stays out of the way — no dialog, no
   * divergence flow, no toast. The coordinator surfaces what it cannot do
   * through the sync banner and indicator, and an unprompted modal mid-review
   * is what ADR 0004 rules out.
   */
  async function pull(options: { quiet?: boolean } = {}): Promise<boolean> {
    const path = getProjectPath();
    if (!path || isPulling.value) return false;

    isPulling.value = true;
    try {
      const result = await window.git.pull(path, true);
      lastPullError.value = result.success ? null : (result.error ?? 'Pull failed');
      if (!result.success && result.error === 'OFFLINE') connection.markOffline();
      if (!result.success && options.quiet) return false;
      if (result.success) {
        // The working tree changed wholesale — full invalidation through the
        // seam (bumps the request epoch, refreshes stores, reloads pages).
        await useProjectDataStore().invalidateAll();
        return true;
      } else if (result.error === 'DIVERGED') {
        // Trigger semantic conflict resolution instead of dead-end message
        await startDivergenceResolution();
        return false;
      } else if (result.error === 'DIRTY_WORKTREE') {
        // Local changes block the merge. Offer recovery options in a dialog
        // instead of a dead-end toast — the user never needs the terminal.
        showPullBlockedDialog.value = true;
        return false;
      } else {
        reportGitFailure('pull', result.error);
        return false;
      }
    } finally {
      isPulling.value = false;
    }
  }

  /**
   * Last-resort recovery: hard-reset the current branch to its remote
   * tracking branch. Wipes uncommitted local changes AND unpushed commits.
   * Callers must have confirmed with the user before invoking this.
   */
  async function resetToRemote(): Promise<boolean> {
    if (!projects.currentProjectId || isResettingToRemote.value) return false;
    const backend = useBackendStore();

    isResettingToRemote.value = true;
    try {
      const response = await backend.call('reset_to_remote', {
        project_id: projects.currentProjectId,
        confirm: true,
      });
      notifications.success(
        'Reset to remote',
        `Project now matches ${response.target_ref}.`,
      );
      showResetToRemoteDialog.value = false;
      showPullBlockedDialog.value = false;
      // The working tree was hard-reset — full invalidation so any in-memory
      // record / settings state matches the new tree.
      await useProjectDataStore().invalidateAll();
      return true;
    } catch (err) {
      notifications.error(
        'Reset failed',
        err instanceof Error ? err.message : 'Unknown error',
      );
      return false;
    } finally {
      isResettingToRemote.value = false;
    }
  }

  /**
   * Fast-forward local ``main`` to ``origin/main`` without requiring a checkout.
   * Used by the "collaborator pushed" banner when the user is off-main (e.g.
   * on ``dev``). If on main, reuses the normal pull path so the working tree
   * updates too.
   */
  async function fastForwardMain(): Promise<boolean> {
    const path = getProjectPath();
    if (!path || isPulling.value) return false;

    if (isOnMain.value) {
      return pull();
    }

    isPulling.value = true;
    try {
      const result = await window.git.fastForwardMain(path);
      if (result.success) {
        await refreshStatus();
        await refreshBranchDiff();
        void refreshBranchDelta(); // `main` moved, so what it lacks changed
        notifications.success('Main updated', 'Local main is now up to date with the remote.');
        return true;
      } else if (result.error === 'DIVERGED') {
        // The banner offers the recovery (`resolveDivergedMain`); the toast
        // only has to say that the click did not do it.
        notifications.error(
          'Cannot fast-forward main',
          'Local main has diverged from the remote. Use “Review & combine main” in the banner to resolve it.',
        );
        return false;
      } else {
        reportGitFailure('pull', result.error);
        return false;
      }
    } finally {
      isPulling.value = false;
    }
  }

  /**
   * Push the checked-out branch. `quiet` leaves the reporting to the caller
   * (the coordinator's automatic path reports a failure once, not per tick) and
   * also skips the success toast — a push the user did not ask for does not
   * need acknowledging.
   */
  async function push(options: { quiet?: boolean } = {}): Promise<boolean> {
    const path = getProjectPath();
    if (!path || isPushing.value) return false;

    isPushing.value = true;
    try {
      const result = await window.git.push(path);
      lastPushError.value = result.success ? null : (result.error ?? 'Push failed');
      if (result.success) {
        connection.markOnline();
        await refreshStatus();
        if (!options.quiet) notifications.success('Changes saved to remote');
        return true;
      } else {
        if (result.error === 'OFFLINE') connection.markOffline();
        if (!options.quiet) reportGitFailure('push', result.error);
        return false;
      }
    } finally {
      isPushing.value = false;
    }
  }

  /**
   * Push a branch by name, whether or not it is checked out — a reviewer
   * branch whose decisions were saved but never shared (see
   * `shareUnpublishedReviews`), or dev after a launch, which must not depend on
   * what HEAD is by then. Leaves the working tree alone.
   */
  async function pushBranch(
    branchName: string,
    options: { quiet?: boolean } = {},
  ): Promise<boolean> {
    const path = getProjectPath();
    if (!path) return false;
    const result = await window.git.pushBranch(path, branchName);
    lastPushBranchError.value = result.success ? null : (result.error ?? 'Push failed');
    if (result.success) {
      connection.markOnline();
      // When it is the checked-out branch, its ahead count just changed. So
      // does `mainAhead` when it is `main`: the coordinator keeps pushing
      // main for as long as the snapshot says it is ahead.
      if (branchName === currentBranch.value || branchName === 'main') await refreshStatus();
      return true;
    }
    if (result.error === 'OFFLINE') connection.markOffline();
    if (!options.quiet) reportGitFailure('push', result.error);
    return false;
  }

  /**
   * Adopt a snapshot from the main process — the only writer of git facts in
   * the renderer. Stored per project, so a late arrival for a project we just
   * left updates that project's entry instead of painting over the current one.
   */
  function applySnapshot(next: GitStateSnapshot | null): void {
    if (!next) return;
    snapshots.value = { ...snapshots.value, [next.projectId]: next };
  }

  // Every main-process git operation rebuilds the snapshot while it still
  // holds the mutex and pushes it here, so the store cannot lag a repo write.
  // Absent in store unit tests, which drive `applySnapshot` directly.
  if (typeof window !== 'undefined' && window.gitState) {
    window.gitState.onChanged(applySnapshot);
  }

  /**
   * Ask the main process to rebuild the snapshot. This is the only path in the
   * app that reads `get_git_status`.
   *
   * Never throws — a failed refresh leaves the previous snapshot in place and
   * records `lastRefreshError`, so a transient backend hiccup can't blank the
   * header or reject the caller's own operation. The invalidation seam reads
   * the return value to decide whether to flag the UI as stale.
   */
  async function refreshStatus(): Promise<boolean> {
    const path = getProjectPath();
    const projectId = projects.currentProjectId;
    if (!path || !projectId) return false;

    try {
      const result = await window.gitState.refresh(projectId, path);
      applySnapshot(result.state);
      lastRefreshError.value = result.success
        ? null
        : result.error ?? 'Failed to read git state';
      return result.success;
    } catch (err) {
      lastRefreshError.value = err instanceof Error ? err.message : 'Failed to read git state';
      return false;
    }
  }

  /**
   * Make sure the current project has a snapshot before anyone decides from
   * `currentBranch`. Without one the branch reads as `main`, so a caller that
   * ran before `initialize` (project load does) mistook a repo on `dev` or on a
   * reviewer branch for one on `main` and switched it.
   */
  async function ensureSnapshot(): Promise<void> {
    if (snapshot.value) return;
    await refreshStatus();
  }

  /**
   * Refresh the snapshot for a project that isn't the current one.
   *
   * The Reviews list needs branch and cleanliness for every project it shows,
   * not just the one that happens to be open, so it can't go through
   * `refreshStatus` (which is bound to `projects.currentProjectId`). Writes
   * through the same `applySnapshot` seam, so there is still one writer of git
   * facts. Never throws — a project that fails to read simply keeps no
   * snapshot and the list renders a dash for it.
   *
   * Deliberately refuses the current project, before and after the read. That
   * project's snapshot is owned by `initialize`/`refreshStatus` and by whatever
   * branch the app has just checked out; a read started at boot resolves later
   * and would republish the branch it saw *then*. Opening a fresh collaborator
   * clone is the case that bites: the app moves it main -> dev, and a late
   * background read would put `main` back into the snapshot.
   */
  async function refreshSnapshotFor(projectId: string, path: string): Promise<boolean> {
    if (!projectId || !path) return false;
    if (projectId === projects.currentProjectId) return false;
    try {
      const result = await window.gitState.refresh(projectId, path);
      // The user may have opened this project while the read was in flight.
      if (projectId === projects.currentProjectId) return false;
      applySnapshot(result.state);
      return result.success;
    } catch {
      return false;
    }
  }

  async function refreshBranches(): Promise<void> {
    const path = getProjectPath();
    if (!path) return;

    const projectId = projects.currentProjectId;
    const result = await window.git.listBranches(path);
    // Another review was opened while this was in flight: these are its
    // predecessor's branches.
    if (projects.currentProjectId !== projectId) return;
    if (result.success) {
      // `result.currentBranch` is deliberately ignored: the branch comes from
      // the snapshot, which has exactly one writer.
      branches.value = result.branches;
    }
  }

  /**
   * Check out ``branchName``.
   *
   * A dirty working tree blocks the switch (main-process `gitCheckout` refuses
   * to move HEAD). By default that opens BranchSwitchBlockedDialog so the user
   * explicitly saves or discards; pass ``promptOnDirty: false`` for callers
   * that render their own recovery UI.
   */
  async function switchBranch(
    branchName: string,
    options: { promptOnDirty?: boolean } = {},
  ): Promise<boolean> {
    const path = getProjectPath();
    if (!path) return false;
    // Skip if already on the target branch
    if (currentBranch.value === branchName) return true;

    isSwitchingBranch.value = true;
    // Freeze sidebar before reload so steps don't flicker during branch switch
    projects.snapshotSidebarState();
    try {
      await refreshStatus();

      const result = await window.git.checkout(path, branchName);
      if (!result.success) {
        if (result.error === 'DIRTY_WORKTREE') {
          blockedSwitchTarget.value = branchName;
          blockedSwitchDirty.value = result.dirty ?? null;
          blockedSwitchResume.value = null;
          if (options.promptOnDirty !== false) {
            showBranchSwitchBlockedDialog.value = true;
          }
          return false;
        }
        notifications.error('Branch switch failed', result.error || 'Unknown error');
        return false;
      }

      // No optimistic branch write: `git:checkout` rebuilt the snapshot under
      // the mutex before returning, so the store already reflects the switch.

      await refreshBranches();
      // A branch switch replaces the working tree wholesale, so it goes
      // through the same seam as pull/reset/merge: every store re-derives and
      // mounted pages reload against the new branch. Without this, a page that
      // triggered the switch itself (managed-review access check) would keep
      // rendering the pre-switch view.
      //
      // This is also the *only* project reload here. It used to be preceded by
      // a `projects.loadProject()`, whose work (status, settings, managed
      // review tasks) `invalidateAll` -> `refreshCurrentProject` then repeated
      // verbatim milliseconds later — every RPC twice, on a serialized pipe,
      // on the critical path of entering a managed review step.
      await useProjectDataStore().invalidateAll();
      refreshBranchDelta(); // Fire and forget
      return true;
    } finally {
      isSwitchingBranch.value = false;
      projects.endBranchSwitch();
    }
  }

  /**
   * Ensure the dev branch exists. Creates from main if it doesn't, pushes to remote.
   */
  async function ensureDevBranch(): Promise<boolean> {
    const path = getProjectPath();
    if (!path) return false;

    // Refresh branch list to avoid stale state (e.g. after project switch)
    if (!hasDevBranch.value) {
      await refreshBranches();
    }
    if (hasDevBranch.value) return true;

    const result = await window.git.createBranch(path, 'dev', 'main');
    if (!result.success) {
      // Branch may already exist on disk even if not in our list
      if (result.error?.includes('already exists')) {
        await refreshBranches();
        return true;
      }
      notifications.error('Failed to create dev branch', result.error || 'Unknown error');
      return false;
    }

    // Push new branch to remote if available
    if (hasRemote.value) {
      await window.git.push(path);
    }

    await refreshBranches();
    // Silent — dev branch creation is automatic and transparent to user
    return true;
  }

  /**
   * Merge dev into main: checkout main -> merge dev --ff-only -> push -> stay on main.
   */
  async function mergeDevIntoMain(): Promise<boolean> {
    const path = getProjectPath();
    if (!path) return false;

    // Switch to main first. A dirty tree refuses the checkout (see
    // gitCheckout) — surface it as the same save-or-discard choice the rest
    // of the app offers instead of leaking the error code into a toast.
    const checkoutResult = await window.git.checkout(path, 'main');
    if (!checkoutResult.success) {
      if (checkoutResult.error === 'DIRTY_WORKTREE') {
        blockedSwitchTarget.value = 'main';
        blockedSwitchDirty.value = checkoutResult.dirty ?? null;
        blockedSwitchResume.value = () => void mergeDevIntoMain();
        showBranchSwitchBlockedDialog.value = true;
        return false;
      }
      notifications.error('Failed to switch to main', checkoutResult.error);
      return false;
    }

    const mergeResult = await window.git.merge(path, 'dev', true);
    if (!mergeResult.success) {
      // Switch back to where we were
      await window.git.checkout(path, 'dev');
      notifications.error(
        'Merge failed',
        mergeResult.error || 'Cannot fast-forward merge. Try rebasing dev onto main first.',
      );
      return false;
    }

    // Push main. The merge is already done, so a failed push cannot undo the
    // publish — but it must not be reported as one that reached the remote.
    // `loadProject` below moves the user back to dev, and auto-push only
    // pushes the checked-out branch, so the coordinator retries main itself
    // (`mainAhead > 0` while main is not checked out).
    let pushError: string | null = null;
    if (hasRemote.value) {
      const pushResult = await window.git.push(path);
      if (pushResult.success) {
        connection.markOnline();
      } else {
        pushError = pushResult.error ?? 'Push failed';
        if (pushError === 'OFFLINE') connection.markOffline();
      }
    }

    // Reload project data + branches
    if (projects.currentProjectId) {
      await projects.loadProject(projects.currentProjectId);
    }
    await refreshBranches();
    await refreshBranchDiff();

    if (pushError !== null) {
      reportGitFailure('push', pushError);
      notifications.warning(
        'Approved here, not yet shared',
        pushError === 'OFFLINE'
          ? 'The approved version is on this computer only. It is uploaded automatically once the connection is back.'
          : 'The approved version is on this computer only. It is uploaded automatically once the problem above is resolved.',
      );
      return true;
    }

    notifications.success('Changes approved', 'Your changes are now the approved version of the review.');
    return true;
  }

  /**
   * Recover from a `main` that has diverged from `origin/main`: this computer
   * published, then a collaborator published too, and neither side's `main` is
   * an ancestor of the other. `fastForwardMain` cannot help, and nothing else
   * in the UI checks `main` out.
   *
   * Switches to `main` and runs the same combine flow as any diverged branch
   * (`startDivergenceResolution`); once the merge commit exists, `main` is
   * ahead of `origin/main` only, and the coordinator pushes it. A dirty tree
   * blocks the switch and gets the usual save-or-discard dialog, which resumes
   * here.
   */
  async function resolveDivergedMain(): Promise<boolean> {
    const path = getProjectPath();
    if (!path) return false;
    const returnTo = currentBranch.value;

    if (!isOnMain.value) {
      const switched = await switchBranch('main', { promptOnDirty: true });
      if (!switched) {
        // A dirty tree opened the save-or-discard dialog; resume here after it.
        if (showBranchSwitchBlockedDialog.value) {
          blockedSwitchResume.value = () => void resolveDivergedMain();
        }
        return false;
      }
    }

    // `ahead`/`behind` now describe main itself.
    returnBranchAfterMerge.value = returnTo !== 'main' ? returnTo : null;
    await startDivergenceResolution();

    // A conflict dialog keeps the user on main until they decide
    // (`applyMergeResolutions` / `cancelMerge` take them back); otherwise the
    // merge is already done and they go back to where they were working.
    if (!showConflictDialog.value) await returnToBranchAfterMerge();
    return true;
  }

  /** Leave `main` again after `resolveDivergedMain` has finished with it. */
  async function returnToBranchAfterMerge(): Promise<void> {
    const target = returnBranchAfterMerge.value;
    returnBranchAfterMerge.value = null;
    if (target && currentBranch.value === 'main') {
      await switchBranch(target, { promptOnDirty: false });
    }
  }

  /**
   * Refresh the commit difference between dev and main.
   */
  let branchDiffSeq = 0;
  async function refreshBranchDiff(): Promise<void> {
    const path = getProjectPath();
    if (!path || !hasDevBranch.value) {
      devAheadOfMain.value = 0;
      mainAheadOfDev.value = 0;
      return;
    }

    const projectId = projects.currentProjectId;
    const seq = ++branchDiffSeq;
    let counts: [number, number] = [0, 0];
    try {
      const [devAhead, mainAhead] = await Promise.all([
        window.git.revListCount(path, 'main', 'dev'),
        window.git.revListCount(path, 'dev', 'main'),
      ]);
      counts = [devAhead.success ? devAhead.count : 0, mainAhead.success ? mainAhead.count : 0];
    } catch {
      // Leave the zeros.
    }
    // Newest read wins, and a read for a review that is no longer open is
    // dropped.
    if (seq !== branchDiffSeq || projects.currentProjectId !== projectId) return;
    [devAheadOfMain.value, mainAheadOfDev.value] = counts;
  }

  /**
   * Refresh the record-level delta between dev and main.
   *
   * The reviewer branch is temporary — its working-tree counts diverge from
   * dev as the user screens records. For sidebar progress we always want
   * dev's view, so when checked out on a review/* branch we explicitly ask
   * the backend to read records from dev's tree (no checkout needed).
   */
  async function refreshBranchDelta(): Promise<void> {
    if (!projects.currentProjectId) {
      branchDelta.value = null;
      devRecordCounts.value = null;
      return;
    }

    const branch = currentBranch.value;
    let sourceBranch: string | undefined;
    if (branch === 'dev') {
      sourceBranch = undefined; // backend defaults to active branch
    } else if (branch.startsWith('review/')) {
      sourceBranch = 'dev';
    } else {
      // main or any other branch — nothing meaningful to show
      branchDelta.value = null;
      devRecordCounts.value = null;
      return;
    }

    const backend = useBackendStore();
    const projectId = projects.currentProjectId;
    isLoadingDelta.value = true;
    try {
      const response = await backend.call('get_branch_delta', {
        project_id: projectId,
        ...(sourceBranch ? { source_branch: sourceBranch } : {}),
      });
      // Written only for the review that asked.
      if (projects.currentProjectId !== projectId) return;
      if (response.success) {
        branchDelta.value = response;
        devRecordCounts.value = response.source_branch_counts ?? null;
      }
    } catch {
      if (projects.currentProjectId !== projectId) return;
      branchDelta.value = null;
      devRecordCounts.value = null;
    } finally {
      isLoadingDelta.value = false;
    }
  }

  /**
   * Load GitHub releases for the current project.
   */
  async function loadReleases(): Promise<void> {
    const remote = remoteUrl.value;
    if (!remote || !remote.includes('github.com')) {
      // Non-GitHub (or absent) remote: there are no releases to fetch, but the
      // section still has to stop loading. Without this flag the Overview's
      // spinner is gated on `!releasesLoaded` forever.
      releases.value = [];
      releasesLoaded.value = true;
      return;
    }

    const projectId = projects.currentProjectId;
    isLoadingReleases.value = true;
    try {
      const result = await window.github.listReleases({ remoteUrl: remote });
      if (projects.currentProjectId !== projectId) return;
      if (result.success) {
        releases.value = result.releases;
      }
    } catch {
      // Silently fail — releases are non-critical
    } finally {
      isLoadingReleases.value = false;
      // Only for the review that asked: the flag belongs to whichever review
      // is open now, and it has not loaded its own releases.
      if (projects.currentProjectId === projectId) releasesLoaded.value = true;
    }
  }

  /**
   * Create a GitHub release (tag + push + release).
   */
  async function createRelease(params: { tagName: string; name: string; body: string }): Promise<boolean> {
    const path = getProjectPath();
    if (!path) {
      notifications.error('Release failed', 'No project selected');
      return false;
    }
    const remote = remoteUrl.value;
    if (!remote) {
      notifications.error('Release failed', 'No remote repository configured. Push to GitHub first.');
      return false;
    }

    try {
      const result = await window.github.createRelease({
        remoteUrl: remote,
        tagName: params.tagName,
        name: params.name,
        body: params.body,
        projectPath: path,
      });

      if (result.success) {
        // Optimistically prepend the new release so it appears instantly
        if (result.release) {
          releases.value = [result.release, ...releases.value];
          // The panel waits on this flag, and an empty list that was never
          // loaded must not keep it spinning behind a release that exists.
          releasesLoaded.value = true;
        } else {
          // Fallback: reload from GitHub if response didn't include release data
          await loadReleases();
        }
        notifications.success('Release created', `${params.tagName} published on GitHub`);
        return true;
      } else {
        notifications.error('Release failed', result.error || 'Unknown error');
        return false;
      }
    } catch (err) {
      notifications.error('Release failed', err instanceof Error ? err.message : 'Unexpected error');
      return false;
    }
  }

  async function loadRecentCommits(count = 10): Promise<void> {
    const path = getProjectPath();
    if (!path) return;

    const result = await window.git.log(path, count);
    if (result.success) {
      recentCommits.value = result.commits;
    }
  }

  /**
   * Analyze divergence via the engine and either auto-merge, show the
   * conflict resolution dialog, or report blockers.
   */
  async function startDivergenceResolution(): Promise<void> {
    const path = getProjectPath();
    if (!path || !projects.currentProjectId || isResolving.value) return;

    isResolving.value = true;
    try {
      const result = await window.git.analyzeDivergence(path, projects.currentProjectId);
      if (!result.success || !result.analysis) {
        notifications.error('Sync failed', result.error || 'Could not analyze changes. Please try again.');
        return;
      }

      if (result.analysis.blockers.length > 0) {
        // The engine refuses to merge (non-status record drift, unmergeable
        // files). Local state is untouched — surface why and stop.
        const reasons = result.analysis.blockers.map((b) => b.reason).join('; ');
        notifications.error(
          'Cannot combine changes automatically',
          `${reasons}. Your local changes are unchanged.`,
        );
        return;
      }

      mergeAnalysis.value = result.analysis;

      if (!result.analysis.hasConflicts) {
        // No decisions needed — merge silently
        await applyMergeResolutions([]);
      } else {
        // Has conflicts — show dialog
        showConflictDialog.value = true;
      }
    } catch {
      notifications.error('Sync failed', 'An unexpected error occurred.');
    } finally {
      if (!showConflictDialog.value) {
        isResolving.value = false;
      }
    }
  }

  /**
   * Combine a diverged branch with its upstream *without ever asking* — the
   * coordinator's automatic path.
   *
   * Deliberately narrower than `startDivergenceResolution`: it applies only
   * the merge that needs no decision (no blockers, no conflicts) and
   * otherwise gives up quietly, leaving the branch diverged for the sync
   * banner and the `useSyncGate` boundaries to raise with the user. Opening
   * the conflict dialog from here would put a modal on screen mid-screening,
   * which ADR 0004 rules out; reporting a failure would put a toast there for
   * a situation the banner is already showing.
   *
   * Returns true only when the divergence is actually gone.
   */
  async function tryAutoResolveDivergence(): Promise<boolean> {
    const path = getProjectPath();
    if (!path || !projects.currentProjectId || isResolving.value) return false;

    isResolving.value = true;
    let analysis: MergeAnalysis;
    try {
      const result = await window.git.analyzeDivergence(path, projects.currentProjectId);
      if (!result.success || !result.analysis) return false;
      if (result.analysis.blockers.length > 0) return false;
      if (result.analysis.hasConflicts) return false;
      analysis = result.analysis;
    } catch {
      return false;
    } finally {
      // `applyMergeResolutions` takes the flag again; releasing it here keeps
      // the early returns from leaving the UI stuck in "Syncing...".
      isResolving.value = false;
    }

    mergeAnalysis.value = analysis;
    const merged = await applyMergeResolutions([]);
    if (!merged) mergeAnalysis.value = null;
    return merged;
  }

  /**
   * Apply user's conflict resolutions and complete the merge.
   */
  async function applyMergeResolutions(resolutions: MergeConflictResolution[]): Promise<boolean> {
    const path = getProjectPath();
    if (!path || !projects.currentProjectId || !mergeAnalysis.value) {
      return false;
    }

    isResolving.value = true;
    try {
      // Strip Vue reactive proxies — IPC requires plain objects
      const rawResolutions = JSON.parse(JSON.stringify(toRaw(resolutions)));
      const result = await window.git.applyMerge(path, projects.currentProjectId, rawResolutions);
      if (result.success) {
        if (result.pushed === false) {
          notifications.info(
            'Merged locally — upload pending',
            'Your changes were combined, but uploading to the remote failed. Use Sync to upload when you are back online.',
          );
        } else {
          notifications.success(
            'Synced successfully',
            'Your changes and your collaborator\'s changes have been combined.',
          );
        }
        showConflictDialog.value = false;
        mergeAnalysis.value = null;
        // The merge rewrote the working tree — full invalidation picks up
        // merged records and settings everywhere.
        await useProjectDataStore().invalidateAll();
        await returnToBranchAfterMerge();
        return true;
      } else {
        notifications.error('Sync failed', result.error || 'Could not apply changes.');
        return false;
      }
    } finally {
      isResolving.value = false;
    }
  }

  /**
   * Cancel conflict resolution — preserve local state.
   */
  function cancelMerge(): void {
    showConflictDialog.value = false;
    mergeAnalysis.value = null;
    isResolving.value = false;
    void returnToBranchAfterMerge();
    notifications.info(
      'Sync canceled',
      'Your local changes are preserved. You can resolve this later.',
    );
  }

  async function abortMerge(): Promise<boolean> {
    const path = getProjectPath();
    if (!path) return false;

    const result = await window.git.abortMerge(path);
    if (result.success) {
      // `git:abort-merge` refreshed the snapshot; hasMergeConflict follows it.
      notifications.success('Merge aborted');
      return true;
    }
    notifications.error('Failed to abort merge', result.error);
    return false;
  }

  /**
   * Initialize git state for the current project.
   *
   * Performs a one-shot sync. After this, freshness is driven by window-focus
   * refresh, explicit user actions (Refresh / Fetch buttons), and post-write
   * hooks — no intervals.
   */
  async function initialize(): Promise<void> {
    await refreshStatus();
    await refreshBranches();
    await refreshBranchDiff();
    refreshBranchDelta(); // Fire and forget
    if (hasRemote.value) {
      await fetch();
      // Called unconditionally: `loadReleases` handles the non-GitHub case
      // itself. Gating the call here meant `releasesLoaded` never flipped for
      // a non-GitHub remote, and the Overview's Releases panel — which is
      // rendered whenever a remote exists — spun forever.
      loadReleases(); // Fire and forget
    }
  }

  // When the renderer transitions offline -> online, re-sync remote-aware
  // state so the user sees fresh counts without having to click Refresh.
  // The handler is store-global; it no-ops when there's no current project.
  connection.onReconnect(() => {
    if (!getProjectPath()) return;
    void fetch().then(() => {
      loadReleases();
    });
  });

  // The remote appears after the review was opened ("Push to GitHub" on a
  // local-only review) or changes: `initialize` loaded releases only if a
  // remote existed at that moment, so the Releases panel would spin forever.
  // A project switch is `initialize`'s business, hence the project check.
  watch(
    () => [projects.currentProjectId, remoteUrl.value] as const,
    ([projectId, remote], [prevProjectId, prevRemote]) => {
      if (!projectId || projectId !== prevProjectId || remote === prevRemote) return;
      void loadReleases();
    },
  );

  // Commits, pulls, merges and branch switches all rebuild the snapshot in the
  // main process, so a new tip is the one signal that covers every path that
  // can change how far dev is ahead of main. Without it the Publish button
  // only learned of a commit when the review was reopened.
  watch(
    () =>
      snapshot.value
        ? `${snapshot.value.projectId}|${snapshot.value.branch}|${snapshot.value.lastCommit?.hash ?? ''}|${snapshot.value.mainAhead}|${snapshot.value.mainBehind}`
        : null,
    (key) => {
      if (key !== null) void refreshBranchDiff();
    },
  );

  /**
   * Drop what is held for a project that no longer exists, in the renderer and
   * in the main process. A project cloned again under the same id must not
   * start from the deleted one's branch, remote and counts.
   */
  async function forgetProject(projectId: string): Promise<void> {
    const { [projectId]: _dropped, ...rest } = snapshots.value;
    snapshots.value = rest;
    try {
      await window.gitState.forget(projectId);
    } catch {
      // Nothing to forget in main if the bridge is unavailable.
    }
  }

  function cleanup(): void {
    // `snapshots` deliberately survives: the landing page shows branch and
    // cleanliness for projects that have been opened this session.
    lastRefreshError.value = null;
    branches.value = [];
    recentCommits.value = [];
    releases.value = [];
    releasesLoaded.value = false;
    isResolving.value = false;
    mergeAnalysis.value = null;
    showConflictDialog.value = false;
    showPullBlockedDialog.value = false;
    showResetToRemoteDialog.value = false;
    isResettingToRemote.value = false;
    showBranchSwitchBlockedDialog.value = false;
    blockedSwitchTarget.value = null;
    blockedSwitchDirty.value = null;
    blockedSwitchResume.value = null;
    devAheadOfMain.value = 0;
    mainAheadOfDev.value = 0;
    branchDelta.value = null;
    devRecordCounts.value = null;
  }

  return {
    // State
    snapshots,
    snapshot,
    snapshotFor,
    lastRefreshError,
    lastCommit,
    currentBranch,
    branches,
    ahead,
    behind,
    mainAhead,
    mainBehind,
    isClean,
    remoteUrl,
    isFetching,
    isPulling,
    isPushing,
    isSwitchingBranch,
    lastFetchTime,
    recentCommits,
    hasMergeConflict,
    isOffline,
    isResolving,
    mergeAnalysis,
    showConflictDialog,
    showPullBlockedDialog,
    showResetToRemoteDialog,
    isResettingToRemote,
    showBranchSwitchBlockedDialog,
    blockedSwitchTarget,
    blockedSwitchDirty,
    blockedSwitchResume,
    releases,
    isLoadingReleases,
    releasesLoaded,
    devAheadOfMain,
    mainAheadOfDev,
    branchDelta,
    isLoadingDelta,
    devRecordCounts,
    // Computed
    hasRemote,
    isGitHubRemote,
    isDiverged,
    hasUnsavedChanges,
    canPush,
    canPull,
    hasDevBranch,
    isOnMain,
    isOnDev,
    latestRelease,
    // Actions
    applySnapshot,
    nextReleaseVersion,
    /**
     * Remote git primitives. INTERNAL — the sync coordinator
     * (`stores/sync.ts`) is the only permitted caller.
     *
     * They are deliberately not top-level members of this store: the
     * coordinator owns *when* the app talks to the remote (suspension while a
     * walkthrough is in progress, the push debounce, offline handling,
     * escalation of a diverged repo to the merge flow). A call site that
     * reaches past it re-introduces exactly the drift this indirection exists
     * to prevent, so `architecture.test.ts` fails the build on any reference
     * to `__remoteOps` outside this file and `stores/sync.ts`.
     *
     * Need to sync from new code? Call `useSyncStore().pullNow()` /
     * `.pushNow()` / `.fetchNow()` / `.syncNow()`.
     */
    __remoteOps: { fetch, pull, push, pushBranch, fastForwardMain, tryAutoResolveDivergence },
    lastPushError,
    lastPullError,
    lastPushBranchError,
    reportGitFailure,
    refreshStatus,
    ensureSnapshot,
    refreshSnapshotFor,
    forgetProject,
    refreshBranches,
    switchBranch,
    ensureDevBranch,
    mergeDevIntoMain,
    resolveDivergedMain,
    refreshBranchDiff,
    refreshBranchDelta,
    loadReleases,
    createRelease,
    loadRecentCommits,
    abortMerge,
    startDivergenceResolution,
    applyMergeResolutions,
    cancelMerge,
    initialize,
    cleanup,
    resetToRemote,
  };
});
