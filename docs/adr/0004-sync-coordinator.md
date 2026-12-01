# ADR 0004: One coordinator owns remote sync; policy is pure and enforced

## Status

Accepted (2026-09)

## Context

Collaborative reviews diverge, and the app's job is to make divergence rare
rather than to be good at resolving it. Before this decision, the app only
learned about a collaborator's work on window focus, and every pull and push
was a button the user had to know to press. Two people working a screening
queue for a morning could accumulate a day of divergence and then meet a
merge — which is a *research-integrity* event in a systematic review, not just
a data-loss event, because discarding a co-reviewer's decisions silently
fabricates a single-reviewer result in a review that claims two.

Three concrete failure modes made the old shape untenable:

1. **Divergence windows were unbounded.** `git fetch` ran only on window focus
   (`AppLayout.handleWindowFocus`), so `behind` could be hours stale and the
   Pull button's badge with it.
2. **Sync was scattered.** Ten-odd call sites called `git.pull()` /
   `git.push()` / `git.fetch()` directly — pages, dialogs, stores, a readiness
   panel. Nothing could be added centrally (a debounce, an offline rule, a
   "don't pull mid-walkthrough" guard) without finding and editing all of
   them, and the next call site would miss it again.
3. **Pages could silently render pre-pull state.** `ReviewDefinitionPage`
   copied the protocol URL and objectives into local refs on mount and never
   again, so a pull left the form showing pre-pull text *and* reporting it as
   unsaved changes. Any page that loads project data into local refs and skips
   the invalidation seam has the same bug; nothing detected it.

## Decision

### Sync is automatic, asymmetrically

Pull and push have opposite risk profiles and are treated differently.

- **Auto-pull only when the pull is a strict fast-forward** — remote is ahead,
  local is not ahead, working tree is clean. That case is mechanically
  incapable of losing anything: it moves a ref and updates files. Everything
  else (diverged, dirty) is a decision only the user can make.
- **Auto-push whenever the push is a fast-forward**, ~2s after the branch
  first goes ahead. The window is anchored to the *first* unpushed commit
  rather than the latest, so a decision streak still collapses into one push
  while the wait stays bounded. It is scheduled by a watcher on the git
  snapshot, not sampled on the tick: sampling made the real wait the tick
  *plus* the debounce, which is long enough that a user reads the push counter
  as broken rather than pending. A push destroys nothing; the worst case is
  publishing work slightly early, and a non-fast-forward push is refused by
  the remote anyway.
- **Auto-resolve a diverged branch, but only where nothing is at stake** —
  the tree is clean and `analyze_merge` reports no conflicts and no blockers.
  Divergence blocks pull *and* push, so leaving it alone stalls sync
  completely; it is the one case where doing nothing is the expensive option.
  Two limits keep it honest: a conflict or blocker never opens a dialog (it
  falls back to the banner, because a modal mid-screening is the failure this
  ADR exists to avoid), and a dirty tree is refused outright because
  `apply_merge` runs `git add -A` before committing and would sweep
  uncommitted work into a merge commit the user never asked for. A refusal
  starts a 60s cooldown — `analyze_merge` re-parses the whole record set, and
  divergence the engine declined does not become mergeable a tick later.
- **Background fetch every ~90s (jittered), plus on focus.** Fetch is
  read-only and never touches the working tree, so it runs even while sync is
  otherwise held off — the counts stay honest, and the moment a hold lifts the
  coordinator already knows what to do.

### Auto-sync never commits, and the UI says which half it owns

> Superseded by ADR 0007: the coordinator now saves uncommitted work itself.
> What follows is the behaviour with "Save my changes automatically" turned
> off, and the reason the badge is split still stands.

The write handlers stage but never commit (`framework/__init__.py`); a commit
happens only when a human asks for one. That makes uncommitted work the
*normal* state of the repo, not an edge case — and it means the coordinator's
reach stops at the commit boundary.

