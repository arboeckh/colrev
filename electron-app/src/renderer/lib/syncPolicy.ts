/**
 * The sync policy: given the current state of the repo and the app, what — if
 * anything — should the sync coordinator do right now, on its own?
 *
 * This module is pure and side-effect free, and it is the ONLY place the rules
 * live. `stores/sync.ts` executes what this decides; it never decides anything
 * itself. Adding a rule means adding it here and to `syncPolicy.test.ts` — a
 * new caller cannot acquire its own notion of "is it safe to pull".
 *
 * The governing idea is that conflicts are a function of how long two clones
 * are allowed to diverge. The policy therefore syncs eagerly whenever the
 * operation cannot lose anything, and refuses entirely otherwise — it never
 * takes a risk on the user's behalf and never resolves a conflict silently.
 * Uncommitted work is part of that window (it can be neither pushed nor
 * pulled over), so the policy also saves it: see ADR 0007.
 */

/** What the coordinator should do on this tick. */
export type AutoSyncAction =
  | { kind: 'idle'; reason: IdleReason }
  /** Commit the uncommitted work (ADR 0007). Local: needs no remote. */
  | { kind: 'save' }
  | { kind: 'fetch' }
  | { kind: 'pull' }
  | { kind: 'push' }
  /** Push local `main` (not checked out) after a publish that never reached the remote. */
  | { kind: 'pushMain' }
  | { kind: 'resolve' };

/**
 * Why the coordinator is doing nothing. Surfaced in the sync status UI and in
 * tests — an unexplained "nothing happened" is the failure mode that makes
 * background sync impossible to trust or debug.
 */
export type IdleReason =
  | 'no-remote'
  | 'offline'
  | 'merge-conflict'
  | 'busy'
  | 'operation-running'
  | 'suspended'
  | 'diverged-dirty'
  | 'resolve-cooldown'
  | 'dirty'
  | 'auto-pull-disabled'
  | 'auto-push-disabled'
  | 'push-debounce'
  /** The remote rejected our credentials; automatic pushes wait for a sign-in. */
  | 'push-auth-failed'
  /** A push failed; the next attempt waits out a growing delay. */
  | 'push-backoff'
  /** A pull failed (or was refused); the next attempt waits out a growing delay. */
  | 'pull-backoff'
  /** Unsaved work is waiting for writes to go quiet before it is committed. */
  | 'save-debounce'
  /** An automatic save failed; the next attempt waits out a growing delay. */
  | 'save-backoff'
  /** Unsaved work on `main`, which the app never commits to on its own. */
  | 'read-only'
  | 'up-to-date';

/** A remote operation that failed, and how many times in a row. */
export interface OperationFailure {
  /** ms since epoch of the most recent failure. */
  at: number;
  /** Consecutive failures; drives the backoff. */
  count: number;
}

export interface PushFailure extends OperationFailure {
  /**
   * `rejected`: the remote moved on (`REJECTED_FETCH_FIRST`) — the fix is to
   * fetch, not to push again. `auth`: credentials rejected — nothing automatic
   * can fix it. `other`: anything else (protected branch, server error).
   */
  kind: 'rejected' | 'auth' | 'other';
}

/**
 * How long to wait after `count` consecutive failures: `base`, then doubling,
 * capped at `max`. A failure that repeats on every 5s tick is a loop, not a
 * retry.
 */
export function retryDelayMs(count: number, base: number, max: number): number {
  return Math.min(max, base * 2 ** Math.max(0, count - 1));
}

function inBackoff(
  failure: OperationFailure | null,
  now: number,
  base: number,
  max: number,
): boolean {
  return failure !== null && now - failure.at < retryDelayMs(failure.count, base, max);
}

