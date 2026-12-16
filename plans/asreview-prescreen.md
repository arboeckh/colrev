# ASReview in the prescreen: what an integration takes

Investigation for the issue "Integration of ASReview" (2026-12-15). Nothing here is built yet.
This document says what the integration requires, which design fits this app, what it costs,
and which decisions a person has to make before the work starts.

## 1. Summary

The issue asks for this:

- ASReview's active learning drives the prescreen.
- It is switched on per project.
- When it is on, the prescreen goes through ASReview only.
- The two-reviewer branching and the reconciliation keep working.
- The user never leaves the app, and ASReview ships inside the desktop app.

That is feasible. The fit that keeps every one of those properties is to use **ASReview as a
library, behind the app's own prescreen screen**. Embedding the ASReview LAB web app (its own
UI, project store and server) does not fit: it would mean a second UI, a second copy of every
decision, and no tie to the reviewer branches (§5).

What the integration needs, in short:

1. **A ranking service in the JSON-RPC layer, with ASReview in a worker process of its own.**
   Importing `asreview` turns on HTTP caching for the whole process and writes a cache file into
   the current directory, which in the backend is the user's project (§3). The service reads a
   reviewer's decisions from their branch, fits ASReview's default model (ELAS u5: TF-IDF with
   uni- and bigrams, a linear SVM, balanced sample weights, and the `max` querier), and returns
   the records still to screen, most-likely-relevant first. Measured: refitting and re-ranking takes 0.01 s at 5,000 records
   and 0.1–0.35 s at 50,000, so the model can be refit after every decision. Building the
   TF-IDF features is the slow part (2–4 s at 5,000 records, 21–43 s at 50,000), and it is done
   once per task and cached (§6.3, §9).
2. **A launch option.** "Rank with ASReview" is chosen when a prescreen task is launched, with a
   project default. The choice is frozen into the task, so both reviewers rank the same way
   (§6.1).
3. **A screening log per reviewer.** records.bib holds each decision but not the order the
   decisions were made in. Stopping rules and the audit trail need that order (§6.4).
4. **Stopping before the end.** The point of active learning is that a reviewer stops after a
   stopping rule fires, leaving most irrelevant records unread. Today the reconciliation refuses
   to apply while any record is undecided. It has to learn that a reviewer who has stopped
   leaves their remaining records "not screened (ASReview stopping rule)", and what that means
   when two reviewers stopped at different points (§6.7, §6.8).
5. **Bundling.** Add `asreview` and the part of its dependency tree that its model code uses:
   about +70 MB uncompressed. The full tree cannot be installed in the Windows bundle at all:
   one transitive dependency has no wheel (§6.10).

The person has to decide about five things (§7). The two that shape the rest are:

- **When a reviewer may stop.** Only when the stopping rule fires, at any time, or never early.
- **How reconciliation treats a record one reviewer included and the other never saw.**

## 2. How the prescreen works today

All paths are relative to the repo root.

- **The prescreen is a managed task.** `colrev/ui_jsonrpc/managed_review.py` (`create_task`) is
  launched from dev with one or two reviewers. The launch does three things:
  - It enriches missing abstracts and commits them.
  - It records the task in `colrev_app.json`: the task id, the base commit, the eligible record
    ids, and each reviewer's branch, `review/prescreen/<task>/<login>`.
  - It commits.

  Each reviewer screens on their own branch. Reconciliation (`get_reconciliation_preview`,
  `apply_reconciliation`) reads the reviewer branches through git refs and compares them per
  record. It auto-resolves agreements, asks a person about conflicts, and writes the outcome to
  dev through the engine's own `Prescreen.prescreen` operation. It also appends an audit entry
  to `colrev_app.json` (`reconciliation_audit`), which `export_reconciliation_audit` turns into
  a CSV.
