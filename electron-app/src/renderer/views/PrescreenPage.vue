<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import {
  Filter,
  Check,
  X,
  Loader2,
  CircleCheck,
  Pencil,
  Search,
  ArrowRight,
  Sparkles,
  Shuffle,
  Hand,
} from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  EmptyState,
  LoadErrorState,
  QueueJumpDialog,
  QueueMap,
} from '@/components/common';
import DecisionButtons from '@/components/prescreen/DecisionButtons.vue';
import RecordCard from '@/components/prescreen/RecordCard.vue';
import { useAuthStore } from '@/stores/auth';
import { useProjectsStore } from '@/stores/projects';
import { isReviewStepComplete } from '@/lib/stepStatus';
import { useBackendStore } from '@/stores/backend';
import { useGitStore } from '@/stores/git';
import { useSyncStore } from '@/stores/sync';
import { useManagedReviewStore } from '@/stores/managedReview';
import { useNotificationsStore } from '@/stores/notifications';
import { usePendingChangesStore } from '@/stores/pendingChanges';
import { useManagedTaskAccess } from '@/composables/useManagedTaskAccess';
import { useProjectDataChanged } from '@/composables/useProjectDataChanged';
import { useReadOnly } from '@/composables/useReadOnly';
import { useReconcileGate } from '@/composables/useReconcileGate';
import { useWalkthroughNavigation } from '@/composables/useWalkthroughNavigation';
import { useProjectDataStore } from '@/stores/projectData';
import { describeAutomationMethod } from '@/lib/prescreenAutomation';
import type {
  GetPrescreenAutomationReportResponse,
  GetPrescreenQueueResponse,
  PrescreenQueueRecord,
  PrescreenRankingState,
} from '@/types/generated/rpc';

// Enrichment status tracking
type EnrichmentStatus = 'pending' | 'loading' | 'complete' | 'failed';
type DecisionState = 'undecided' | 'included' | 'excluded';

interface EnrichedRecord extends PrescreenQueueRecord {
  _enrichmentStatus: EnrichmentStatus;
  _decision: DecisionState;
}

const props = withDefaults(defineProps<{
  embedded?: boolean;
  /** The round is reviewed alone: no reconciliation, finishing applies the decisions. */
  solo?: boolean;
  /** A solo finish is under way (`useSoloReviewFinish`). */
  finishing?: boolean;
}>(), {
  embedded: false,
  solo: false,
  finishing: false,
});

const emit = defineEmits<{
  navigateReconcile: [];
}>();

const auth = useAuthStore();
const projects = useProjectsStore();
const backend = useBackendStore();
const git = useGitStore();
const sync = useSyncStore();
const managedReview = useManagedReviewStore();
const notifications = useNotificationsStore();
const pending = usePendingChangesStore();
const projectData = useProjectDataStore();
const { isReadOnly } = useReadOnly();

const isSavingToRemote = ref(false);
const isPageReady = ref(false);
const hasUnsavedWork = computed(() => isPageReady.value && (git.ahead > 0 || pending.hasPending));
const { canNavigateToReconcile } = useReconcileGate({ ready: isPageReady });
// Alone, the end of the queue is the end of the round: one click applies the
// decisions to dev. Saving and sharing first is part of it, not a gate.
const showFinishCta = computed(
  () => props.embedded && props.solo && isPageReady.value && managedReview.activePrescreenTask != null,
);

async function saveToRemote() {
  if (isSavingToRemote.value) return;
  isSavingToRemote.value = true;
  try {
    if (pending.hasPending) {
      const committed = await pending.commit('Save changes');
      if (!committed) return;
      await git.refreshStatus();
    }
    if (git.hasRemote && git.ahead > 0) {
      await sync.pushNow();
    }
  } finally {
    isSavingToRemote.value = false;
  }
}

const queue = ref<EnrichedRecord[]>([]);
const decisionHistory = ref<EnrichedRecord[]>([]);
const totalCount = ref(0);
const isLoading = ref(false);
const loadError = ref<string | null>(null);
// True only while the *last* decision of a queue is being flushed, i.e. the
// one moment the user has to wait for the backend (the completion screen
// reports server-side counts). Every other decision is optimistic.
const isFinishing = ref(false);
// One implementation of the reviewer-branch invariant, shared with ScreenPage
// and the router guard (WP-07 §6).
const {
  managedTask,
  activeManagedTask,
  assignedReviewerBranch,
  assignedReviewer,
  accessState,
  isManagedAccessBlocked,
  accessCheckFailed,
  loadManagedTask,
  ensureAccess: ensureManagedTaskAccess,
} = useManagedTaskAccess('prescreen', {
  // The save-or-discard dialog that blocked entering the review resolved and
  // its switch went through: arrange access again (hoisted function).
  onSwitchResolved: () => arrangeAccessAndLoad(),
});
const allDecisionsMade = ref(false);
// The completion screen shows as soon as the last decision is made, but its
// counts come from the status refresh that follows: until that lands they
// still describe the tree before the last decision (one record short).
const isRefreshingFinalCounts = ref(false);

// Decision debounce: a double-click or a held key must not decide the next
// record, which the user has not had time to read. It deliberately survives
// the index change that follows a decision.
const lastDecisionTime = ref(0);

// Both queues load every record, not a page of them: the queue map and its
// "of N" counter must show the whole round from the first record, rather than
// growing when the first page is done. The map is bounded by width, not by
// queue length.
const QUEUE_LIMIT = 100_000;

// Number of records to prefetch per batch in background
const PREFETCH_BATCH_SIZE = 10;
// Background enrichment fetches abstracts only this far ahead of the current
// record. The whole queue is loaded, and fetching every missing abstract up
// front would hold the serial RPC pipe (decisions queue behind it) and call
// the metadata services for records the user may never reach today.
const ENRICHMENT_LOOKAHEAD = 50;

// Abort controller for cancelling ongoing background enrichment
let enrichmentAbortController: AbortController | null = null;
/** The enrichment loop is working through its window. */
let isEnrichmentRunning = false;
/** The last loop stopped on a failed batch: walking on does not restart it
 * (a failing service would be called again on every decision); the next queue
 * load does. */
let enrichmentStoppedOnError = false;

// --- Edit mode state ---
// Editing decisions is the review walkthrough again: the records that already
// carry a decision are loaded into their own queue and shown with the same
// map and card, with both decision buttons live.
const isEditMode = ref(false);
const editQueue = ref<EnrichedRecord[]>([]);
const isLoadingEditQueue = ref(false);
/** Where the review walkthrough stood, to return there after editing. */
let reviewIndexBeforeEdit = 0;

/** The queue the walkthrough is showing: the review queue or, while editing,
 * the decided records. */
const activeQueue = computed(() => (isEditMode.value ? editQueue.value : queue.value));

const isJumpOpen = ref(false);
/** The jump dialog is open as "Find a record you know is relevant". */
const isFindingRelevant = ref(false);

// --- ASReview ranking -------------------------------------------------------
//
// A task ranked with ASReview (`task.prescreen.ranking`) serves its queue in
// the order of the reviewer's model: decided records in decision order, then
// the undecided ones, most likely relevant first. After each flushed decision
// the page asks for the ranking again and reorders the records not yet shown;
// the walkthrough never waits for it (ADR 0006).