export interface SyncPolicyInput {
  hasRemote: boolean;
  isOnline: boolean;
  /** Commits on the local branch that the remote does not have. */
  ahead: number;
  /** Commits on the upstream that the local branch does not have. */
  behind: number;
  /** No uncommitted or untracked files. */
  isClean: boolean;
  hasMergeConflict: boolean;
  /** A git operation started by the coordinator is still running. */
  busy: boolean;
  /** A writer RPC is in flight (`backend.runningOperation`). */
  operationRunning: boolean;
  /** Reasons registered via `sync.suspend()`. Non-empty means hold off. */
  suspensions: readonly string[];
  autoPullEnabled: boolean;
  autoPushEnabled: boolean;
  /** Commit uncommitted work without being asked (ADR 0007). */
  autoSaveEnabled: boolean;
  /** `main` is checked out. It is read-only in the app, so nothing is saved there. */
  isOnMain: boolean;
  /**
   * ms since epoch of the last change to the uncommitted work (a writer RPC
   * finishing, or the set of changed files moving); null when it predates this
   * session, which counts as quiet.
   */
  lastChangeAt: number | null;
  /** Quiet period after the last change before an auto-save fires, so a burst
   * of writes becomes one commit instead of one commit per write. */
  saveDebounceMs: number;
  /** The last failed automatic save; null when there is none. */
  saveFailure: OperationFailure | null;
  /** ms since epoch of the last successful fetch; null if never fetched. */
  lastFetchAt: number | null;
  /** ms since epoch when the branch first became `ahead`; null if not ahead. */
  aheadSince: number | null;
  /**
   * ms since epoch of the last auto-resolve attempt that left the branches
   * still diverged; null if none. Divergence that the engine will not merge
   * on its own does not become mergeable by asking again a tick later, and
   * `analyze_merge` re-parses the whole record set — so a failed attempt
   * buys quiet, not a retry loop.
   */
  lastResolveAttemptAt: number | null;
  now: number;
  fetchIntervalMs: number;
  /** Quiet period after the last commit before an auto-push fires, so a
   * streak of decisions becomes one push instead of one push per decision. */
  pushDebounceMs: number;
  /** How long a failed auto-resolve suppresses the next attempt. */
  resolveRetryMs: number;
  /** The last failed push of the checked-out branch; null when there is none. */
  pushFailure: PushFailure | null;
  /** The last failed pull; null when there is none. */
  pullFailure: OperationFailure | null;
  /** The last failed fetch; null when there is none. Also paces offline probes. */
  fetchFailure: OperationFailure | null;
  /** The last failed push of local `main`; null when there is none. */
  mainPushFailure: PushFailure | null;
  /**
   * Local `main` is ahead of `origin/main`, not behind it, and not checked out:
   * a publish whose push never reached the remote.
   */
  mainUnpushed: boolean;
  /** First retry delay after a failure; doubles with each consecutive one. */
  retryBaseMs: number;
  /** Ceiling for the retry delay. */
  retryMaxMs: number;
}

/**
 * True when pulling cannot lose anything: the remote is strictly ahead, so the
 * pull is a fast-forward — moving a ref and updating files, with no merge, no
 * conflict and nothing of the user's to overwrite.
 *
 * Every other shape (diverged, dirty tree) is a decision only the user can
 * make, and is escalated to the UI rather than resolved here.
 */
export function isFastForwardPull(input: {
  behind: number;
  ahead: number;
  isClean: boolean;
}): boolean {
  return input.behind > 0 && input.ahead === 0 && input.isClean;
}

/**
 * True when pushing cannot lose anything: we have commits the remote lacks and
 * the remote has nothing we lack, so the push is a fast-forward for them. The
 * worst case is publishing work slightly early, which is recoverable; a
 * non-fast-forward push is refused by the remote anyway.
 *
 * A dirty tree does not block a push — a push moves committed history only,
 * and uncommitted work stays local either way.
 */
export function isFastForwardPush(input: { ahead: number; behind: number }): boolean {
  return input.ahead > 0 && input.behind === 0;
}

function isDiverged(input: { ahead: number; behind: number }): boolean {
  return input.ahead > 0 && input.behind > 0;
}

/**
 * Why an automatic resolve of a diverged branch is off the table right now, or
 * `null` when it may go ahead.
 *
 * Resolving is not a push: it rewrites the working tree with a collaborator's
 * work and writes a merge commit, so it rides the auto-*pull* switch and obeys
 * the same "never lose anything" rule. The engine still decides whether the
 * histories combine — this only decides whether it is safe to ask.
 *
 * The cleanliness requirement is load-bearing rather than cautious:
 * `apply_merge` runs `git add -A` before it commits, so a dirty tree would
 * sweep uncommitted work the user never chose to save into a merge commit
 * they never asked for.
 */
function divergenceBlocker(input: SyncPolicyInput): IdleReason | null {
  if (!input.autoPullEnabled) return 'auto-pull-disabled';
  if (!input.isClean) return 'diverged-dirty';
  if (
    input.lastResolveAttemptAt !== null &&
    input.now - input.lastResolveAttemptAt < input.resolveRetryMs
  ) {
    return 'resolve-cooldown';
  }
  return null;
}

/**
 * Why an automatic save of a dirty tree is held back right now, or `null`
 * when it may go ahead.
 *
 * A save is a local commit: it needs no remote and no network, and it changes
 * no file in the working tree. What it must not do is commit a state nobody
 * would call finished:
 *  - a merge in progress, which the commit would conclude with whatever is in
 *    the tree, conflict markers included;
 *  - a writer RPC's half-written output;
 *  - work under a walkthrough, where the commit (it re-derives the project
 *    status, seconds on a large record set) would queue in front of the
 *    reviewer's next decisions on the serial backend. It is saved the moment
 *    the walkthrough is left.
 */
