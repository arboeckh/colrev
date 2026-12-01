# ADR 0007: The coordinator saves; uncommitted work is not a resting state

## Status

Accepted (2026-12). Supersedes the "Auto-sync never commits" section of
ADR 0004 and its rejected alternative "Auto-committing pending work".

## Context

ADR 0004 made pull and push automatic and stopped at the commit boundary: the
write handlers stage, and only a click on Save committed. Its argument was
provenance — a background "Save changes" is not a commit anyone can defend.

Three things did not hold up in use:

1. **The Save count read as a fault.** The sync indicator said "Changes sync
   automatically" next to a button saying "Save (1)". Both were true; together
   they read as broken.
2. **The click added no provenance.** The Save button commits with the fixed
   message `Save changes`. A human pressing it recorded nothing a timer would
   not.
3. **Uncommitted work is the largest part of the divergence window.** ADR 0004
   rests on conflicts being a function of how long two clones diverge. A dirty
   tree cannot be pushed, blocks every pull (`dirty-blocks-pull`) and blocks
   the automatic merge (`diverged-dirty`). The 2s push debounce and the 90s
   fetch were bounding a window whose real length was "until the user
   remembers to press Save".

## Decision

### Saving is a policy action

`decideAutoSync` returns `{ kind: 'save' }` and the coordinator executes it
through `pendingChanges.save`, the same `commit_changes` RPC the button uses.
It is the first rule: it is local (no remote, works offline), and a dirty tree
is what stops pull and resolve from running at all.

A save fires when the tree is dirty and none of these hold it back
(`autoSaveHold`):

- **A merge in progress** (`MERGE_HEAD`). The commit would conclude it with
  whatever is in the tree.
- **A writer RPC running, or a coordinator operation in flight.** No commit of
  half-written output, and none under a pull or merge that rewrites the tree.
- **A suspension** — a walkthrough or data extraction is open. `commit_changes`
  re-derives the project status (seconds on a large record set, ADR 0006) and
  would queue ahead of the reviewer's next decisions on the serial backend.
  Push is held there too, so saving earlier would share nothing sooner. The
  work is saved when the walkthrough is left.
- **`main` checked out.** It is read-only in the app.
- **The quiet period**: 3s since the uncommitted work last changed (a writer
  RPC finished, or the set of changed files moved). Anchored to the *latest*
  change, unlike the push debounce: a commit is permanent, so a burst of writes
  should be one commit.
- **A failed save**, which backs off 15s doubling to 5 min like every other
  failure, and is reported once. "Nothing to commit" while the tree still reads
  dirty counts as a failure for pacing (not for reporting), or the two
  disagreeing would mean a commit attempt every tick.

### The commit says it was automatic

The message is `Auto-save: <files>` (`lib/autoSave.ts`), so history
distinguishes a save the app made from one a person made and shows what each
touched. Merge commits keep their own messages; `colrev validate --merge`
reads those, not these.

### It can be turned off

"Save my changes automatically" sits with the other two switches in the sync
menu (`sync.autoSave` in `localStorage`, default on). Off restores ADR 0004's
behaviour exactly. The e2e fixture turns it off, as it does auto-pull and
auto-push: the specs stage work and assert on the unsaved state.

### A blocked branch switch saves instead of asking

Work held back by a walkthrough is released when the walkthrough is left — and
leaving a review is a branch switch, which a dirty tree refuses before the
quiet period can pass. With auto-save on, `BranchSwitchBlockedDialog` does what
its "save and switch" button does (save, share the reviewer branch, switch,
run the caller's continuation) without rendering. It appears only if that save
fails, if a merge is in progress, or if the switch is refused a second time.

### The Save button stays

It saves and pushes now, which is still the only way during a walkthrough. A
click that lands while an automatic save is running waits for it and succeeds,
rather than committing an empty index and reporting "nothing to commit".

The `dirty-blocks-pull` banner is not shown while auto-save is on and working:
the tree it describes clears itself within seconds, and what is left afterwards
(a divergence) has its own banner.

## Consequences

- **Discard has a short window.** "Discard changes" reverts uncommitted work;
  outside a walkthrough there is now about 3s of it. Undoing a saved change is
  a new change, not a discard.
- **More, smaller commits.** One per quiet period instead of one per click.
- **A save costs what a click on Save costs**, now once per quiet period:
  the commit, plus the write-completed refresh behind it (ADR 0002), which
  re-derives the project status. On a record set in the thousands that is
  seconds of the serial backend a few seconds after each burst of work.
- **Files edited outside the app are swept in.** `commit_changes` runs
  `git add -A`. A half-written file in the project folder is committed with
  the next save once the app's snapshot sees it.
- **Unsaved work behind the remote becomes a merge, not a banner.** Saving
  while `behind > 0` produces a divergence, which the coordinator resolves when
  `analyze_merge` reports no conflicts and escalates when it does — the same
  path a manual Save took, without the wait.
- **Projects without a remote are saved too**, but the sync menu (and its
  switch) is only rendered when there is a remote.

## Alternatives considered

- **Commit after every write, in the RPC handlers.** Rejected: a commit per
  screening decision, each re-deriving the status on the serial backend, and it
  would move the decision of *when* out of the policy into every handler.
- **Save during a walkthrough when the reviewer pauses.** Rejected for now:
  push is suspended there as well, so it would shorten nothing a collaborator
  can see, and it costs backend time exactly where ADR 0006 removed it.
- **Stash, pull, pop instead of saving when behind.** Rejected: it hides a
  merge inside a stash apply, outside the engine that knows how to reconcile
  records.