/** The reviewer's model state from the last queue load, for a ranked task. */
const ranking = ref<PrescreenRankingState | null>(null);
const isRanked = computed(
  () => managedTask.value?.prescreen?.ranking === 'asreview' || ranking.value != null,
);
/** The reviewer stopped (`stop_prescreen`) and has not screened on since. */
const isStopped = ref(false);
/** Records the stop left unread. */
const notScreenedCount = ref(0);
/** After a stop, the reviewer chose to screen on: show the queue again. The
 * next decision about an unread record undoes the stop. */
const screeningOnAfterStop = ref(false);
const isStopConfirmOpen = ref(false);
const isStopping = ref(false);
/** Records the reviewer has had on screen this visit. A new ranking reorders
 * only the others: a record never moves once it has been seen. */
let shownIds = new Set<string>();

const stoppingProgress = computed(() => ranking.value?.stopping ?? null);
const ruleFired = computed(() => stoppingProgress.value?.fired === true);
/** A reviewer may stop at any time; before the rule fires, the confirmation
 * warns them and the stop is recorded as early. */
const canStop = computed(
  () =>
    isRanked.value &&
    !isEditMode.value &&
    !isStopped.value &&
    stoppingProgress.value != null &&
    totalCount.value > 0,
);
/** The stop in force came before the stopping rule fired. */
const stoppedEarly = computed(() => isStopped.value && ranking.value?.stopped_early === true);
const isRandomPhase = computed(() => ranking.value?.phase === 'random');

// The queue holds every record of the round, so the palette searches all of it.
const jumpItems = computed(() =>
  activeQueue.value.map((r) => ({
    id: r.id,
    title: r.title,
    author: r.author,
    year: r.year,
    decision: r._decision,
  })),
);

function onJumpShortcut(e: KeyboardEvent) {
  if (e.key !== 'k' || !(e.metaKey || e.ctrlKey)) return;
  if (activeQueue.value.length === 0) return;
  e.preventDefault();
  isJumpOpen.value = !isJumpOpen.value;
}

const {
  currentIndex,
  currentItem: currentRecord,
  nextUndecidedIndex,
  goTo: goToRecord,
  next: nextRecord,
  prev: prevRecord,
  skipToNextUndecided,
} = useWalkthroughNavigation<EnrichedRecord>({
  items: activeQueue,
  isUndecided: (r) => r._decision === 'undecided',
  onArrowLeft: () => decide('exclude'),
  onArrowRight: () => decide('include'),
});
const managedAccessTitle = computed(() => {
  if (accessCheckFailed.value) return 'Could not check your review assignment';
  if (!activeManagedTask.value) return 'Prescreen is unavailable';
  if (assignedReviewer.value) return 'Switching to your review assignment failed';
  return 'Managed prescreen is active';
});
const managedAccessDescription = computed(() => {
  if (accessCheckFailed.value) {
    return 'The review tasks could not be read, so the app cannot tell which branch prescreen decisions belong on. Nothing was changed.';
  }
  if (!activeManagedTask.value) {
    return 'No managed prescreen branch is available for the current session.';
  }
  if (assignedReviewer.value) {
    return `This task is assigned to you on ${assignedReviewer.value.branch_name}. Prescreen work happens only on reviewer branches, not on dev.`;
  }
  return `Task ${activeManagedTask.value.id} is currently assigned to ${activeManagedTask.value.reviewers.map((reviewer) => reviewer.github_login).join(' and ')}. Prescreen decisions should only be made from reviewer branches.`;
});

// Decision tracking
const decidedCount = computed(
  () => activeQueue.value.filter((r) => r._decision !== 'undecided').length,
);

// Every record in the edit queue is decided, so there is nothing beyond it.
const overallTotal = computed(() =>
  isEditMode.value ? editQueue.value.length : decidedCount.value + totalCount.value,
);

const includedCount = computed(
  () => activeQueue.value.filter((r) => r._decision === 'included').length,
);

const excludedCount = computed(
  () => activeQueue.value.filter((r) => r._decision === 'excluded').length,
);

const isCurrentDecided = computed(() => currentRecord.value !== null && currentRecord.value._decision !== 'undecided');

/** Why the current record was excluded before the prescreen (in preparation,
 * or by a scope rule), or null. Such an exclusion is not the reviewer's to
 * flip: the backend refuses to include the record, as it may have left the
 * pipeline unprepared and not deduplicated. */
const currentLockedExclusion = computed(() => {
  const record = currentRecord.value;
  if (!record || record._decision !== 'excluded') return null;
  return record.prescreen_exclusion || null;
});

// In managed-review mode, abstracts were pre-fetched on dev before the task
// was launched, so the reviewer branch should never re-fetch. Re-fetching
// would write non-task metadata (abstract/journal/etc.) to the reviewer
// branch and block reconciliation.
const skipEnrichment = computed(() => props.embedded);

// Completion detection from the shared status derivation (for when user
// navigates back after finishing)
const statusCounts = computed(() => projects.currentStatus?.currently ?? null);
const isPrescreenComplete = computed(() => {
  // Local flag set immediately when the last decision is made — no refresh needed
  if (allDecisionsMade.value) return true;
  // Stopping ends the round as the end of the queue does.
  if (isStopped.value) return true;
  return isReviewStepComplete(projects.payloadSteps?.prescreen);
});

const showCompletion = computed(
  () => !isEditMode.value && !isLoading.value && queue.value.length === 0 && isPrescreenComplete.value,
);

// The prescreen exclusions nobody made: records left unread when the
// reviewers stopped under ASReview's stopping rule. PRISMA 2020 reports them
// apart ("records marked as ineligible by automation tools").
const automationReport = ref<GetPrescreenAutomationReportResponse | null>(null);
const automationMethods = computed(
  () => automationReport.value?.methods?.map(describeAutomationMethod) ?? [],
);

async function loadAutomationReport() {
  if (!projects.currentProjectId || !backend.isRunning) return;
  const guard = projectData.snapshot();
  try {
    const response = await backend.call('get_prescreen_automation_report', {
      project_id: projects.currentProjectId,
    });
    if (guard.isCurrent()) automationReport.value = response;
  } catch {
    // A detail of the counts: without it the page shows them as before.
    if (guard.isCurrent()) automationReport.value = null;
  }
}

// Read again whenever the counts change: a revised decision can take a
// record out of the "not screened" exclusions.
watch(
  [showCompletion, () => statusCounts.value?.rev_prescreen_excluded],
  ([show]) => {
    if (show) void loadAutomationReport();
  },
  { immediate: true },
);

// Check if current record is ready to display (has abstract or enrichment complete/failed)
const isCurrentRecordReady = computed(() => {
  const record = currentRecord.value;
  if (!record) return false;
  return (
    record.abstract ||
    record._enrichmentStatus === 'complete' ||
    record._enrichmentStatus === 'failed' ||
    !record.can_enrich
  );
});

// Check if next record is ready
const isNextRecordReady = computed(() => {
  const nextRecord = activeQueue.value[currentIndex.value + 1];
  if (!nextRecord) return true;
  return (
    nextRecord.abstract ||
    nextRecord._enrichmentStatus === 'complete' ||
    nextRecord._enrichmentStatus === 'failed' ||
    !nextRecord.can_enrich
  );
});