export function autoSaveHold(input: SyncPolicyInput): IdleReason | null {
  if (input.hasMergeConflict) return 'merge-conflict';
  if (input.busy) return 'busy';
  if (input.operationRunning) return 'operation-running';
  if (input.suspensions.length > 0) return 'suspended';
  if (input.isOnMain) return 'read-only';
  if (input.lastChangeAt !== null && input.now - input.lastChangeAt < input.saveDebounceMs) {
    return 'save-debounce';
  }
  if (inBackoff(input.saveFailure, input.now, input.retryBaseMs, input.retryMaxMs)) {
    return 'save-backoff';
  }
  return null;
}

/**
 * Decide this tick's action.
 *
 * Precedence, highest first:
 *  0. Save, when there is uncommitted work and nothing holds it back. It comes
 *     first because it is local (it runs with no remote, and offline) and
 *     because a dirty tree blocks both pull and resolve: saving is what lets
 *     the rest of this list run at all.
 *  1. Hard blocks — nothing may run (no remote, mid-merge, busy). Offline is
 *     not one: it probes with a fetch on a backoff, because a fetch that
 *     succeeds is the only thing that can clear it.
 *  2. Pull, when it is a strict fast-forward. Reading the collaborator's work
 *     before publishing ours is what keeps the divergence window short.
 *  3. Resolve, when the branches have diverged and combining them is
 *     unambiguous. Divergence blocks both pull and push, so leaving it alone
 *     stalls sync entirely — the one case where doing nothing is the
 *     expensive option.
 *  4. Push, when it is a strict fast-forward and the debounce has elapsed. A
 *     failed push backs off; a rejected one fetches first; an unauthorised one
 *     waits for a sign-in.
 *  5. Fetch, when the remote counts are stale. Read-only, so it is safe even
 *     while suspended — but it is the lowest priority.
 */
export function decideAutoSync(input: SyncPolicyInput): AutoSyncAction {
  const saveHold = input.autoSaveEnabled && !input.isClean ? autoSaveHold(input) : undefined;
  if (saveHold === null) return { kind: 'save' };

  if (!input.hasRemote) return { kind: 'idle', reason: 'no-remote' };

  const backedOff = (f: OperationFailure | null) =>
    inBackoff(f, input.now, input.retryBaseMs, input.retryMaxMs);

  // A failed fetch waits out its backoff too: without it the stale-counts rule
  // would re-fetch on every tick for as long as the remote is unreachable.
  const fetchIsStale =
    (input.lastFetchAt === null || input.now - input.lastFetchAt >= input.fetchIntervalMs) &&
    !backedOff(input.fetchFailure);

  // "Offline" is a guess made from one failed operation or a browser event,
  // not a fact, and the browser stays silent when only the remote went away.
  // So it never stops the loop from asking: a fetch is read-only and cheap, and
  // its success is what clears the flag. The probe is paced by the same
  // backoff as every other failed fetch.
  if (!input.isOnline) {
    if (!input.busy && !backedOff(input.fetchFailure)) return { kind: 'fetch' };
    return { kind: 'idle', reason: 'offline' };
  }
  if (input.hasMergeConflict) return { kind: 'idle', reason: 'merge-conflict' };
  if (input.busy) return { kind: 'idle', reason: 'busy' };

  // A writer RPC is mutating the repo, or something on screen asked us to hold
  // off (a walkthrough in progress, a sync dialog open). Neither blocks a
  // fetch: it only updates remote-tracking refs, never the working tree, so
  // the counts stay honest while we wait.
  if (input.operationRunning) {
    return fetchIsStale ? { kind: 'fetch' } : { kind: 'idle', reason: 'operation-running' };
  }
  if (input.suspensions.length > 0) {
    return fetchIsStale ? { kind: 'fetch' } : { kind: 'idle', reason: 'suspended' };
  }

  // A published `main` the remote never received. It touches no working tree
  // and is independent of the checked-out branch, so it is decided first.
  if (
    input.mainUnpushed &&
    input.autoPushEnabled &&
    input.mainPushFailure?.kind !== 'auth' &&
    !backedOff(input.mainPushFailure)
  ) {
    return { kind: 'pushMain' };
  }

  if (isFastForwardPull(input)) {
    if (!input.autoPullEnabled) return { kind: 'idle', reason: 'auto-pull-disabled' };
    // A pull the engine refused (dirty overlap, diverged on the remote side)
    // does not succeed a tick later; the sync banner already says why.
    if (backedOff(input.pullFailure)) {
      return fetchIsStale ? { kind: 'fetch' } : { kind: 'idle', reason: 'pull-backoff' };
    }
    return { kind: 'pull' };
  }

  if (isDiverged(input)) {
    const blocked = divergenceBlocker(input);
    if (blocked === null) return { kind: 'resolve' };
    // Still worth refreshing the counts: the collaborator may push again, or
    // land the very commit that turns this into a fast-forward.
    if (fetchIsStale) return { kind: 'fetch' };
    return { kind: 'idle', reason: blocked };
  }

  if (isFastForwardPush(input)) {
    if (!input.autoPushEnabled) return { kind: 'idle', reason: 'auto-push-disabled' };
    const since = input.aheadSince;
    if (since !== null && input.now - since < input.pushDebounceMs) {
      return { kind: 'idle', reason: 'push-debounce' };
    }
    const failure = input.pushFailure;
    if (failure !== null) {
      // Pushing again cannot fix any of these, so the loop must not return
      // before it has had its chance to fetch — a fetch is what turns a
      // rejected push into a pull or a resolve.
      if (failure.kind === 'auth') {
        return fetchIsStale ? { kind: 'fetch' } : { kind: 'idle', reason: 'push-auth-failed' };
      }
      const fetchedSince = input.lastFetchAt !== null && input.lastFetchAt >= failure.at;
      if (failure.kind === 'rejected' && !fetchedSince) {
        // The remote moved on. Learn what it has; a failed fetch is paced by
        // its own backoff rather than retried every tick.
        return backedOff(input.fetchFailure)
          ? { kind: 'idle', reason: 'push-backoff' }
          : { kind: 'fetch' };
      }
      if (backedOff(failure)) {
        return fetchIsStale ? { kind: 'fetch' } : { kind: 'idle', reason: 'push-backoff' };
      }
    }
    return { kind: 'push' };
  }

  if (fetchIsStale) return { kind: 'fetch' };

  // Nothing automatic applies. Say why, so the UI can escalate the case that
  // needs a human instead of silently sitting still.
  if (saveHold === 'save-debounce' || saveHold === 'save-backoff' || saveHold === 'read-only') {
    return { kind: 'idle', reason: saveHold };
  }
  if (input.behind > 0 && !input.isClean) return { kind: 'idle', reason: 'dirty' };
  return { kind: 'idle', reason: 'up-to-date' };
}