- **Undecided records block reconciliation.** A record still in `md_processed` on a reviewer
  branch counts as `pending`, and `apply_reconciliation` refuses to apply while anything is
  pending (`managed_review.py`, "Both reviewers must finish all records before
  reconciliation."). A task reviewed alone is finished the same way, with the same rule.
- **The queue is in dataset order.** `get_prescreen_queue`
  (`colrev/ui_jsonrpc/framework_handlers/prescreen_handler.py`) returns the task's records in
  records.bib order. The renderer (`electron-app/src/renderer/views/PrescreenPage.vue`) loads
  the whole round at once (`QUEUE_LIMIT = 100_000`) and walks through it. The walkthrough is
  optimistic (ADR 0006): a click advances at once, and the writes (`prescreen_record`) are
  flushed in click order behind it.
- **The backend is serial.** One stdio JSON-RPC process handles one request at a time
  (ADR 0001). Anything slow in a request delays every request behind it.
- **The project already has a home for app settings.** `colrev_app.json` carries an
  `app_settings` object, created empty and never used yet. The project Settings page was removed
  (commit "Remove the Settings page"). Per-project options therefore have no page of their own
  today.
- **colrev core is treated as a package.** `CLAUDE.md` says to change only the JSON-RPC layer
  and the Electron code. colrev's prescreen package endpoints (`settings.prescreen
  .prescreen_package_endpoints`) are the CLI's extension point. An ASReview package there would
  be colrev package code, and the app's managed prescreen does not run through those endpoints
  anyway.

## 3. ASReview facts

Checked against `asreview` 3.1.2, the latest release on PyPI on 2026-12-15, installed in a
throwaway venv and read from its source.

- **License and Python.** Apache-2.0. It needs Python 3.11 or newer. The bundle ships CPython
  3.12.7. colrev's `pyproject.toml` still allows Python 3.10, so the requirement needs a
  `python_version >= "3.11"` marker in the universal `requirements.txt` compile.
- **Library API without the web app.** The library can be used without the web app:

  ```python
  from asreview.learner import ActiveLearningCycle
  from asreview.models.models import get_ai_config  # default: "elas_u5"

  cycle = ActiveLearningCycle.from_meta(get_ai_config()["value"])
  X = cycle.transform(df)          # df: pandas DataFrame with "title" and "abstract" columns
  cycle.fit(X[labeled_idx], y)     # y: 1 = relevant, 0 = irrelevant
  ranking = cycle.rank(X[pool_idx])  # positions into pool_idx, most relevant first
  ```

  `ActiveLearningCycle` is in `asreview/learner.py`, and the named model configurations are in
  `asreview/models/models.py`. `asreview.simulation.Simulate` (`simulation/simulate.py`) runs
  the same loop: transform once, then fit and rank on each step.
- **Models.**
  - The core package ships the "ultra" and "lang" configurations. They are built on TF-IDF or
    one-hot features with naive Bayes, logistic regression, SVM or random-forest classifiers.
  - ELAS u5 is the default.
  - The "heavy" configurations (ELAS h3/h4/h5: sentence-transformer and mxbai embeddings) live
    in the separate `asreview-dory` package, which brings in torch. They are out of scope for a
    bundled desktop app.
- **The model needs both labels to train.** At least one relevant and one irrelevant label is
  required (the `IsFittable` stopper, `models/stoppers.py`). Until then ASReview LAB shows
  records in random order or lets the user search for known relevant records ("prior
  knowledge").
- **Stopping rules.** `models/stoppers.py` has these:
  - `NConsecutiveIrrelevant(n)`: stop after n irrelevant labels in a row.
  - `NLabeled(n)`: stop after n labels.
  - `QuantileLabeled(q)`: stop after a share q of the records is labeled.
  - `LastRelevant`: stop once all relevant records are found. This one is for simulations only.

  Each rule is a pure function of the ordered label history. That is why the screening log in
  §6.4 is needed.
- **Importing.** Importing `asreview` imports SQLAlchemy and its data layer (`rispy`,
  `jsonschema`, `filelock`, `synergy_dataset`) at module level. It does not import Flask or
  gevent. Measured: `from asreview.learner import ActiveLearningCycle` works in an environment
  holding only `asreview` (installed `--no-deps`), `scikit-learn`, `numpy`, `pandas`,
  `sqlalchemy`, `rispy`, `jsonschema`, `filelock` and `synergy_dataset`. The import takes about
  0.4 s.
- **Importing `asreview` changes the whole process.**
  - `asreview/datasets.py` imports `synergy_dataset`. On import, `synergy_dataset/base.py`
    calls `requests_cache.install_cache("synergy_cache", ...)`.
  - That patches `requests` for the whole process and writes `synergy_cache.sqlite` into the
    current directory. Measured: after `from asreview.learner import ActiveLearningCycle`,
    `requests.Session()` is a `CachedSession`.
  - While investigating, one import run from the repo root left a `synergy_cache.sqlite` there.
  - The JSON-RPC backend chdirs into the user's project for every request (ADR 0001). Imported
    there, ASReview would cache colrev's own HTTP calls (metadata lookups, enrichment) and drop
    a stray file into the user's git repository.
  - `asreview/__init__.py` also registers a process-wide SQLAlchemy listener that turns on
    `PRAGMA foreign_keys=ON` for every SQLite connection.
  - That is why ASReview has to run in a process of its own (§6.2).
- **Models are found through entry points.** `asreview/extensions.py` looks them up with
  `importlib.metadata`, so `asreview`'s `.dist-info` must ship. The pip-installed bundle keeps
  it.
- **ASReview LAB (the web app).**
  - It is a Flask app served by waitress, with a separate task-manager process on TCP port
    5101 and one child process per training run.
  - Its project store is its own. Since 3.0 a project is a folder: `project.json`, the input
    data, the cached feature matrices, and one SQLite `results.db` that holds the records, one
    label per record, and the last ranking.
  - **Several screeners share one model and one ranking.** The "crowd of experts" mode gives
    each user the top-ranked record nobody else has taken, so every record is screened by one
    person. ASReview has no dual screening or reconciliation: `results.record_id` is unique.
    The maintainers declined inter-rater reliability in issue asreview/asreview#2425: "We focus
    on the screenathon review methodology, where IRR does not play a role."
  - **Its stopping rule is advisory.** LAB shows "n irrelevant since the last relevant"
    (default n = 50). When n is reached it offers "review 20 more", a switch of model, or
    finishing. The training task never calls `cycle.stop`.
- **The old `colrev-asreview` package.** CoLRev-Environment/colrev-asreview was last pushed in
  2023-11, and its PyPI release 0.1.0 needs `asreview<2`. It did three things:
  - It exported the `md_processed` records to a CSV.
  - It started ASReview LAB through an entry point that no longer exists.
  - It asked the user to export LAB's results and read the `included` column back in.

  It had no ranking of its own, and its `.asreview` import was stubbed out. Only the CSV
  mapping could be reused.

## 4. What "the prescreen goes through ASReview only" means here

When the option is on for a task, each reviewer's queue is the ASReview ranking of their
undecided records:

- The record the reviewer sees next is the one the current model ranks highest.
- The queue map shows the records already decided, in the order they were decided, followed by
  the ranked rest.

The Include and Exclude buttons, the decision writes (`prescreen_record`), revising a decision,
enrichment and keyboard use all stay as they are. Only the order and the end of the round
change.

## 5. Options considered

**A. Embed ASReview LAB.** Run `asreview lab --no-browser --skip-update-check` from the bundle
and show it in a window or tab. This is rejected for five reasons:

- **A second copy of every decision.** LAB screens inside its own project, with its own record
  ids and one label per record. Every decision would have to be copied back into each
  reviewer's branch, and kept in step when records change.
- **No dual screening.** LAB has neither dual screening nor reconciliation. Its multi-user mode
  splits the records among users (§3). Two reviewers would need two LAB projects, and the app
  would still do all the reconciliation.
- **Not one app.** It is a second UI, with its own look, keyboard and help.
- **A server to manage.** That means a Flask server and a task manager on fixed local ports,
  next to the app's own backend and the preview's web bridge.
- **It cannot be bundled as is.** It needs the full dependency tree, which has no wheels for
  Windows (§6.10).

**B. Export, screen elsewhere, import.** This is what the old colrev-asreview package did. It
fails "the user is just in a single app" by design.

**C. ASReview as a library behind the app's own prescreen screen. This is the recommendation.**

- It uses ASReview's own model configurations and active-learning cycle, the same code LAB
  trains with.
- The app keeps its screen, its branches, its reconciliation and its audit.
- Its only state is what the app already stores (the decisions) plus a log of their order.

The cost is that the app builds the parts of LAB it needs: the ranked queue, the stopping
progress and the prior-knowledge step. §6 describes those.

**D. Reimplement ELAS u5 directly on scikit-learn.** It is about 60 lines (TF-IDF, LinearSVC,
balanced sample weights, sort by score), and it would avoid the `asreview` dependency and its
import side effects. This is not recommended, because the issue asks for ASReview: the methods
section of a review can cite "ASReview 3.1.2, ELAS u5" only if ASReview did the ranking. It is
the fallback if the ASReview dependency becomes a problem, and it would need no change to
§6.2–6.9.

## 6. Recommended design

### 6.1 The setting and the task

- **The project default.** It goes in `colrev_app.json`, under `app_settings.prescreen`:

  ```json
  { "ranking": "asreview", "model": "elas_u5", "stopping": { "rule": "n_consecutive_irrelevant", "n": 50 } }
  ```

  Its absence means today's behaviour (`"ranking": "dataset_order"`).
- **The launch.** The Launch panel (`ManagedReviewLaunchPanel.vue`) shows the option, set to the
  project default. Changing it there also saves it as the new default. Since the Settings page
  was removed, the launch is the place where the option matters. It is also the easiest home to
  move later (decision D1).
- **The task.** `create_task` copies the ranking settings into the task in `colrev_app.json`,
  along with:
  - the ASReview version
  - one random seed per reviewer, for the random order before the model can train

  A running task never changes its ranking. Both reviewers rank with the same configuration,
  and the audit can say exactly what ranked the records.

### 6.2 The ranking service

There is a new app-layer module, `colrev/ui_jsonrpc/prescreen_ranking.py`, and no colrev core
change.

**ASReview runs in a worker process of its own, never in the backend process.** Importing
`asreview` patches `requests` process-wide and writes a cache file into the current directory,
which in the backend is the user's project (§3). The worker:

- is a long-lived child of the backend, started on first use with
  `python -m colrev.ui_jsonrpc.prescreen_ranker`
- runs from a cache directory, never from a project directory
- speaks line-delimited JSON over its stdin and stdout
- is the only process that imports `asreview`
- holds the current task's feature matrix in memory, so a fit-and-rank request costs only the
  fit and the rank
- keeps the large memory peak of a feature build out of the backend

The backend stays serial (ADR 0001). It waits for the worker's answer, which takes well under
half a second for a rank (§9). A feature build runs inside a slow-class RPC that reports
progress. If the worker dies, the backend restarts it and rebuilds the features from the cache
on disk.

The ranking itself is a pure function of three inputs:

- the task's records (id, title, abstract)
- the ranking configuration frozen in the task
- the reviewer's decisions, in order (records.bib plus the screening log)

Its output is the ranked list of undecided record ids, plus the model's state:

- `phase`: `"random"` until both labels exist, then `"active"`
- the stopping-rule progress, for example "37 of 100 irrelevant in a row"

New and changed RPCs, all on the prescreen handler:

- `get_prescreen_queue` gains the ranked order when the task ranks with ASReview. The decided
  records come first in decision order, then the undecided ones in ranked order. It also returns
  the model state. Callers that pass no task, and tasks in dataset order, are unchanged.
- `prescreen_record` additionally appends to the screening log (§6.4).
- `stop_prescreen` records that the reviewer stops, and under which rule (§6.7).

How the renderer keeps up: the walkthrough stays optimistic (ADR 0006). After each decision is
flushed, the page asks for the ranking again (`get_prescreen_queue`, which is cheap once the
features are cached) and reorders only the records not yet shown. So the next record may come
from a model that is one or two decisions old. ASReview LAB behaves the same way: it trains in
the background and serves the last ranking. The reviewer never waits for a fit.

### 6.3 Features: computed once, cached, never committed

The TF-IDF matrix is the only expensive part. It is a deterministic function of the task's
records' titles and abstracts as of the base commit, plus the feature settings. It is therefore
the same on both reviewers' machines and never needs to be in git.

- **Where it lives.** A per-machine cache:
  - the Electron `userData` directory, passed to the backend
  - or a gitignored `.colrev-cache/` inside the project

  It is keyed on `task_id`, `base_commit` and the feature settings, and stored as a scipy
  sparse `.npz` file plus the record-id order. Records.bib is already parsed into a
  process-wide cache, so reading the texts costs nothing extra.
- **When it is built.** At launch, as part of `create_task`, with progress events. That is a
  slow-class RPC already, and it enriches abstracts, which the features need anyway. A reviewer
  on another machine builds it on their first visit to the queue, again with progress. Measured
  build times are in §9: 2–4 s at 5,000 records, 21–43 s at 50,000.
- **Memory.** Peak memory while building is high (1.7 GB at 50,000 Zipf-distributed synthetic
  records), because the vectorizer holds the whole n-gram vocabulary. The peak is in the worker,
  not the backend. After the build, the worker keeps only the sparse matrix and drops the
  vocabulary.
- **The fit.** Fitting and ranking on every request needs no further cache (§9).

### 6.4 The screening log

Records.bib says what a reviewer decided, but not in which order. Three things need the order:

- the stopping rule (n irrelevant in a row)
- the "decided" half of the queue map
- the audit

So each reviewer branch gets an append-only file,
`data/prescreen/<task_id>/<reviewer_login>.jsonl`, with one line per decision:

```json
{"record_id": "...", "label": 1, "at": "...", "rank": 3, "phase": "active"}
```

`rank` is the record's position in the ranking the reviewer was shown. A revised decision is a
new line, and the last line per record wins. The file is staged with the decision and committed
with the reviewer's normal saves. Each reviewer writes only their own file, so the files never
conflict. At reconciliation they are read through git refs, the same way records.bib is read,
and copied into the reconciliation audit on dev.

### 6.5 Before the model can train

ASReview needs one relevant and one irrelevant label. Until both exist, the queue is in a
random order, seeded per reviewer and recorded in the task. This matches ASReview LAB's random
prior.

The page also offers the existing record search (`QueueJumpDialog`) as "Find a record you know
is relevant", which is ASReview's "prior knowledge" step. Each reviewer does this on their own
branch, so their models stay independent.

### 6.6 Independence of the two reviewers

Each reviewer's model is trained on their own labels only. That follows from the branch model
(a reviewer never reads the other's branch while screening), and it is what dual screening
requires. The two reviewers therefore see different orders and may stop at different points.

### 6.7 Stopping

The page shows the stopping rule's progress. When the rule fires, the page offers "Stop
screening". A confirmation says how many records stay unread, and that they will count as
excluded unless the other reviewer includes them.

`stop_prescreen` then appends a `{"stopped": true, "rule": ..., "at": ...}` line to the
reviewer's log. The reviewer can undo it by screening on, which appends further decisions.
Only a decision about a record the log has not seen yet undoes the stop: revising an earlier
decision after stopping reads nothing that was left unread, so the stop holds.

ASReview LAB treats its rule as advice. When the rule fires, it offers "review 20 more" or
finishing. Here a reviewer may also stop before the rule fires (decision D2): the Stop
screening button is there all along, and before the rule fires the confirmation warns that it
has not ("12 of 50 irrelevant in a row") and stops with `stop_prescreen(early: true)`, which
the backend requires for an early stop. The stop line records `rule_fired`. The reconcile
summary, the reviewer progress ("stopped early") and the PRISMA method ("stopping rule 50
irrelevant in a row, stopped before it fired") say so. Stop lines written before this lack
`rule_fired`; they were only allowed once the rule fired, and read as fired.

### 6.8 Reconciliation when reviewers stop early

`get_reconciliation_preview` reads each reviewer's log as well as their records.bib. For a
reviewer whose log ends in `stopped`, an undecided record is no longer `pending`. It is
`not_screened`. The per-record outcome then follows these rules:

| Reviewer A | Reviewer B | Outcome |
|---|---|---|
| include | include | auto: include (as today) |
| exclude | exclude | auto: exclude (as today) |
| include | exclude | conflict (as today) |
| exclude | not screened | auto: exclude |
| not screened | not screened | auto: exclude, marked "not screened by either reviewer (ASReview stopping rule)" |
| include | not screened | **decision D3**. The default is a conflict, which a person resolves. Alternatives: auto-include, or ask the other reviewer to screen it. |
| any | not stopped, undecided | pending (as today) |

A task reviewed alone has one column: its undecided records become "not screened", and it
finishes once the reviewer has stopped.

`apply_reconciliation` writes these "not screened" exclusions through `Prescreen.prescreen`,
like any other exclusion. They must not set `prescreen_exclusion`. That field marks records
excluded before the prescreen, and the app refuses to include them later
(`_locked_exclusion_reason`). A record excluded because nobody read it should stay revisable.
The audit entry records:

- per reviewer: the log, the stop, and the rule
- per record: whether the exclusion came from a person or from "not screened"

`export_reconciliation_audit` gains a column for that.

### 6.9 Reporting

PRISMA 2020 has a box for "records marked as ineligible by automation tools". The count of
"not screened" exclusions comes from the reconciliation audit. Whether and where the app shows
it (the Approve page, a PRISMA export) is a follow-up. It does not block the prescreen work.

Done: `get_prescreen_automation_report` counts the records whose latest prescreen audit row has
`exclusion_source: "not_screened"` and that are still `rev_prescreen_excluded` (a record a person
included later no longer counts), with the method of each round that contributed. The Prescreen
page's completion view, which already shows the included and excluded counts, shows it under them
with the method: "ASReview <version>, <model>, stopped after <n> irrelevant in a row". Neither the
Approve page nor the Data page shows prescreen counts, and colrev's own PRISMA package is not changed.

### 6.10 Bundling

How the bundle works today:

- The desktop app ships python-build-standalone CPython 3.12.7.
- `scripts/build_python_bundle.sh` installs the committed `requirements.txt` into it with
  `--no-deps`.
- The Windows bundle is cross-installed from wheels only (`--only-binary=:all:`,
  `scripts/BUNDLE_DEPS.md`).
- numpy, pandas and scipy are already in the bundle.

What adding `asreview` takes:

- **The full tree cannot go in.** `asreview` 3.1.2 needs `datahugger`, which needs
  `gitignorefile`, and `gitignorefile` has no wheel on PyPI. Measured:
  `uv pip compile --only-binary :all:` for `asreview==3.1.2` fails for both
  `x86_64-pc-windows-msvc` and `aarch64-apple-darwin`. The full tree also brings in Flask,
  gevent, waitress and the rest of ASReview LAB's server, which this design does not use.
- **The minimal tree resolves from wheels on both platforms.** It is `asreview` (installed
  `--no-deps`) plus `scikit-learn`, `sqlalchemy`, `rispy~=0.9.0`, `jsonschema`, `filelock`,
  `synergy_dataset` and the numpy and pandas already present. That is 34 pinned packages on
  Windows and 33 on macOS, and it imports and runs the model code (§3). On top of what the
  bundle already has, it adds about 70 MB uncompressed on Linux, mostly scikit-learn (32 MB),
  SQLAlchemy (17 MB) and asreview (14 MB). The full tree would add 87 MB, if it could be
  installed at all.
- **The dependency list is ours to maintain.** `requirements.txt` is compiled by
  `uv pip compile`, which resolves `asreview`'s declared dependencies, `datahugger` included.
  So `asreview` cannot simply be listed in `scripts/bundle-extra-requirements.in`. Instead:
  - List the minimal dependencies there.
  - Install `asreview` itself `--no-deps`, pinned, from a separate one-line requirements file
    that `build_python_bundle.sh` installs after the main one.
  - Add a build-time smoke test (`python -c "from asreview.learner import
    ActiveLearningCycle"`) next to the existing `colrev-jsonrpc --help`, so that an
    ASReview upgrade that imports something new fails the build rather than the app.
- **The dev venv needs it too.** The machine setup (`scripts/agentixxx/refresh.sh`) installs
  `.[dev]` and the internal packages. Add the same two-step install there, or an optional extra
  in `pyproject.toml`, so the tests can import it.
- **A known gap.** `scripts/BUNDLE_DEPS.md` says `requirements.txt` is compiled from
  `pyproject.toml` and `bundle-extra-requirements.in`. The committed `requirements.txt` was
  compiled from `pyproject.toml` alone: `beautifulsoup4` is listed in the `.in` file but missing
  from `requirements.txt`. Recompiling for ASReview will also pull those packages in. Check the
  size and the Windows wheels when that happens.

### 6.11 What stays the same

These are untouched:

- the branch-per-reviewer model, launch and cancel
- the reviewer access checks and syncing
- the screen (full-text) step
- the engine's state machine

The change is the order of the queue, the end of the round, and the reconciliation's handling
of "not screened".

## 7. Decisions for a person

Each decision below has a default that is easy to change later. The work can start on the
defaults.

Decided (2026-12-16, in "Decide how the ASReview-ranked prescreen stops and reconciles"; the
owner asked for the best choice to be made and built): D1, D3, D4 and D5 keep their defaults.
D2 changes: a reviewer may stop at any time, with a warning before the rule fires, and the stop
records whether it had (§6.7). A hard gate invites a reviewer who has a reason to stop (a
protocol's own criterion, such as SAFE's minimum share and time limit) to click Exclude until
the rule fires, which writes exclusions nobody made into the decisions; an early stop that is
recorded and reported is the honest version of the same thing.

| # | Question | Default here | Why |
|---|---|---|---|
| D1 | Where is ASReview switched on: on the prescreen Launch panel (saved as the project default), or on a project Settings page brought back for it? | Launch panel | That is the only place it takes effect, and the Settings page was just removed for having nothing on it |
| D2 | When may a reviewer stop: only when the stopping rule fires, at any time (with a warning), or never before the end? | Only when the rule fires; there is no forced stop | It is the conservative reading of "the prescreen goes through ASReview", and the rule is the documented ASReview practice |
| D3 | A record one reviewer included and the other never saw: conflict, auto-include, or send it to the other reviewer? | Conflict | It keeps a person in the loop, and the reconcile walkthrough already handles conflicts |
| D4 | Stopping rule and its default: n consecutive irrelevant (which n?), or a share of the records? | `n_consecutive_irrelevant` with n = 50, ASReview LAB's default, adjustable at launch | It is the rule ASReview LAB offers, and n is a number in the task |
| D5 | The model: only ELAS u5, or a choice among the ASReview configurations shipped in the core package? | ELAS u5 only, stored by name in the task | One model is one thing to test; the name in the task leaves room for more |

## 8. Proposed work breakdown

The parts in the order they can start. Each is one pull request.

1. **Bundle ASReview.**
   - The two-step install in `build_python_bundle.sh` and the dev setup.
   - The import smoke test.
   - The recompiled `requirements.txt`.
   - A check that the Windows cross-install resolves.
2. **The ranking service.**
   - `prescreen_ranking.py` and its worker process (`prescreen_ranker`), with the feature cache.
   - A test that the backend process never imports `asreview`.
   - The task's ranking settings in `create_task`.
   - The screening log written by `prescreen_record`.
   - The ranked order and model state in `get_prescreen_queue`.
   - Python tests in `tests/4_jsonrpc`: deterministic ranking for a fixed seed, the cache hit
     and miss, the log on a reviewer branch.

   Blocked by 1.
3. **Stopping and reconciliation.**
   - `stop_prescreen`.
   - `not_screened` in `get_reconciliation_preview` and `apply_reconciliation` per §6.8.
   - The audit entry and the CSV column.
   - Tests for every row of the §6.8 table, and for the solo finish.

   Blocked by 2.
4. **The prescreen page.**
   - The launch option.
   - The ranked queue and queue map, with re-ranking after each flushed decision.
   - The random phase and the "find a relevant record" prompt.
   - The stopping-rule progress and "Stop screening".
   - "Not screened" in the reconcile walkthrough.
   - The help drawer text.
   - Unit tests and an e2e run of a solo task and a two-reviewer task.

   Blocked by 2 and 3.
5. **Reporting (follow-up).** The "excluded by automation" count, wherever the app reports
   PRISMA numbers.

These parts are filed in Linear, in Backlog, under the epic "Prescreen ranked by ASReview active
learning". The §7 decisions are filed there as a person's issue, "Decide how the ASReview-ranked
prescreen stops and reconciles".

## 9. Measurements

Measured on a 4-core Linux VM with 9 GB of RAM, Python 3.12, `asreview` 3.1.2 and
scikit-learn 1.10.0, using the default model ELAS u5. The records are synthetic: a 12-word title
and a 200-word abstract each. The script is reproduced below.

| Records | Words | Build features | Fit + rank, 1,000 labels | Fit + rank, 5,000 labels | Peak RSS |
|---|---|---|---|---|---|
| 5,000 | Zipf-distributed | 1.9 s | 0.012 s | — | 0.4 GB |
| 50,000 | Zipf-distributed | 21.0 s | 0.093 s | — | 1.7 GB |
| 5,000 | uniform (worst case) | 3.7 s | 0.005 s (200 labels) | — | — |
| 50,000 | uniform (worst case) | 43.5 s | 0.19 s | 0.35 s | 3.1 GB |

Uniform words make every bigram unique, so they overstate the vocabulary and the memory. Real
abstracts sit between the two rows. The conclusion holds either way: refitting per decision is
cheap, and building the features is a one-off that needs a progress bar and a cache.

```python
# Zipf variant; run with the venv that has asreview installed: python -I bench.py 50000
import sys, time, resource
import numpy as np, pandas as pd
from asreview import ActiveLearningCycle
from asreview.models.models import get_ai_config

rng = np.random.default_rng(0)
V = 30000; p = 1 / np.arange(1, V + 1); p /= p.sum()
words = np.array([f"w{i}" for i in range(V)])
def docs(n, k): return [" ".join(words[rng.choice(V, size=k, p=p)]) for _ in range(n)]

n = int(sys.argv[1])
df = pd.DataFrame({"title": docs(n, 12), "abstract": docs(n, 200)})
cycle = ActiveLearningCycle.from_meta(get_ai_config()["value"])
t = time.perf_counter(); X = cycle.transform(df); print("features", time.perf_counter() - t)
lab = rng.choice(n, 1000, replace=False); y = np.zeros(1000, int); y[:50] = 1
t = time.perf_counter(); cycle.fit(X[lab], y); cycle.rank(X); print("fit+rank", time.perf_counter() - t)
print("peak RSS MB", resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024)
```