// --- Data loading ---

function initialEnrichmentStatus(record: PrescreenQueueRecord): EnrichmentStatus {
  if (record.abstract) return 'complete';
  if (skipEnrichment.value) return 'failed';
  return record.can_enrich ? 'pending' : 'complete';
}

/** A loaded record by id, in either queue — enrichment results can land after
 * the walkthrough has switched between reviewing and editing. */
function findLoadedRecord(recordId: string): EnrichedRecord | undefined {
  return (
    queue.value.find((r) => r.id === recordId) ??
    editQueue.value.find((r) => r.id === recordId)
  );
}

function decisionStateOf(record: PrescreenQueueRecord): DecisionState {
  if (!record.decision) return 'undecided';
  return record.decision === 'include' ? 'included' : 'excluded';
}

async function loadQueue() {
  if (!projects.currentProjectId || !backend.isRunning) return;

  isLoading.value = true;
  loadError.value = null;
  const guard = projectData.snapshot();
  try {
    // Let queued writes land: a revision still on its way to the backend would
    // come back as the decision it replaces.
    await decisionChain;
    if (!guard.isCurrent()) return;
    const response = await backend.call('get_prescreen_queue', {
      project_id: projects.currentProjectId,
      limit: QUEUE_LIMIT,
      task_id: managedTask.value?.id,
      // A managed task is the round: decisions from an earlier visit belong on
      // the map too. Without one, decided records are every past round's.
      include_decided: managedTask.value != null,
    });
    // Project/branch switch mid-flight: this response belongs to the old
    // context — never paint it into the new view.
    if (!guard.isCurrent()) return;
    if (response.success) {
      // This visit's decisions win over the response, which a decision made
      // while it was loading can predate.
      const history = decisionHistory.value;
      const decidedHere = new Map(history.map((r) => [r.id, r]));
      const loaded: EnrichedRecord[] = response.records.map(
        (record) =>
          decidedHere.get(record.id) ?? {
            ...record,
            _enrichmentStatus: initialEnrichmentStatus(record),
            _decision: decisionStateOf(record),
          },
      );
      // Without a task the response holds no decided records: prepend this
      // visit's so the user can navigate back.
      const loadedIds = new Set(loaded.map((r) => r.id));
      const records = [...history.filter((r) => !loadedIds.has(r.id)), ...loaded];
      const firstUndecided = records.findIndex((r) => r._decision === 'undecided');
      const undecidedCount = records.filter((r) => r._decision === 'undecided').length;
      ranking.value = response.ranking ?? null;
      // A reviewer who stopped is through with the round, as at the end of
      // the queue: the completion screen, unless they chose to screen on.
      isStopped.value =
        response.ranking?.stopped === true && !screeningOnAfterStop.value && undecidedCount > 0;
      notScreenedCount.value = isStopped.value ? undecidedCount : 0;
      // Nothing left to decide: an empty queue shows the completion screen.
      queue.value = firstUndecided === -1 || isStopped.value ? [] : records;
      totalCount.value = undecidedCount;
      currentIndex.value = Math.max(0, firstUndecided);

      // Start background enrichment for first batch
      startBackgroundEnrichment();
    }
  } catch (err) {
    if (guard.isCurrent()) {
      loadError.value = err instanceof Error ? err.message : 'Unknown error';
    }
  } finally {
    isLoading.value = false;
  }
}

async function startBackgroundEnrichment() {
  if (skipEnrichment.value) return;
  // Cancel any previous enrichment loop
  if (enrichmentAbortController) {
    enrichmentAbortController.abort();
  }
  enrichmentAbortController = new AbortController();
  const signal = enrichmentAbortController.signal;

  isEnrichmentRunning = true;
  enrichmentStoppedOnError = false;
  try {
    await runBackgroundEnrichment(signal);
  } finally {
    if (enrichmentAbortController?.signal === signal) isEnrichmentRunning = false;
  }
}

/** Pending records in the window ahead of the current one, a batch of them. */
function nextEnrichmentBatch(): string[] {
  const start = Math.max(0, currentIndex.value);
  return activeQueue.value
    .slice(start, start + ENRICHMENT_LOOKAHEAD)
    .filter((r) => r._enrichmentStatus === 'pending')
    .slice(0, PREFETCH_BATCH_SIZE)
    .map((r) => r.id);
}

async function runBackgroundEnrichment(signal: AbortSignal) {
  while (!signal.aborted) {
    const recordsToEnrich = nextEnrichmentBatch();

    if (recordsToEnrich.length === 0) break;

    recordsToEnrich.forEach((id) => {
      const record = findLoadedRecord(id);
      if (record) record._enrichmentStatus = 'loading';
    });

    try {
      const response = await backend.call('batch_enrich_records', {
        project_id: projects.currentProjectId!,
        record_ids: recordsToEnrich,
      });

      if (signal.aborted) break;

      if (response.success) {
        for (const result of response.records) {
          const queueRecord = findLoadedRecord(result.id);
          const enriched = result.record;
          if (queueRecord && enriched) {
            queueRecord.abstract = enriched.abstract;
            queueRecord.can_enrich = false;
            queueRecord._enrichmentStatus = result.success ? 'complete' : 'failed';
          } else if (queueRecord) {
            queueRecord._enrichmentStatus = 'failed';
          }
        }
      }
    } catch (err) {
      if (signal.aborted) break;
      console.error('Background enrichment batch failed:', err);
      recordsToEnrich.forEach((id) => {
        const record = findLoadedRecord(id);
        if (record && record._enrichmentStatus === 'loading') {
          record._enrichmentStatus = 'failed';
        }
      });
      enrichmentStoppedOnError = true;
      break; // Stop loop on error to avoid hammering a failing API
    }
  }
}

async function enrichSingleRecord(recordId: string) {
  const record = findLoadedRecord(recordId);
  if (!record || record._enrichmentStatus !== 'pending') return;
  if (skipEnrichment.value) {
    record._enrichmentStatus = 'failed';
    return;
  }

  record._enrichmentStatus = 'loading';

  try {
    const response = await backend.call('enrich_record_metadata', {
      project_id: projects.currentProjectId!,
      record_id: recordId,
    });

    if (response.success && response.record) {
      record.abstract = response.record.abstract;
      record.can_enrich = false;
      record._enrichmentStatus = 'complete';
    } else {
      record._enrichmentStatus = 'failed';
    }
  } catch (err) {
    console.error(`Failed to enrich record ${recordId}:`, err);
    record._enrichmentStatus = 'failed';
  }
}

// A record the reviewer has seen keeps its place when the ranking changes.
watch(
  () => (isEditMode.value ? null : currentRecord.value?.id ?? null),
  (id) => {
    if (id) shownIds.add(id);
  },
  { immediate: true },
);

/** Go to a record. In a ranked queue, a record reached by a jump (the map or
 * the search) is brought forward to where the unseen records start, so that
 * after it is decided the walkthrough carries on with the best-ranked one. */