// --- Escalation: what the user is asked to do, and when ---

/**
 * The one thing auto-sync could not do for the user. `null` means there is
 * nothing to say — the overwhelmingly common case, and the one where the UI
 * must stay completely silent.
 */
export type SyncEscalation =
  | 'diverged'
  | 'dirty-blocks-pull'
  | 'behind-auto-disabled'
  | 'merge-conflict'
  /**
   * Local `main` and `origin/main` have each moved on (this computer published,
   * then a collaborator did). Fast-forwarding cannot fix it; combining can.
   */
  | 'main-diverged';

export interface EscalationInput {
  hasRemote: boolean;
  ahead: number;
  behind: number;
  isClean: boolean;
  hasMergeConflict: boolean;
  autoPullEnabled: boolean;
  /**
   * Auto-save is on and working, so a dirty tree clears itself and is not the
   * user's to deal with. Optional: absent means the user saves by hand.
   */
  autoSaveActive?: boolean;
  /** Local `main` against `origin/main`. Optional: absent means no signal. */
  mainAhead?: number;
  mainBehind?: number;
  isOnMain?: boolean;
}

export function computeSyncEscalation(input: EscalationInput): SyncEscalation | null {
  if (!input.hasRemote) return null;
  if (input.hasMergeConflict) return 'merge-conflict';
  if (isDiverged(input)) return 'diverged';
  // With auto-save working, unsaved work is saved (then pulled or merged)
  // without the user: a banner asking them to save it would only flicker.
  if (input.behind > 0 && !input.isClean && !input.autoSaveActive) return 'dirty-blocks-pull';
  if (input.behind > 0 && !input.autoPullEnabled) return 'behind-auto-disabled';
  // `main` checked out is the branch case above; this is main from afar.
  if ((input.mainAhead ?? 0) > 0 && (input.mainBehind ?? 0) > 0 && !input.isOnMain) {
    return 'main-diverged';
  }
  return null;
}

/**
 * How hard an escalation is allowed to interrupt.
 *
 * `banner` is persistent and non-blocking — it stays until the situation is
 * resolved, but never steals focus. `gate` additionally blocks at operation
 * boundaries (starting a walkthrough, publishing, releasing), which is the
 * only moment an interruption is worth its cost. Nothing is ever allowed to
 * open a modal mid-operation: a user trained to dismiss sync prompts is worse
 * off than one who never saw them.
 */
export function escalationSeverity(escalation: SyncEscalation): 'banner' | 'gate' {
  switch (escalation) {
    case 'merge-conflict':
    case 'diverged':
      return 'gate';
    case 'dirty-blocks-pull':
    case 'behind-auto-disabled':
    case 'main-diverged':
      return 'banner';
  }
}