The push button consequently covers two quantities with different fates:
uncommitted work, which only a click clears, and unpushed commits, which
auto-push clears within seconds. They were once added into a single badge, and
the result was a counter that sat at the same number through a successful
push — the half that moved was never the half the user was looking at, so
working machinery read as broken. `computeGitSyncState` now reports them
separately (`Save 2 · Push 1`) and says in the tooltip which half is
automatic. Any future count that auto-sync cannot drain belongs in the same
split, for the same reason.

### A requested operation waits its turn; it is never dropped

The coordinator runs one remote operation at a time. The automatic loop idles
while one is running, so everything else that asks for an operation is a
caller that needs it — a Push button, a page that needs fresh refs, the dev
push after a managed-review launch. Those callers queue behind the operation in
flight; a fetch that finds a fetch already running shares it. Returning early
instead made a click silently do nothing whenever a background fetch happened
to be running: a launch commit that never reached the co-reviewer, a reviewer's
"Save to remote" that saved nothing remotely.

### Leaving a reviewer branch shares it

The loop only pushes the checked-out branch, and holds off while a review
walkthrough is open. A reviewer branch exists to carry one person's decisions
to reconciliation, which reads it from the remote — so once its reviewer is
back on dev, nothing would ever push it. Their own progress (read from the
local branch) said done while their co-reviewer saw them at 0, and neither
could reconcile. So every way off a reviewer branch pushes it first
(`publishReviewerBranch`: the working-branch switch, the save-then-switch
dialog, moving between reviews). A push that fails does not trap the user on
the branch; `unpublished_count` in the task's reviewer progress keeps the gap
visible, and the review workflow page pushes the user's own unshared reviewer
branches when they next arrive (`shareUnpublishedReviews`). Only branches of
in-flight tasks are pushed: a reviewer branch without a remote copy was
retired after reconciliation, and pushing it would resurrect it.

### A failure backs off; it is never retried at the tick rate

The loop ticks every 5s, so any failure that does not clear itself would repeat
every 5s — and a push failure used to toast every time. The policy therefore
takes the coordinator's memory of failures as input (`pushFailure`,
`pullFailure`, `fetchFailure`, `mainPushFailure`) and waits 15s, doubling to a
5 min ceiling, before the same operation runs again. What a failure means
decides what happens next:

- **Rejected push** (`REJECTED_FETCH_FIRST`): the remote moved on, so the loop
  fetches; the policy then pulls or resolves. No toast — the loop is already
  doing what the toast would suggest.
- **Rejected credential** (`AUTH_FAILED`): automatic pushes stop until a new
  session arrives; the sync indicator says "Sign in to sync".
- **Anything else** (protected branch, server error): reported once, then
  backed off.
- **Refused pull** (dirty overlap, diverged): recorded and backed off, never a
  dialog or toast — the banner already shows the situation. The backoff is
  dropped when the situation changes (the tree is saved, `behind` moves).
- **Offline** is a guess, not a fact: the browser's `online` event does not fire
  when only the remote went away. The loop keeps probing with a fetch, paced by
  the same backoff, and a success clears the flag. Saving stays possible
  offline (it is a local commit); only the push half waits.

A publish whose push failed leaves local `main` ahead of `origin/main` while
`dev` is checked out. The loop pushes it (`pushMain`) when it can; if the
collaborator published meanwhile, `main` has diverged and the banner offers
"Review & combine main" (`resolveDivergedMain`).

### Interruption happens at operation boundaries, never mid-operation

A modal that appears unprompted while someone is screening record 23 trains
them to dismiss sync prompts, which is strictly worse than never showing one.
So:

- Unresolved situations render a persistent, non-blocking banner
  (`SyncStatusBanner`) that stays until resolved and is not dismissible —
  dismissing a real divergence is never the right outcome.
- Only `escalationSeverity(...) === 'gate'` situations (divergence, an
  in-progress merge conflict) additionally block at boundaries — launching a
  managed review, publishing dev into main, cutting a release — via
  `useSyncGate`.

### Policy is a pure function; the coordinator only executes