function goToQueueIndex(index: number) {
  const target = activeQueue.value[index];
  if (
    isRanked.value &&
    !isEditMode.value &&
    target &&
    target._decision === 'undecided' &&
    !shownIds.has(target.id)
  ) {
    const firstUnseen = queue.value.findIndex(
      (r) => r._decision === 'undecided' && !shownIds.has(r.id),
    );
    if (firstUnseen !== -1 && firstUnseen < index) {
      const records = [...queue.value];
      const [moved] = records.splice(index, 1);
      records.splice(firstUnseen, 0, moved);
      queue.value = records;
      index = firstUnseen;
    }
  }
  goToRecord(index);
}

function openFindRelevant() {
  isFindingRelevant.value = true;
  isJumpOpen.value = true;
}

watch(isJumpOpen, (open) => {
  if (!open) isFindingRelevant.value = false;
});

/** The ranking state as it will be once a first decision lands, so the
 * stopping progress moves with the click rather than a re-rank later. */
function applyDecisionToRanking(decision: 'include' | 'exclude') {
  const state = ranking.value;
  if (!state) return;
  const relevant = state.relevant_count + (decision === 'include' ? 1 : 0);
  const irrelevant = state.irrelevant_count + (decision === 'exclude' ? 1 : 0);
  const consecutive = decision === 'include' ? 0 : state.stopping.consecutive_irrelevant + 1;
  ranking.value = {
    ...state,
    relevant_count: relevant,
    irrelevant_count: irrelevant,
    phase: relevant > 0 && irrelevant > 0 ? 'active' : 'random',
    // Deciding a record the reviewer had not read undoes a stop.
    stopped: false,
    stopping: {
      ...state.stopping,
      consecutive_irrelevant: consecutive,
      fired: consecutive >= state.stopping.n,
    },
  };
}

/** Reorder the records not yet shown by a new ranking. */
function applyRanking(response: GetPrescreenQueueResponse) {
  ranking.value = response.ranking ?? null;
  const current = currentRecord.value;
  const loaded = new Map(queue.value.map((r) => [r.id, r]));
  const kept = queue.value.filter((r) => r._decision !== 'undecided' || shownIds.has(r.id));
  const keptIds = new Set(kept.map((r) => r.id));
  const ranked: EnrichedRecord[] = [];
  for (const record of response.records) {
    if (keptIds.has(record.id) || record.decision) continue;
    const existing = loaded.get(record.id);
    if (existing) {
      existing.rank = record.rank;
      ranked.push(existing);
    } else {
      ranked.push({
        ...record,
        _enrichmentStatus: initialEnrichmentStatus(record),
        _decision: 'undecided',
      });
    }
  }
  // Anything the response left out stays, after the ranked records.
  const rankedIds = new Set(ranked.map((r) => r.id));
  const rest = queue.value.filter((r) => !keptIds.has(r.id) && !rankedIds.has(r.id));
  queue.value = [...kept, ...ranked, ...rest];
  if (current) {
    const index = queue.value.findIndex((r) => r.id === current.id);
    if (index !== -1) currentIndex.value = index;
  }
}

/** Ask for the ranking again once the decisions have landed. A decision made
 * meanwhile makes this one stale: its own flush asks again. */
async function rerankQueue(guard: { isCurrent: () => boolean }) {
  if (!isRanked.value || isEditMode.value || isStopped.value) return;
  if (pendingWrites > 0 || queue.value.length === 0 || !projects.currentProjectId) return;
  try {
    const response = await backend.call('get_prescreen_queue', {
      project_id: projects.currentProjectId,
      limit: QUEUE_LIMIT,
      task_id: managedTask.value?.id,
      include_decided: true,
    });
    if (!guard.isCurrent() || pendingWrites > 0 || isEditMode.value) return;
    if (queue.value.length === 0 || isStopped.value) return;
    applyRanking(response);
  } catch (err) {
    // The order is a convenience: the walkthrough carries on in the last one.
    console.error('Re-ranking the prescreen queue failed:', err);
  }
}

// Watch for index changes to prefetch next record
watch(currentIndex, async (newIndex) => {
  // The window moves with the current record: top it up with what came into
  // view.
  if (!isEnrichmentRunning && !enrichmentStoppedOnError) startBackgroundEnrichment();

  const nextRecord = activeQueue.value[newIndex + 1];
  if (nextRecord && nextRecord._enrichmentStatus === 'pending') {
    await enrichSingleRecord(nextRecord.id);
  }

  const current = activeQueue.value[newIndex];
  if (current && current._enrichmentStatus === 'pending') {
    await enrichSingleRecord(current.id);
  }
});

// --- Decision persistence ---------------------------------------------------
//
// Advancing to the next record does not wait for the backend. The RPC pipe is
// strictly serial (one Python request at a time, behind the main-process git
// mutex), and a decision drags a refresh tail behind it — so awaiting the
// round trip put 1-3s between the click and the next abstract even on an
// eight-record queue. The decision is applied to the local queue and the
// walkthrough advances immediately; the write is flushed on a background
// chain that preserves click order.
//
// The user reads the next abstract while that happens, which is the budget
// this trades against. Two things still wait for the backend: the last
// decision of a queue (the completion screen shows server-side counts) and
// any failure, which rolls the record back to undecided.

/** Serializes the background writes so decisions reach the backend in order. */
let decisionChain: Promise<void> = Promise.resolve();
/** Remaining count from the most recent successful `prescreen_record`. */
let lastRemainingCount: number | null = null;
/** Writes queued or in flight. The server's `remaining_count` describes the
 * tree as of *that* write, so adopting it while later decisions are still
 * queued would bounce the "remaining" badge back up; the optimistic count is
 * the accurate one until the chain drains. */
let pendingWrites = 0;

/** Resolves true when the decision reached the backend, false when it was
 * rolled back. Never rejects — the chain must survive a failed write. */
