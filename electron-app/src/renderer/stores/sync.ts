import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { useGitStore } from './git';
import { useBackendStore } from './backend';
import { useConnectionStore } from './connection';
import { useAuthStore } from './auth';
import { useNotificationsStore } from './notifications';
import { useProjectsStore } from './projects';
import { usePendingChangesStore } from './pendingChanges';
import { autoSaveMessage } from '@/lib/autoSave';
import {
  computeSyncEscalation,
  decideAutoSync,
  type AutoSyncAction,
  type IdleReason,
  type OperationFailure,
  type PushFailure,
  type SyncEscalation,
} from '@/lib/syncPolicy';

/**
 * The sync coordinator: the single owner of when this app talks to the remote.
 *
 * Every fetch, pull and push in the renderer goes through here — automatic and
 * user-initiated alike — so there is exactly one place that knows about
 * suspension, debouncing, offline handling, invalidation and conflict
 * escalation. It also saves: uncommitted work can be neither pushed nor pulled
 * over, so committing it is the first step of keeping two clones close
 * (ADR 0007). The git store's remote primitives are deliberately not on its
 * public surface (see `git.__remoteOps`), so a future call site cannot start
 * its own private sync path without the type checker and
 * `architecture.test.ts` both objecting.
 *
 * Policy lives in `lib/syncPolicy.ts` and is pure. This store only executes.
 */

/** How often the policy is evaluated. Cheap: it is a pure function over refs. */
const TICK_MS = 5_000;
/** Background fetch cadence. Fetch is read-only and does not touch the tree. */
const FETCH_INTERVAL_MS = 90_000;
/** Spread across clients so two collaborators don't fetch in lockstep. */
const FETCH_JITTER_MS = 15_000;
/**
 * Quiet period after the branch first goes ahead before auto-push fires.
 *
 * The window is anchored to the *first* unpushed commit, not the latest, so a
 * streak of decisions still collapses into one push while the wait stays
 * bounded: work reaches the remote ~2s after it is committed no matter how
 * long the streak runs. The tick alone cannot deliver that — it samples every
 * `TICK_MS` — so `watchAhead` arms a timer the moment the snapshot changes and
 * the tick is only the backstop.
 */
const PUSH_DEBOUNCE_MS = 2_000;
/**
 * How long a failed auto-resolve suppresses the next attempt. `analyze_merge`
 * re-parses the whole record set, and divergence the engine declined to merge
 * on its own does not become mergeable a tick later — so retrying on the tick
 * would spend real work to reach the same "ask the user" every 5s.
 */
const RESOLVE_RETRY_MS = 60_000;
/**
 * Quiet period after the last change to the uncommitted work before it is
 * committed. Anchored to the *latest* change, unlike the push window: a commit
 * is permanent history, so a burst of writes (an import followed by its
 * preparation, a few fields of one form) should land as one commit, and the
 * burst is over when the writes stop.
 */
const SAVE_DEBOUNCE_MS = 3_000;

/**
 * First retry delay after a failed remote operation; it doubles with each
 * consecutive failure up to `RETRY_MAX_MS`. The tick runs every 5s, so without
 * this a failure that does not clear itself repeats at the tick rate — twelve
 * error toasts a minute, or a fetch storm against an unreachable remote.
 */
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 5 * 60_000;

const AUTO_PULL_KEY = 'sync.autoPull';
const AUTO_PUSH_KEY = 'sync.autoPush';
const AUTO_SAVE_KEY = 'sync.autoSave';

type RemoteOperation =
  | 'fetch'
  | 'pull'
  | 'push'
  | 'pushBranch'
  | 'resolve'
  | 'fastForwardMain'
  // Not remote, but it must not overlap a pull or a merge, which rewrite the
  // tree it commits.
  | 'save';

function readPreference(key: string): boolean {
  try {
    return localStorage.getItem(key) !== 'false';
  } catch {
    return true;
  }
}

function writePreference(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? 'true' : 'false');
  } catch {
    // A blocked storage backend must not break syncing.
  }
}