`lib/syncPolicy.ts` holds every rule as `decideAutoSync(input): AutoSyncAction`
plus `computeSyncEscalation`. It has no side effects and no store access, so
the rules are exhaustively testable and there is exactly one answer to "is it
safe to pull right now". `stores/sync.ts` evaluates it on a timer and performs
what it returns, with an exhaustiveness guard (`const never: never = action`)
so a new action kind cannot be added to the policy and silently ignored by the
executor.

### Suspension is automatic, not opt-in

Two hold-off signals require no cooperation from new code:

- `backend.runningOperation` — set at the single RPC funnel in `callRaw`, so
  any writer RPC automatically holds off working-tree changes.
- `useWalkthroughNavigation` calls `useSyncSuspense('walkthrough')` itself, so
  every walkthrough surface is protected the moment it adopts the standard
  composable. There is no separate step to remember.

`useSyncSuspense` ties the release to the component lifecycle, so a suspension
cannot leak and wedge auto-sync off permanently.

## Enforcement

The point of this ADR is that none of the above can quietly stop being true.
Three mechanisms, in increasing order of strength:

1. **The type checker.** The git store's remote primitives are not members of
   its public surface; they live in `git.__remoteOps`. `git.pull(...)` from a
   new call site is a compile error, not a code-review miss.
2. **`renderer/architecture.test.ts`**, run with the normal test suite:
   - only `stores/git.ts` and `stores/sync.ts` may reference `__remoteOps`;
   - only `stores/git.ts` may reach `window.git.{pull,push,fetch,fastForwardMain}`
     (project creation in `LandingPage` is an explicit, documented exemption —
     it pushes a repo that is not the current project, before a coordinator
     exists);
   - `sync.start()` is called from exactly one file, which must also call
     `sync.stop()`;
   - **every view that reads project data subscribes to the invalidation
     seam** — the rule that would have caught the review-definition bug.
     Exemptions are explicit, carry a reason, and are themselves checked for
     staleness.
3. **Failure messages that say what to do.** Each assertion names the fix
   ("use `useSyncStore().pullNow()`", "add `useProjectDataChanged`") so the
   invariant is repaired rather than exempted.

Adding a rule here is the standard response to "you must also remember to X"
appearing in a review.

## Consequences

- New sync behaviour goes in `syncPolicy.ts` and is covered by table-driven
  tests; new *callers* cannot introduce sync behaviour at all.
- Turning auto-sync off is available to the user (the sync status indicator's
  menu, persisted in `localStorage`) — background machinery the user cannot
  disable is machinery they cannot recover from.
- `reset_to_remote` now stamps a `backup/pre-reset-*` branch before destroying
  anything, committing uncommitted work onto it, so the one irreversible
  operation in the app became reversible by something other than the reflog.
- Auto-pull replaces the working tree more often than before, which raises the
  cost of a page that ignores the invalidation seam — hence enforcement rule
  (2) rather than a convention.

## Alternatives considered

- **A modal on every pending change.** Rejected: unprompted modals mid-review
  get dismissed reflexively, so the one that matters gets dismissed too.
- **Auto-committing pending work so the push badge drains to zero.**
  Rejected here, adopted later (ADR 0007): it is the one change that would make the counter behave the way a
  first-time user expects, and it buys that by writing history nobody asked
  for. Commits in a systematic review carry provenance; a background
  "Save changes" over a half-finished screening pass is not a commit anyone
  can defend later. Splitting the badge tells the same truth without it.
- **Rebase instead of merge on divergence.** Rejected: with auto-push the
  other side already has our commits, so a rebase duplicates them and forces a
  push — and `colrev validate --merge` computes inter-rater agreement from the
  two-parent merge commit, which a rebase destroys.
- **Repo-level "keep mine / keep theirs" as the default resolution.**
  Rejected as a default; kept only as the loud last resort
  (`reset_to_remote`), now with a recovery branch. Per-record resolution
  through the existing `analyze_merge` / `apply_merge` engine stays the
  primary path.