function flushDecision(
  record: EnrichedRecord,
  decision: 'include' | 'exclude',
  guard: { isCurrent: () => boolean },
): Promise<boolean> {
  const projectId = projects.currentProjectId!;
  const taskId = managedTask.value?.id;
  pendingWrites += 1;
  const run = decisionChain.then(async () => {
    try {
      // The project or branch moved on while this write was queued: the record
      // it names belongs to a tree that is no longer on screen.
      if (!guard.isCurrent()) return false;
      const response = await backend.call('prescreen_record', {
        project_id: projectId,
        record_id: record.id,
        decision,
        task_id: taskId,
        // The rank the reviewer was shown, for the screening log.
        ...(record.rank != null ? { rank: record.rank } : {}),
      });
      if (response.success) {
        lastRemainingCount = response.remaining_count;
        if (guard.isCurrent() && pendingWrites === 1) {
          totalCount.value = response.remaining_count;
        }
        return true;
      }
      revertDecision(record, guard);
      return false;
    } catch (err) {
      revertDecision(record, guard);
      notifications.error(
        'Decision failed',
        err instanceof Error ? err.message : 'Unknown error',
      );
      return false;
    } finally {
      pendingWrites -= 1;
    }
  });
  decisionChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Put an optimistically-applied decision back to undecided after a failure. */
function revertDecision(record: EnrichedRecord, guard: { isCurrent: () => boolean }) {
  if (!guard.isCurrent()) return;
  const queued = queue.value.find((r) => r.id === record.id);
  if (queued) queued._decision = 'undecided';
  const historyIndex = decisionHistory.value.findIndex((r) => r.id === record.id);
  if (historyIndex !== -1) decisionHistory.value.splice(historyIndex, 1);
  totalCount.value += 1;
  allDecisionsMade.value = false;
}

async function makeDecision(decision: 'include' | 'exclude') {
  if (!currentRecord.value || !projects.currentProjectId || isFinishing.value) return;
  if (isReadOnly.value) return;
  if (isCurrentDecided.value) return;
  // Debounce: prevent duplicate calls from simultaneous keyboard + click events
  const now = Date.now();
  if (now - lastDecisionTime.value < 500) return;
  lastDecisionTime.value = now;

  const record = currentRecord.value;
  const guard = projectData.snapshot();

  // Optimistic: the UI moves now, the write catches up.
  record._decision = decision === 'include' ? 'included' : 'excluded';
  decisionHistory.value.push({ ...record });
  totalCount.value = Math.max(0, totalCount.value - 1);
  applyDecisionToRanking(decision);

  const flushed = flushDecision(record, decision, guard);

  if (nextUndecidedIndex.value !== -1) {
    currentIndex.value = nextUndecidedIndex.value;
    if (isRanked.value) void flushed.then(() => rerankQueue(guard));
    return;
  }

  // Last record in the queue: from here the screen depends on backend facts
  // (did records arrive since the queue loaded? what are the final counts?),
  // so this is the one decision the user waits on.
  isFinishing.value = true;
  try {
    // The write failed and rolled back — stay on the record.
    if (!(await flushed)) return;
    if (!guard.isCurrent()) return;
    if ((lastRemainingCount ?? 0) > 0) {
      await loadQueue();
    } else {
      // Queue exhausted — flush the seam immediately so the completion
      // screen renders fresh counts (the debounced write refresh would
      // land a beat too late).
      // Completion flag first: with the queue emptied and the flag still
      // false, the page would say "No records to prescreen" for the length
      // of the refresh.
      allDecisionsMade.value = true;
      queue.value = [];
      isRefreshingFinalCounts.value = true;
      try {
        await projectData.refreshNow();
      } finally {
        isRefreshingFinalCounts.value = false;
      }
    }
  } finally {
    isFinishing.value = false;
  }
}

/** Decision buttons and arrow keys: decide an undecided record, or revise a
 * decided one, whether it was reached by jumping back or in edit mode. */
function decide(decision: 'include' | 'exclude') {
  // Read-only: the buttons are disabled, so the arrow keys must not write either.
  if (isReadOnly.value) return;
  if (!currentRecord.value || !isCurrentRecordReady.value) return;
  // The buttons are replaced by the "Excluded" indicator: no arrow key either.
  if (currentLockedExclusion.value) return;
  if (isCurrentDecided.value) reviseDecision(decision);
  else makeDecision(decision);
}

// --- Edit mode functions ---

async function enterEditMode() {
  if (!projects.currentProjectId || !backend.isRunning) return;
  reviewIndexBeforeEdit = currentIndex.value;
  isEditMode.value = true;
  editQueue.value = [];
  currentIndex.value = 0;
  await loadEditQueue();
}

async function loadEditQueue() {
  if (!projects.currentProjectId || !backend.isRunning) return;
  isLoadingEditQueue.value = true;
  const guard = projectData.snapshot();
  try {
    const response = await backend.call('get_prescreen_queue', {
      project_id: projects.currentProjectId,
      limit: QUEUE_LIMIT,
      task_id: managedTask.value?.id,
      decided: true,
    });
    if (!guard.isCurrent() || !isEditMode.value) return;
    editQueue.value = response.records.map((record) => ({
      ...record,
      _enrichmentStatus: initialEnrichmentStatus(record),
      _decision: decisionStateOf(record),
    }));
    currentIndex.value = 0;
    startBackgroundEnrichment();
  } catch (err) {
    notifications.error(
      'Failed to load decisions',
      err instanceof Error ? err.message : 'Unknown error',
    );
    if (guard.isCurrent()) await exitEditMode();
  } finally {
    isLoadingEditQueue.value = false;
  }
}

/** Change the decision on the current record and move on, as reviewing does.
 * Optimistic, on the same ordered write chain as first decisions. */
function reviseDecision(decision: 'include' | 'exclude') {
  const record = currentRecord.value;
  if (!record || !projects.currentProjectId || isReadOnly.value) return;
  // Debounce: prevent duplicate calls from simultaneous keyboard + click events
  const now = Date.now();
  if (now - lastDecisionTime.value < 500) return;
  lastDecisionTime.value = now;

  const target: DecisionState = decision === 'include' ? 'included' : 'excluded';
  const previous = record._decision;
  if (previous !== target) {
    setRecordDecision(record, target);
    flushRevision(record, decision, previous, projectData.snapshot());
  }
  nextRecord();
}

/** Set a decided record's decision, and keep the review walkthrough's history
 * copy of it in step: a later queue load merges that history in. */
function setRecordDecision(record: EnrichedRecord, decision: DecisionState) {
  record._decision = decision;
  const historic = decisionHistory.value.find((r) => r.id === record.id);
  if (historic) historic._decision = decision;
}

function flushRevision(
  record: EnrichedRecord,
  decision: 'include' | 'exclude',
  previous: DecisionState,
  guard: { isCurrent: () => boolean },
) {
  const projectId = projects.currentProjectId!;
  const applied: DecisionState = decision === 'include' ? 'included' : 'excluded';
  const rollBack = (message: string) => {
    if (guard.isCurrent() && record._decision === applied) setRecordDecision(record, previous);
    notifications.error('Decision change failed', message);
  };
  const run = decisionChain.then(async () => {
    if (!guard.isCurrent()) return;
    try {
      const response = await backend.call('update_prescreen_decisions', {
        project_id: projectId,
        changes: [{ record_id: record.id, decision }],
      });
      const skipped = response.skipped.find((s) => s.record_id === record.id);
      if (skipped) rollBack(`${record.id}: ${skipped.reason}`);
    } catch (err) {
      rollBack(err instanceof Error ? err.message : 'Unknown error');
    }
  });
  // A revised label changes the model and the stopping rule's count.
  if (isRanked.value) void run.then(() => rerankQueue(guard));
  decisionChain = run.then(
    () => undefined,
    () => undefined,
  );
}

async function exitEditMode() {
  // Carry revised decisions back into the review walkthrough's own copies.
  const revised = new Map(editQueue.value.map((r) => [r.id, r._decision]));
  for (const r of [...queue.value, ...decisionHistory.value]) {
    const decision = revised.get(r.id);
    if (decision) r._decision = decision;
  }
  isEditMode.value = false;
  editQueue.value = [];
  currentIndex.value = Math.min(reviewIndexBeforeEdit, Math.max(0, queue.value.length - 1));
  // The completion screen reads server-side counts: refresh once the
  // revisions have landed.
  await decisionChain;
  await projectData.refreshNow();
  if (isRanked.value) await rerankQueue(projectData.snapshot());
}

// --- Stopping (ASReview) -----------------------------------------------------

/** Stop screening: what is left unread counts as not screened. Before the
 * stopping rule fires, the stop is early (the reviewer was warned). The stop
 * is staged like a decision and saved with them. */
async function stopScreening() {
  const taskId = managedTask.value?.id;
  if (!projects.currentProjectId || !taskId || isStopping.value || isReadOnly.value) return;
  isStopping.value = true;
  const guard = projectData.snapshot();
  try {
    // The rule is checked against the decisions on disk: let them land.
    await decisionChain;
    if (!guard.isCurrent()) return;
    const response = await backend.call('stop_prescreen', {
      project_id: projects.currentProjectId,
      task_id: taskId,
      early: !ruleFired.value,
    });
    if (!guard.isCurrent()) return;
    isStopConfirmOpen.value = false;
    notScreenedCount.value = response.not_screened_count;
    isStopped.value = true;
    screeningOnAfterStop.value = false;
    if (ranking.value) {
      ranking.value = { ...ranking.value, stopped: true, stopped_early: !response.rule_fired };
    }
    queue.value = [];
    isRefreshingFinalCounts.value = true;
    try {
      await projectData.refreshNow();
    } finally {
      isRefreshingFinalCounts.value = false;
    }
  } catch (err) {
    notifications.error(
      'Could not stop screening',
      err instanceof Error ? err.message : 'Unknown error',
    );
  } finally {
    isStopping.value = false;
  }
}

/** After a stop: show the unread records again. Deciding one undoes the stop. */
async function screenOn() {
  screeningOnAfterStop.value = true;
  isStopped.value = false;
  await loadQueue();
}


/**
 * Arrange branch access and load the queue.
 *
 * `isArrangingAccess` exists because `ensureManagedTaskAccess` can *cause* a
 * full invalidation: checking out the reviewer branch replaces the working
 * tree, which fires `project-data-changed` with `full: true`, whose handler
 * is this same function. Without the guard, entering prescreen ran the whole
 * sequence twice — access probe, branch checkout, queue load — on a serial
 * pipe, for no new information.
 */
let isArrangingAccess = false;

// A full invalidation that arrives mid-pass is remembered, not dropped: the
// pass's own queue load is discarded by the request-epoch guard, which would
// leave the queue empty until the user navigated away.
let rerunRequested = false;

function resetWalkthroughState(): void {
  decisionHistory.value = [];
  allDecisionsMade.value = false;
  isEditMode.value = false;
  editQueue.value = [];
  ranking.value = null;
  isStopped.value = false;
  notScreenedCount.value = 0;
  screeningOnAfterStop.value = false;
  shownIds = new Set();
}

async function arrangeAccessAndLoad(): Promise<void> {
  if (isArrangingAccess) return;
  isArrangingAccess = true;
  try {
    do {
      if (rerunRequested) resetWalkthroughState();
      rerunRequested = false;
      const canLoadQueue = await ensureManagedTaskAccess();
      if (canLoadQueue) {
        await loadQueue();
      } else {
        queue.value = [];
        totalCount.value = 0;
      }
    } while (rerunRequested);
  } finally {
    isArrangingAccess = false;
  }
}

// Full invalidations (pull, reset, merge, backend restart) replace the
// working tree — discard walkthrough state and rebuild the queue. Regular
// write events are ignored: the in-progress queue is self-managed and store
// counts refresh through the seam.
useProjectDataChanged(async (event) => {
  if (!event.full) return;
  // A branch switch invalidates through this same seam. When someone else is
  // driving it — the workflow stepper heading for reconcile, the router guard
  // leaving a reviewer branch — re-running the access check here would switch
  // straight back and fight them for the branch.
  if (git.isSwitchingBranch) return;
  // …and when *we* are driving it, the pass already underway will load the
  // queue; re-entering here would do the whole sequence a second time. A
  // genuinely separate invalidation (a pull) is run after that pass instead.
  if (isArrangingAccess) {
    rerunRequested = true;
    return;
  }
  resetWalkthroughState();
  await arrangeAccessAndLoad();
});

onMounted(async () => {
  window.addEventListener('keydown', onJumpShortcut);
  try {
    await arrangeAccessAndLoad();
  } finally {
    await git.refreshStatus();
    isPageReady.value = true;
  }
});

onUnmounted(() => {
  window.removeEventListener('keydown', onJumpShortcut);
  if (enrichmentAbortController) {
    enrichmentAbortController.abort();
  }
});

</script>

<template>
  <div class="h-full flex flex-col" :class="embedded ? '' : 'p-6'" data-testid="prescreen-page">
    <div
      v-if="accessState === 'switching'"
      class="mb-4 rounded-lg border border-primary/20 bg-primary/5 px-4 py-3 text-sm"
    >
      <div class="flex items-center gap-2">
        <Loader2 class="h-3.5 w-3.5 animate-spin" />
        <span class="text-muted-foreground">Setting up your review queue...</span>
      </div>
    </div>
    <EmptyState
      v-if="isManagedAccessBlocked"
      :icon="Filter"
      :title="managedAccessTitle"
      :description="managedAccessDescription"
    >
      <template #action>
        <Button
          size="sm"
          variant="outline"
          :disabled="accessState === 'loading' || accessState === 'switching'"
          data-testid="managed-access-retry"
          @click="arrangeAccessAndLoad"
        >
          Retry
        </Button>
      </template>
    </EmptyState>
    <div
      v-else-if="!isPageReady"
      class="flex-1 flex items-center justify-center"
      data-testid="prescreen-loading"
    >
      <Loader2 class="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
    <template v-else>
    <!-- Title row: only standalone (the workflow shell carries the title) -->
    <template v-if="!embedded">
      <div class="flex items-center gap-2 mb-3">
        <Filter class="h-5 w-5 text-muted-foreground" />
        <h2 class="text-xl font-semibold" data-testid="prescreen-title">Prescreen</h2>
      </div>
      <Separator class="mb-3" />
    </template>

    <!-- Edit mode: loading / nothing decided yet. With records it is the
         screening interface below. -->
    <div
      v-if="isEditMode && isLoadingEditQueue"
      class="flex-1 flex items-center justify-center"
      data-testid="prescreen-edit-loading"
    >
      <Loader2 class="h-6 w-6 animate-spin text-muted-foreground" />
    </div>

    <EmptyState
      v-else-if="isEditMode && editQueue.length === 0"
      :icon="Pencil"
      title="No decisions to edit"
      description="Records you include or exclude in prescreen appear here."
    >
      <template #action>
        <Button size="sm" data-testid="prescreen-edit-done-btn" @click="exitEditMode">
          <Check class="h-4 w-4 mr-1.5" />
          Done
        </Button>
      </template>
    </EmptyState>

    <!-- Completion state -->
    <div
      v-else-if="showCompletion"
      class="flex-1 flex flex-col items-center justify-center text-center"
      data-testid="prescreen-complete"
    >
      <div class="rounded-full bg-green-600/15 p-4 mb-4">
        <CircleCheck class="h-8 w-8 text-green-500" />
      </div>
      <template v-if="isStopped">
        <h3 class="text-lg font-medium mb-1" data-testid="prescreen-stopped-title">Screening stopped</h3>
        <p class="text-sm text-muted-foreground mb-6 max-w-md" data-testid="prescreen-stopped-text">
          {{ stoppedEarly
            ? 'You stopped before the stopping rule fired.'
            : 'You stopped when the stopping rule fired.' }}
          {{ notScreenedCount }} record{{ notScreenedCount === 1 ? ' was' : 's were' }} left unread.
          {{ solo
            ? 'Finishing the prescreen excludes them as not screened.'
            : 'They count as excluded unless the other reviewer includes them.' }}
        </p>
      </template>
      <template v-else>
        <h3 class="text-lg font-medium mb-1">Prescreening complete</h3>
        <p class="text-sm text-muted-foreground mb-6">
          All records have been reviewed.
        </p>
      </template>

      <div
        v-if="isRefreshingFinalCounts"
        class="flex items-center gap-2 h-14 text-sm text-muted-foreground"
        data-testid="prescreen-complete-counting"
      >
        <Loader2 class="h-4 w-4 animate-spin" />
        Counting decisions…
      </div>
      <div v-else class="flex items-center gap-6">
        <div class="flex flex-col items-center gap-1">
          <span
            class="text-2xl font-semibold text-green-500"
            data-testid="prescreen-complete-included"
          >
            {{ statusCounts?.rev_prescreen_included ?? 0 }}
          </span>
          <span class="text-xs text-muted-foreground flex items-center gap-1">
            <Check class="h-3 w-3" /> Included
          </span>
        </div>
        <Separator orientation="vertical" class="h-10" />
        <div class="flex flex-col items-center gap-1">
          <span
            class="text-2xl font-semibold text-red-400"
            data-testid="prescreen-complete-excluded"
          >
            {{ statusCounts?.rev_prescreen_excluded ?? 0 }}
          </span>
          <span class="text-xs text-muted-foreground flex items-center gap-1">
            <X class="h-3 w-3" /> Excluded
          </span>
        </div>
        <Separator orientation="vertical" class="h-10" />
        <div class="flex flex-col items-center gap-1">
          <span class="text-2xl font-semibold" data-testid="prescreen-complete-total">
            {{
              (statusCounts?.rev_prescreen_included ?? 0) +
              (statusCounts?.rev_prescreen_excluded ?? 0)
            }}
          </span>
          <span class="text-xs text-muted-foreground">Total reviewed</span>
        </div>
        <template v-if="isStopped">
          <Separator orientation="vertical" class="h-10" />
          <div class="flex flex-col items-center gap-1">
            <span
              class="text-2xl font-semibold text-muted-foreground"
              data-testid="prescreen-complete-unread"
            >
              {{ notScreenedCount }}
            </span>
            <span class="text-xs text-muted-foreground">Not screened</span>
          </div>
        </template>
      </div>

      <div
        v-if="!isRefreshingFinalCounts && automationReport && automationReport.not_screened_count > 0"
        class="mt-5 max-w-md space-y-1.5 text-xs text-muted-foreground"
        data-testid="prescreen-complete-not-screened"
      >
        <p>
          Of the {{ automationReport.excluded_count }} excluded,
          <span class="text-foreground font-medium" data-testid="prescreen-complete-not-screened-count">{{
            automationReport.not_screened_count
          }}</span>
          {{ automationReport.not_screened_count === 1 ? 'was' : 'were' }} never screened: the
          reviewers stopped under ASReview's stopping rule before reading
          {{ automationReport.not_screened_count === 1 ? 'it' : 'them' }}. The other
          <span data-testid="prescreen-complete-decided-count">{{
            automationReport.excluded_count - automationReport.not_screened_count
          }}</span>
          {{ automationReport.excluded_count - automationReport.not_screened_count === 1 ? 'was' : 'were' }}
          excluded by a decision.
        </p>
        <p data-testid="prescreen-complete-automation-method">
          Report the never-screened records in PRISMA as marked ineligible by automation tools.
          Method: {{ automationMethods.join('; ') }}.
        </p>
      </div>

      <p
        v-if="git.hasRemote && hasUnsavedWork && !showFinishCta"
        class="text-xs text-amber-500 mt-5"
        data-testid="prescreen-unsaved-hint"
      >
        Your decisions are saved on this device. Push them to the remote so
        collaborators can see your work.
      </p>

      <div class="flex flex-col items-center gap-3 mt-6">
        <Button
          v-if="showFinishCta"
          size="lg"
          class="min-w-56"
          :disabled="finishing || isReadOnly"
          data-testid="prescreen-finish-solo-btn"
          @click="emit('navigateReconcile')"
        >
          <Loader2 v-if="finishing" class="h-4 w-4 mr-1.5 animate-spin" />
          {{ finishing ? 'Applying your decisions…' : 'Finish prescreen' }}
          <ArrowRight v-if="!finishing" class="h-4 w-4 ml-1.5" />
        </Button>
        <Button
          v-else-if="embedded && !solo && canNavigateToReconcile"
          size="lg"
          class="min-w-56"
          data-testid="prescreen-continue-reconcile-btn"
          @click="emit('navigateReconcile')"
        >
          Continue to Reconciliation
          <ArrowRight class="h-4 w-4 ml-1.5" />
        </Button>
        <div class="flex items-center gap-3">
          <Button
            v-if="git.hasRemote && hasUnsavedWork && !showFinishCta"
            size="sm"
            :disabled="isSavingToRemote"
            data-testid="prescreen-save-to-remote"
            @click="saveToRemote"
          >
            {{ isSavingToRemote ? 'Saving...' : 'Save to remote' }}
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="prescreen-edit-decisions-btn"
            :disabled="isReadOnly || finishing"
            @click="enterEditMode"
          >
            <Pencil class="h-4 w-4 mr-1.5" />
            Edit Decisions
          </Button>
          <Button
            v-if="isStopped"
            variant="outline"
            size="sm"
            data-testid="prescreen-screen-on-btn"
            :disabled="isReadOnly || finishing"
            title="Show the unread records again. Deciding one of them undoes the stop."
            @click="screenOn"
          >
            Screen more records
          </Button>
        </div>
      </div>
    </div>

    <!-- Load failure: retry UI, distinguishable from an empty queue -->
    <LoadErrorState
      v-else-if="!isEditMode && !isLoading && loadError"
      title="Failed to load prescreen queue"
      :message="loadError"
      test-id="prescreen-load-error"
      @retry="loadQueue"
    />

    <!-- Empty state (no records available yet) -->
    <EmptyState
      v-else-if="!isEditMode && !isLoading && queue.length === 0"
      :icon="Filter"
      title="No records to prescreen"
      description="There are no records ready for prescreening yet. Run search & preprocessing first."
    />

    <!-- Screening interface -->
    <div v-else class="flex-1 flex flex-col min-h-0">
      <!-- First visit on a machine without the ASReview feature cache -->
      <div
        v-if="isLoading && backend.rankingFeatureProgress"
        class="mb-3 flex items-center gap-2 text-sm text-muted-foreground"
        data-testid="prescreen-ranking-building"
      >
        <Loader2 class="h-4 w-4 animate-spin" />
        {{ backend.rankingFeatureProgress.message }}…
      </div>
      <!-- Progress row: queue map, counts and jump in one line. Bars are
           binned, so the node count is bounded by width. -->
      <div class="@container mb-3 flex flex-wrap items-start gap-x-3 gap-y-2">
        <QueueMap
          class="flex-1 min-w-[12rem]"
          :items="activeQueue.map((r) => ({ id: r.id, decision: r._decision }))"
          :current-index="currentIndex"
          :decided-count="decidedCount"
          :total-count="overallTotal"
          test-id-prefix="prescreen"
          @seek="goToQueueIndex"
        />
        <div class="flex items-center gap-2 shrink-0">
          <Badge
            v-if="isEditMode"
            variant="outline"
            class="px-2.5 py-0.5"
            data-testid="prescreen-edit-mode"
          >
            <Pencil class="h-3 w-3 mr-1" />
            Editing decisions
          </Badge>
          <Badge variant="secondary" class="px-2.5 py-0.5" data-testid="prescreen-included-count">
            <Check class="h-3 w-3 mr-1" />
            {{ includedCount }}
          </Badge>
          <Badge variant="outline" class="px-2.5 py-0.5" data-testid="prescreen-excluded-count">
            <X class="h-3 w-3 mr-1" />
            {{ excludedCount }}
          </Badge>
          <Badge
            v-if="!isEditMode"
            variant="secondary"
            class="px-2.5 py-0.5"
            data-testid="prescreen-remaining-count"
          >
            {{ totalCount }} remaining
          </Badge>
          <Button
            variant="outline"
            size="sm"
            data-testid="prescreen-jump-btn"
            title="Jump to record (⌘K)"
            @click="isJumpOpen = true"
          >
            <Search class="h-3.5 w-3.5" />
            <span class="hidden @2xl:inline">Jump to record</span>
            <span class="hidden @2xl:inline ml-1 text-[11px] text-muted-foreground font-normal">&#8984;K</span>
          </Button>
          <Button
            v-if="isEditMode"
            size="sm"
            data-testid="prescreen-edit-done-btn"
            @click="exitEditMode"
          >
            <Check class="h-4 w-4 mr-1.5" />
            Done
          </Button>
        </div>
      </div>

      <!-- ASReview: the order, the random phase and the stopping rule -->
      <div
        v-if="isRanked && ranking && !isEditMode && currentRecord"
        class="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-border px-3 py-2 text-xs"
        data-testid="prescreen-ranking-bar"
      >
        <div
          v-if="isRandomPhase"
          class="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0 flex-1"
          data-testid="prescreen-random-phase"
        >
          <span class="flex items-center gap-1.5 text-muted-foreground">
            <Shuffle class="h-3.5 w-3.5 shrink-0" />
            Random order until you have included one record and excluded one. Then
            ASReview ranks the rest, most likely relevant first.
          </span>
          <Button
            variant="outline"
            size="sm"
            class="h-7 text-xs"
            data-testid="prescreen-find-relevant-btn"
            @click="openFindRelevant"
          >
            <Search class="h-3.5 w-3.5" />
            Find a record you know is relevant
          </Button>
        </div>
        <span
          v-else
          class="flex items-center gap-1.5 text-muted-foreground min-w-0 flex-1"
          data-testid="prescreen-ranked-phase"
        >
          <Sparkles class="h-3.5 w-3.5 shrink-0" />
          Ranked by ASReview: the records most likely to be relevant come first.
        </span>
        <div v-if="stoppingProgress" class="flex items-center gap-2 shrink-0">
          <span
            class="tabular-nums"
            :class="stoppingProgress.fired ? 'text-foreground font-medium' : 'text-muted-foreground'"
            data-testid="prescreen-stopping-progress"
          >
            {{ Math.min(stoppingProgress.consecutive_irrelevant, stoppingProgress.n) }} of {{ stoppingProgress.n }} irrelevant in a row
          </span>
          <Button
            v-if="canStop"
            size="sm"
            :variant="ruleFired ? 'default' : 'outline'"
            :title="ruleFired ? undefined : 'The stopping rule has not fired yet. You can stop anyway.'"
            class="h-7 text-xs"
            :disabled="isReadOnly || isStopping"
            data-testid="prescreen-stop-btn"
            @click="isStopConfirmOpen = true"
          >
            <Hand class="h-3.5 w-3.5" />
            Stop screening
          </Button>
        </div>
      </div>

      <!-- Record Card with side-by-side title + decision and abstract -->
      <RecordCard
        v-if="currentRecord"
        :record="currentRecord"
        :can-prev="currentIndex > 0"
        :can-next="currentIndex < activeQueue.length - 1"
        layout="side-by-side"
        test-id-prefix="prescreen"
        @prev="prevRecord"
        @next="nextRecord"
      >
        <template #aside>
          <DecisionButtons
            :decision="currentRecord._decision"
            :disabled="!isCurrentRecordReady || isReadOnly"
            :is-submitting="isFinishing"
            :show-skip-to-next="!isEditMode && nextUndecidedIndex !== -1"
            :editable="isCurrentDecided && !currentLockedExclusion"
            test-id-prefix="prescreen"
            @decide="decide"
            @skip-to-next="skipToNextUndecided"
          />
          <p
            v-if="currentLockedExclusion"
            class="w-full max-w-xl mx-auto mt-2 text-xs text-muted-foreground text-center"
            data-testid="prescreen-locked-exclusion"
          >
            Excluded before the prescreen ({{ currentLockedExclusion }}). This
            decision cannot be changed here.
          </p>
        </template>
      </RecordCard>
    </div>

    <QueueJumpDialog
      v-model:open="isJumpOpen"
      :items="jumpItems"
      :current-index="currentIndex"
      :placeholder="isFindingRelevant ? 'Search for a record you know is relevant: title, author, year or ID...' : undefined"
      test-id-prefix="prescreen"
      @jump="goToQueueIndex"
    />

    <Dialog v-model:open="isStopConfirmOpen">
      <DialogContent class="sm:max-w-[440px]" data-testid="prescreen-stop-dialog">
        <DialogHeader>
          <DialogTitle>{{ ruleFired ? 'Stop screening?' : 'Stop before the stopping rule fires?' }}</DialogTitle>
          <DialogDescription data-testid="prescreen-stop-description">
            <span
              v-if="!ruleFired && stoppingProgress"
              class="block mb-2 text-amber-600 dark:text-amber-400"
              data-testid="prescreen-stop-early-warning"
            >
              The stopping rule has not fired: {{ stoppingProgress.consecutive_irrelevant }} of
              {{ stoppingProgress.n }} irrelevant in a row. Relevant records may still be
              in your queue. The audit and the PRISMA count record that you stopped early.
            </span>
            {{ totalCount }} record{{ totalCount === 1 ? '' : 's' }} stay unread.
            {{ solo
              ? 'When you finish the prescreen, they are excluded as not screened (ASReview stopping rule).'
              : 'At reconciliation they count as excluded, unless the other reviewer includes them: then the record is a conflict for you to resolve.' }}
            You can still screen on later: deciding one of them undoes the stop.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="ghost"
            :disabled="isStopping"
            data-testid="prescreen-stop-cancel"
            @click="isStopConfirmOpen = false"
          >
            Keep screening
          </Button>
          <Button
            :disabled="isStopping"
            data-testid="prescreen-stop-confirm"
            @click="stopScreening"
          >
            <Loader2 v-if="isStopping" class="h-4 w-4 mr-1.5 animate-spin" />
            {{ ruleFired ? 'Stop screening' : 'Stop early' }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </template>
  </div>
</template>