export const useSyncStore = defineStore('sync', () => {
  const git = useGitStore();
  const backend = useBackendStore();
  const connection = useConnectionStore();
  const notifications = useNotificationsStore();
  const projects = useProjectsStore();
  const pending = usePendingChangesStore();

  const autoPullEnabled = ref(readPreference(AUTO_PULL_KEY));
  const autoPushEnabled = ref(readPreference(AUTO_PUSH_KEY));
  const autoSaveEnabled = ref(readPreference(AUTO_SAVE_KEY));

  /** Active hold-off reasons, most recent last. Empty means auto-sync may run. */
  const suspensions = ref<string[]>([]);

  const lastFetchAt = ref<number | null>(null);
  const aheadSince = ref<number | null>(null);
  /** When the uncommitted work last changed; starts the save debounce. */
  const lastChangeAt = ref<number | null>(null);
  const lastResolveAttemptAt = ref<number | null>(null);
  const lastSyncAt = ref<number | null>(null);
  const lastIdleReason = ref<IdleReason | null>(null);

  // Failure memory. The policy is pure, so what failed and when lives here and
  // is handed to it on every tick.
  const pushFailure = ref<PushFailure | null>(null);
  const mainPushFailure = ref<PushFailure | null>(null);
  const pullFailure = ref<OperationFailure | null>(null);
  const fetchFailure = ref<OperationFailure | null>(null);
  const saveFailure = ref<OperationFailure | null>(null);

  /** A coordinator-driven git operation is in flight. */
  const busy = ref(false);
  const isRunning = ref(false);
  /** The operation behind `busy`, so later requests can wait on it. */
  let inFlight: { kind: RemoteOperation; done: Promise<unknown> } | null = null;

  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let fetchJitter = Math.floor(Math.random() * FETCH_JITTER_MS);

  const escalation = computed<SyncEscalation | null>(() =>
    computeSyncEscalation({
      hasRemote: git.hasRemote,
      ahead: git.ahead,
      behind: git.behind,
      isClean: git.isClean,
      hasMergeConflict: git.hasMergeConflict,
      autoPullEnabled: autoPullEnabled.value,
      autoSaveActive: autoSaveEnabled.value && saveFailure.value === null && !git.isOnMain,
      mainAhead: git.mainAhead,
      mainBehind: git.mainBehind,
      isOnMain: git.isOnMain,
    }),
  );

  const isSuspended = computed(() => suspensions.value.length > 0);

  /**
   * What is wrong with syncing that the user can act on, or null. Read by the
   * sync indicator: an automatic path that fails quietly must still say so
   * somewhere, or "synced" is a claim nobody can check.
   */
  const problem = computed<{
    kind: 'auth' | 'push' | 'pull' | 'save';
    message: string;
  } | null>(() => {
    // First: nothing after it can happen until the work is committed.
    if (saveFailure.value) {
      return {
        kind: 'save',
        message: 'Your changes could not be saved automatically. Saving will retry on its own; use the Save button to try now.',
      };
    }
    if (pushFailure.value?.kind === 'auth' || mainPushFailure.value?.kind === 'auth') {
      return {
        kind: 'auth',
        message: 'GitHub rejected your sign-in, so your changes are not being shared. Sign in again to resume.',
      };
    }
    if (pushFailure.value && pushFailure.value.kind !== 'rejected') {
      return {
        kind: 'push',
        message: 'Your changes could not be pushed. Syncing will retry on its own; use Sync now to retry immediately.',
      };
    }
    if (mainPushFailure.value) {
      return {
        kind: 'push',
        message: 'Your approved version could not be uploaded. Syncing will retry on its own.',
      };
    }
    if (pullFailure.value) {
      return {
        kind: 'pull',
        message: 'Collaborators’ changes could not be pulled in. Syncing will retry on its own.',
      };
    }
    return null;
  });

  /**
   * Ask auto-sync to hold off while something is in progress that a working
   * tree change would disrupt — a screening walkthrough, an open sync dialog.
   * Returns the release function; callers must call it (the `useSyncSuspense`
   * composable ties this to the component lifecycle so it cannot leak).
   *
   * Suspension never blocks a fetch: remote counts stay accurate throughout,
   * so the moment the hold lifts the coordinator already knows what to do.
   */
  function suspend(reason: string): () => void {
    const token = `${reason}#${Math.random().toString(36).slice(2, 8)}`;
    suspensions.value = [...suspensions.value, token];
    let released = false;
    return () => {
      if (released) return;
      released = true;
      suspensions.value = suspensions.value.filter((t) => t !== token);
    };
  }

  function policyInput(now: number) {
    return {
      hasRemote: git.hasRemote,
      isOnline: connection.isOnline,
      ahead: git.ahead,
      behind: git.behind,
      isClean: git.isClean,
      hasMergeConflict: git.hasMergeConflict,
      busy: busy.value,
      operationRunning: backend.runningOperation !== null,
      suspensions: suspensions.value,
      autoPullEnabled: autoPullEnabled.value,
      autoPushEnabled: autoPushEnabled.value,
      autoSaveEnabled: autoSaveEnabled.value,
      isOnMain: git.isOnMain,
      lastChangeAt: lastChangeAt.value,
      saveDebounceMs: SAVE_DEBOUNCE_MS,
      saveFailure: saveFailure.value,
      lastFetchAt: lastFetchAt.value,
      aheadSince: aheadSince.value,
      lastResolveAttemptAt: lastResolveAttemptAt.value,
      now,
      fetchIntervalMs: FETCH_INTERVAL_MS + fetchJitter,
      pushDebounceMs: PUSH_DEBOUNCE_MS,
      resolveRetryMs: RESOLVE_RETRY_MS,
      pushFailure: pushFailure.value,
      pullFailure: pullFailure.value,
      fetchFailure: fetchFailure.value,
      mainPushFailure: mainPushFailure.value,
      mainUnpushed: git.mainAhead > 0 && git.mainBehind === 0 && !git.isOnMain,
      retryBaseMs: RETRY_BASE_MS,
      retryMaxMs: RETRY_MAX_MS,
    };
  }

  // --- Execution ---

  /**
   * Run one remote operation at a time.
   *
   * A request that arrives while another operation is running waits for it
   * rather than being dropped. The automatic loop never reaches this while
   * busy (the policy idles on `busy`), so everyone who does is a caller that
   * needs the operation to happen: a Push button, a page that needs fresh
   * refs, the dev push after a managed-review launch. Dropping those whenever
   * a background fetch happened to be running made the click silently do
   * nothing — the launch commit never reached the co-reviewer, and a
   * reviewer's "Save to remote" left their decisions on this device.
   *
   * A fetch that finds a fetch already running shares it: a second fetch
   * would read the same remote a moment later.
   */
  async function runExclusive<T>(kind: RemoteOperation, fn: () => Promise<T>): Promise<T> {
    while (inFlight) {
      if (kind === 'fetch' && inFlight.kind === 'fetch') {
        return inFlight.done as Promise<T>;
      }
      await inFlight.done.catch(() => undefined);
    }
    busy.value = true;
    try {
      const done = fn();
      inFlight = { kind, done };
      return await done;
    } finally {
      inFlight = null;
      busy.value = false;
    }
  }

  /**
   * Fetch remote refs. Read-only: it never touches the working tree, so it is
   * safe at any time and is the one operation allowed while suspended.
   */
  async function fetchNow(): Promise<boolean> {
    const ok = await runExclusive('fetch', () => git.__remoteOps.fetch());
    if (ok) {
      lastFetchAt.value = Date.now();
      fetchFailure.value = null;
      // Re-roll so a client that drifted into lockstep with another drifts out.
      fetchJitter = Math.floor(Math.random() * FETCH_JITTER_MS);
    } else {
      fetchFailure.value = nextFailure(fetchFailure.value);
    }
    return ok === true;
  }

  function nextFailure(previous: OperationFailure | null): OperationFailure {
    return { at: Date.now(), count: (previous?.count ?? 0) + 1 };
  }

  function pushFailureKind(code: string | null | undefined): PushFailure['kind'] {
    if (code === 'REJECTED_FETCH_FIRST') return 'rejected';
    if (code === 'AUTH_FAILED') return 'auth';
    return 'other';
  }

  /**
   * Remember a failed push and, for the automatic path, say so once.
   *
   * `OFFLINE` is not recorded: the connection flag and the probe own that case,
   * and a push that failed for want of a network should go out the moment the
   * network is back, not after a backoff. A rejected push is not reported
   * either — the loop answers it by fetching, and the toast would only tell
   * the user what is already being done — and a failure of the same kind as the
   * last one is not reported again.
   */
  function recordPushFailure(
    previous: PushFailure | null,
    code: string | null | undefined,
    auto: boolean,
  ): PushFailure | null {
    if (code === 'OFFLINE') return previous;
    const kind = pushFailureKind(code);
    if (auto && kind !== 'rejected' && previous?.kind !== kind) {
      git.reportGitFailure('push', code ?? undefined);
    }
    return { kind, at: Date.now(), count: (previous?.count ?? 0) + 1 };
  }

  /**
   * Pull. Safe shapes are handled by the git store (fast-forward); a diverged
   * or dirty repo is escalated there into the semantic merge flow or the
   * pull-blocked dialog rather than being forced through here.
   *
   * `auto` is the background loop: it never opens those dialogs. A refused
   * pull is recorded (so the policy backs off) and left to the sync banner.
   */
  async function pullNow(opts: { auto?: boolean } = {}): Promise<boolean> {
    const auto = opts.auto === true;
    const ok = await runExclusive('pull', () => git.__remoteOps.pull({ quiet: auto }));
    if (ok) {
      lastSyncAt.value = Date.now();
      pullFailure.value = null;
      pushFailure.value = null;
    } else if (auto) {
      const code = git.lastPullError;
      // DIVERGED and DIRTY_WORKTREE are shown by the banner; OFFLINE by the
      // header. Anything else is news the user has not had yet.
      const shown = code === 'DIVERGED' || code === 'DIRTY_WORKTREE' || code === 'OFFLINE';
      if (code !== 'OFFLINE') {
        if (!shown && pullFailure.value === null) git.reportGitFailure('pull', code ?? undefined);
        pullFailure.value = nextFailure(pullFailure.value);
      }
    }
    return ok === true;
  }

  async function pushNow(opts: { auto?: boolean } = {}): Promise<boolean> {
    const auto = opts.auto === true;
    const ok = await runExclusive('push', () => git.__remoteOps.push({ quiet: auto }));
    if (ok) {
      lastSyncAt.value = Date.now();
      aheadSince.value = null;
      pushFailure.value = null;
    } else {
      pushFailure.value = recordPushFailure(pushFailure.value, git.lastPushError, auto);
    }
    return ok === true;
  }

  /**
   * Commit the uncommitted work on the user's behalf (ADR 0007).
   *
   * Quiet when it works: the Save count dropping is the confirmation, and a
   * toast per save would be one every few seconds. A failure is said once, then
   * backed off — including the case where the engine found nothing to commit
   * while the tree still reads dirty, which would otherwise be retried at the
   * tick rate for as long as the two disagree.
   */
  async function saveNow(): Promise<boolean> {
    const snapshot = git.snapshot;
    const message = autoSaveMessage([
      ...(snapshot?.stagedFiles ?? []),
      ...(snapshot?.modifiedFiles ?? []),
      ...(snapshot?.untrackedFiles ?? []),
    ]);
    const outcome = await runExclusive('save', () => pending.save(message, { quiet: true }));
    if (outcome === 'saved' || git.isClean) {
      saveFailure.value = null;
      return true;
    }
    if (outcome === 'failed' && saveFailure.value === null) {
      notifications.error(
        'Changes not saved',
        'Your changes could not be saved automatically. They are still on this computer; use the Save button to try again.',
      );
    }
    saveFailure.value = nextFailure(saveFailure.value);
    return false;
  }

  /**
   * Push a branch by name. The automatic loop only ever pushes the current
   * branch (and `main` after an unshared publish); this is for work committed
   * on a branch the user has since left (a reviewer branch), or that must be
   * published regardless of which branch is checked out by the time the push
   * runs (dev, after a launch).
   */
  async function pushBranchNow(branchName: string, opts: { auto?: boolean } = {}): Promise<boolean> {
    const auto = opts.auto === true;
    const ok = await runExclusive('pushBranch', () =>
      git.__remoteOps.pushBranch(branchName, { quiet: auto }),
    );
    if (ok) lastSyncAt.value = Date.now();
    if (branchName === 'main') {
      if (ok) {
        if (mainPushFailure.value !== null || auto) {
          notifications.success(
            'Approved version uploaded',
            'Your approved version has now reached the remote.',
          );
        }
        mainPushFailure.value = null;
      } else {
        mainPushFailure.value = recordPushFailure(
          mainPushFailure.value,
          git.lastPushBranchError,
          auto,
        );
      }
    }
    return ok;
  }

  /**
   * Combine a diverged branch with its upstream, but only where the engine
   * needs no decision from the user. A refusal is recorded, not reported: the
   * sync banner is already showing the divergence, and the cooldown keeps the
   * coordinator from re-analysing the record set every tick.
   */
  async function resolveNow(): Promise<boolean> {
    const ok = await runExclusive('resolve', () => git.__remoteOps.tryAutoResolveDivergence());
    if (ok) {
      lastSyncAt.value = Date.now();
      lastResolveAttemptAt.value = null;
      // The remote was ahead of the push that kept failing; the merge has it.
      pushFailure.value = null;
      pullFailure.value = null;
      // The merge commit is ours to publish; let the push debounce start now.
      aheadSince.value = Date.now();
    } else {
      lastResolveAttemptAt.value = Date.now();
    }
    return ok;
  }

  /** Fast-forward local `main` to `origin/main` without checking it out. */
  async function fastForwardMainNow(): Promise<boolean> {
    const ok = await runExclusive('fastForwardMain', () => git.__remoteOps.fastForwardMain());
    if (ok) lastSyncAt.value = Date.now();
    return ok === true;
  }

  /**
   * User-initiated "sync now": pull what is safe, then push what is safe.
   * Same executor as the automatic path, so the manual button can never
   * behave differently from the background loop.
   */
  async function syncNow(): Promise<void> {
    // An explicit "sync now" is the user asking, so every backoff and block
    // from earlier automatic failures is lifted: the button must try, not
    // report that the loop is waiting.
    clearFailures();
    // With auto-save on, "sync now" means everything: unsaved work can be
    // neither pushed nor pulled over, so leaving it out would make the button
    // do nothing in exactly the case it is most likely to be pressed in.
    if (autoSaveEnabled.value && !git.isClean && !git.hasMergeConflict && !git.isOnMain) {
      await saveNow();
    }
    await fetchNow();
    if (git.behind > 0 && git.ahead === 0 && git.isClean) {
      await pullNow();
    }
    // An explicit "sync now" is the user asking; a cooldown from an earlier
    // automatic refusal must not make the button do nothing.
    if (git.ahead > 0 && git.behind > 0 && git.isClean) {
      lastResolveAttemptAt.value = null;
      await resolveNow();
    }
    if (git.ahead > 0 && git.behind === 0) {
      await pushNow();
    }
    if (git.mainAhead > 0 && git.mainBehind === 0 && !git.isOnMain) {
      await pushBranchNow('main');
    }
  }

  function clearFailures(): void {
    pushFailure.value = null;
    mainPushFailure.value = null;
    pullFailure.value = null;
    fetchFailure.value = null;
    saveFailure.value = null;
  }

  /**
   * Auto-pull succeeded. A quiet, non-blocking confirmation: the user needs to
   * know their view changed under them, but must not be asked to acknowledge
   * something they never requested.
   */
  function announcePull(count: number): void {
    notifications.info(
      count === 1 ? 'Pulled 1 change' : `Pulled ${count} changes`,
      'Your collaborators’ latest work is now in this review.',
    );
  }

  async function executeAuto(action: AutoSyncAction): Promise<void> {
    switch (action.kind) {
      case 'idle':
        lastIdleReason.value = action.reason;
        return;
      case 'save':
        lastIdleReason.value = null;
        await saveNow();
        return;
      case 'fetch':
        lastIdleReason.value = null;
        await fetchNow();
        return;
      case 'pull': {
        lastIdleReason.value = null;
        const count = git.behind;
        const ok = await pullNow({ auto: true });
        if (ok) announcePull(count);
        return;
      }
      case 'push':
        lastIdleReason.value = null;
        await pushNow({ auto: true });
        return;
      case 'pushMain':
        lastIdleReason.value = null;
        await pushBranchNow('main', { auto: true });
        return;
      case 'resolve':
        lastIdleReason.value = null;
        await resolveNow();
        return;
      default: {
        // Exhaustiveness guard: a new action kind fails to compile here until
        // it is executed, so the policy can never grow a case the coordinator
        // silently ignores.
        const never: never = action;
        return never;
      }
    }
  }

  /** Track when the branch first became ahead, so the push debounce has a start. */
  function trackAhead(): void {
    if (git.ahead > 0) {
      if (aheadSince.value === null) aheadSince.value = Date.now();
    } else {
      aheadSince.value = null;
    }
  }

  function clearPushTimer(): void {
    if (pushTimer !== null) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
  }

  /**
   * Turn "the branch went ahead" into a scheduled decision instead of waiting
   * for the next tick.
   *
   * Every mutating git operation in the main process rebuilds the snapshot and
   * pushes it to the store before it returns, so `git.ahead` moves the instant
   * a commit lands. Sampling that on a 5s timer meant a commit could sit for
   * the tick *plus* the debounce before anything happened — long enough that
   * the user reads the push counter as broken rather than pending. Arming a
   * timer for exactly the remaining debounce makes the wait the debounce, and
   * only the debounce; the tick stays as the backstop for everything the
   * watcher cannot see (a collaborator's push, coming back online).
   */
  function watchAhead(): void {
    trackAhead();
    clearPushTimer();
    if (aheadSince.value === null) return;

    const elapsed = Date.now() - aheadSince.value;
    const remaining = Math.max(0, PUSH_DEBOUNCE_MS - elapsed);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void tick();
    }, remaining);
  }

  function clearSaveTimer(): void {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  /**
   * Ask the policy again the moment the save debounce runs out, for the same
   * reason `watchAhead` exists: sampled on the tick, a save would wait the
   * debounce *plus* up to a tick, and the Save count would sit there looking
   * stuck. Everything that can hold a save back is in the policy; this only
   * decides when to ask it.
   */
  function watchUnsaved(): void {
    clearSaveTimer();
    if (!isRunning.value || !autoSaveEnabled.value || git.isClean) return;
    const elapsed = lastChangeAt.value === null ? SAVE_DEBOUNCE_MS : Date.now() - lastChangeAt.value;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void tick();
    }, Math.max(0, SAVE_DEBOUNCE_MS - elapsed));
  }

  async function tick(): Promise<void> {
    if (!projects.currentProjectId || !backend.isRunning) return;
    trackAhead();
    await executeAuto(decideAutoSync(policyInput(Date.now())));
  }

  /**
   * The snapshot is the only source of `ahead`, so watching it covers every
   * way a commit can appear — a screening decision, a merge, a managed review
   * — without each of those having to remember to poke the coordinator.
   */
  watch(
    () => (isRunning.value ? git.ahead : 0),
    () => {
      if (!isRunning.value) return;
      watchAhead();
    },
  );

  // The uncommitted work changed: a writer RPC finished, or the set of changed
  // files moved (an edit made outside the app shows up this way, on the next
  // snapshot). Either restarts the quiet period.
  watch(
    () => {
      const snap = git.snapshot;
      return [
        backend.runningOperation === null,
        snap?.uncommittedChanges ?? 0,
        (snap?.untrackedFiles ?? []).join('\n'),
        (snap?.modifiedFiles ?? []).join('\n'),
        (snap?.stagedFiles ?? []).join('\n'),
      ].join('|');
    },
    () => {
      lastChangeAt.value = Date.now();
    },
  );
  // Whatever was holding a save back may just have lifted (a walkthrough
  // closed, an operation finished, the switch was turned on): ask again.
  watch(
    () =>
      [
        isRunning.value,
        autoSaveEnabled.value,
        git.isClean,
        lastChangeAt.value,
        suspensions.value.length,
        backend.runningOperation === null,
        git.hasMergeConflict,
      ] as const,
    () => watchUnsaved(),
  );
  // A failed save belongs to the tree it failed on and the branch it was on.
  watch(
    () => [git.isClean, git.currentBranch] as const,
    () => {
      saveFailure.value = null;
    },
  );

  // A failure belongs to the situation it happened in. When that changes, the
  // backoff must not outlive it: a pull refused over a dirty tree should go the
  // moment the tree is saved, and a push rejected on one branch says nothing
  // about the next.
  watch(
    () => [git.isClean, git.behind] as const,
    () => {
      pullFailure.value = null;
    },
  );
  watch(
    () => git.currentBranch,
    () => {
      pushFailure.value = null;
    },
  );
  watch(
    () => git.mainAhead > 0,
    (unpushed) => {
      if (!unpushed) mainPushFailure.value = null;
    },
  );

  // A rejected credential stays rejected until the user signs in again, so the
  // automatic loop stops pushing for good until then — and resumes on its own
  // the moment a new session arrives.
  const auth = useAuthStore();
  watch(
    () => auth.session,
    () => {
      if (pushFailure.value?.kind === 'auth') pushFailure.value = null;
      if (mainPushFailure.value?.kind === 'auth') mainPushFailure.value = null;
    },
  );

  let offReconnect: (() => void) | null = null;

  /**
   * Start the background loop for the current project. Called once, from
   * `AppLayout`; `architecture.test.ts` enforces that it stays the only caller
   * so the loop cannot be started twice or forgotten on a new surface.
   */
  function start(): void {
    if (isRunning.value) return;
    // Re-read preferences at start rather than only at store construction:
    // the store may have been created long before a project was opened (and
    // in tests, before the harness set them).
    loadPreferences();
    isRunning.value = true;
    // Connectivity is back (the browser said so, or a fetch got through): the
    // delays built up while it was down are moot, so retry now rather than
    // after whatever is left of them. A rejected credential stays rejected.
    offReconnect = connection.onReconnect(() => {
      fetchFailure.value = null;
      pullFailure.value = null;
      if (pushFailure.value?.kind !== 'auth') pushFailure.value = null;
      if (mainPushFailure.value?.kind !== 'auth') mainPushFailure.value = null;
      if (isRunning.value) void tick();
    });
    tickTimer = setInterval(() => void tick(), TICK_MS);
    watchAhead();
    watchUnsaved();
    void tick();
  }

  function stop(): void {
    isRunning.value = false;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    clearPushTimer();
    clearSaveTimer();
    offReconnect?.();
    offReconnect = null;
    clearFailures();
    suspensions.value = [];
    lastFetchAt.value = null;
    aheadSince.value = null;
    lastChangeAt.value = null;
    lastResolveAttemptAt.value = null;
    lastIdleReason.value = null;
  }

  /** Window focus: the natural moment to pick up a collaborator's work. */
  function onWindowFocus(): void {
    lastFetchAt.value = null;
    void tick();
  }

  function loadPreferences(): void {
    autoPullEnabled.value = readPreference(AUTO_PULL_KEY);
    autoPushEnabled.value = readPreference(AUTO_PUSH_KEY);
    autoSaveEnabled.value = readPreference(AUTO_SAVE_KEY);
  }

  function setAutoPull(enabled: boolean): void {
    autoPullEnabled.value = enabled;
    writePreference(AUTO_PULL_KEY, enabled);
  }

  function setAutoPush(enabled: boolean): void {
    autoPushEnabled.value = enabled;
    writePreference(AUTO_PUSH_KEY, enabled);
  }

  function setAutoSave(enabled: boolean): void {
    autoSaveEnabled.value = enabled;
    writePreference(AUTO_SAVE_KEY, enabled);
  }

  return {
    // state
    autoPullEnabled,
    autoPushEnabled,
    autoSaveEnabled,
    suspensions,
    lastFetchAt,
    lastSyncAt,
    lastResolveAttemptAt,
    lastIdleReason,
    pushFailure,
    mainPushFailure,
    pullFailure,
    fetchFailure,
    saveFailure,
    busy,
    isRunning,
    // getters
    escalation,
    problem,
    isSuspended,
    // suspension
    suspend,
    // operations (the only sanctioned remote entry points in the renderer)
    fetchNow,
    pullNow,
    pushNow,
    pushBranchNow,
    resolveNow,
    saveNow,
    fastForwardMainNow,
    syncNow,
    // lifecycle
    start,
    stop,
    tick,
    onWindowFocus,
    loadPreferences,
    setAutoPull,
    setAutoPush,
    setAutoSave,
  };
});
