<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue';
import { AlertTriangle, ArrowLeft, CheckCircle2, Loader2, Users } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { useAuthStore } from '@/stores/auth';
import { useBackendStore } from '@/stores/backend';
import { useNotificationsStore } from '@/stores/notifications';
import { useProjectsStore } from '@/stores/projects';
import { useWalkthroughNavigation } from '@/composables/useWalkthroughNavigation';
import { QueueMap } from '@/components/common';
import PdfViewerPanel from '@/components/screen/PdfViewerPanel.vue';
import ScreenSplitPanel from '@/components/screen/ScreenSplitPanel.vue';
import ScreenReconcileCriteriaPanel from './ScreenReconcileCriteriaPanel.vue';
import BlockedRecordsBanner from './BlockedRecordsBanner.vue';
import ReconcileApplyBar from './ReconcileApplyBar.vue';
import { collectRecordsById } from './reconcile-records';
import { deriveScreenDecision, formatCriteriaString, canIncludeDecision, canExcludeDecision, type CriterionDecision } from '@/lib/screen-decision';
import type {
  ApplyReconciliationResponse,
  GetReconciliationPreviewResponse,
  ReconciliationPreviewItem,
  ScreenCriterionInfo,
} from '@/types/generated/rpc';

const props = defineProps<{
  taskId: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'applied', result: ApplyReconciliationResponse): void;
}>();

const auth = useAuthStore();
const backend = useBackendStore();
const notifications = useNotificationsStore();
const projects = useProjectsStore();

type StagedRecord = {
  criteria: Record<string, CriterionDecision>;
  confirmed: 'include' | 'exclude' | null;
};

const isLoading = ref(false);
const loadError = ref<string | null>(null);
const isApplying = ref(false);
const preview = ref<GetReconciliationPreviewResponse | null>(null);
const criteriaDefs = ref<Record<string, ScreenCriterionInfo>>({});
const pdfPaths = ref<Record<string, string>>({});
const stagedRecords = ref<Record<string, StagedRecord>>({});

const blockedItems = computed<ReconciliationPreviewItem[]>(() =>
  preview.value ? preview.value.items.filter((item) => item.status === 'blocked') : [],
);

const NON_TASK_METADATA_PREFIX = 'Non-task metadata changed';

const overridableBlockedItems = computed<ReconciliationPreviewItem[]>(() =>
  blockedItems.value.filter((item) =>
    item.blocked_reasons.length > 0
    && item.blocked_reasons.every((r) => r.startsWith(NON_TASK_METADATA_PREFIX)),
  ),
);

const hardBlockedItems = computed<ReconciliationPreviewItem[]>(() =>
  blockedItems.value.filter((item) =>
    item.blocked_reasons.some((r) => !r.startsWith(NON_TASK_METADATA_PREFIX)),
  ),
);

const pendingItems = computed<ReconciliationPreviewItem[]>(() =>
  preview.value ? preview.value.items.filter((item) => item.status === 'pending') : [],
);

function reviewersDisagree(item: ReconciliationPreviewItem): boolean {
  if (item.reviewers.length < 2) return false;
  const [a, b] = item.reviewers;
  return a.status !== b.status || a.criteria_string !== b.criteria_string;
}

const overridableConflictItems = computed<ReconciliationPreviewItem[]>(() =>
  overridableBlockedItems.value.filter((item) => reviewersDisagree(item)),
);

const realConflictItems = computed<ReconciliationPreviewItem[]>(() =>
  preview.value ? preview.value.items.filter((item) => item.status === 'conflict') : [],
);

const conflictItems = computed<ReconciliationPreviewItem[]>(() => [
  ...realConflictItems.value,
  ...overridableConflictItems.value,
]);

const { currentIndex, currentItem, nextUndecidedIndex, goTo } =
  useWalkthroughNavigation<ReconciliationPreviewItem>({
    items: conflictItems,
    isUndecided: (item) => confirmedDecisionFor(item) === null,
    wrapAround: true,
  });

const currentStaged = computed<StagedRecord | null>(() => {
  if (!currentItem.value) return null;
  return stagedRecords.value[currentItem.value.id] ?? null;
});

function confirmedDecisionFor(item: ReconciliationPreviewItem): 'include' | 'exclude' | null {
  const staged = stagedRecords.value[item.id];
  if (!staged?.confirmed) return null;
  if (
    staged.confirmed === 'include'
    && canIncludeDecision(criteriaDefs.value, staged.criteria)
  ) {
    return 'include';
  }
  if (
    staged.confirmed === 'exclude'
    && canExcludeDecision(criteriaDefs.value, staged.criteria)
  ) {
    return 'exclude';
  }
  return null;
}

const decidedCount = computed(
  () => conflictItems.value.filter((item) => confirmedDecisionFor(item) !== null).length,
);

const allDecided = computed(
  () => conflictItems.value.length > 0 && decidedCount.value === conflictItems.value.length,
);

const progressItems = computed(() =>
  conflictItems.value.map((item) => {
    const d = confirmedDecisionFor(item);
    return {
      id: item.id,
      decision:
        d === 'include'
          ? ('included' as const)
          : d === 'exclude'
            ? ('excluded' as const)
            : ('undecided' as const),
    };
  }),
);

const currentPdfPath = computed(() =>
  currentItem.value ? pdfPaths.value[currentItem.value.id] : undefined,
);

function buildDefaultDecisions(item: ReconciliationPreviewItem): Record<string, CriterionDecision> {
  const decisions: Record<string, CriterionDecision> = {};
  const names = Object.keys(criteriaDefs.value);
  for (const name of names) {
    const answers = item.reviewers.map((reviewer) => {
      const v = reviewer.criteria?.[name];
      return v === 'in' || v === 'out' ? v : 'TODO';
    });
    const [first, ...rest] = answers;
    if (first && first !== 'TODO' && rest.every((v) => v === first)) {
      decisions[name] = first;
    } else {
      decisions[name] = 'TODO';
    }
  }
  return decisions;
}

async function loadCriteria() {
  if (!projects.currentProjectId) return;
  try {
    const response = await backend.call('get_screen_queue', {
      project_id: projects.currentProjectId,
      limit: 1,
    });
    criteriaDefs.value = response.criteria || {};
  } catch (err) {
    notifications.error(
      'Failed to load criteria',
      err instanceof Error ? err.message : 'Unknown error',
    );
  }
}

async function loadPdfPaths(ids: string[]) {
  if (!projects.currentProjectId || ids.length === 0) return;
  try {
    const found = await collectRecordsById(
      (pagination) =>
        backend.call('get_records', {
          project_id: projects.currentProjectId!,
          filters: {},
          pagination,
          fields: ['ID', 'file'],
        }),
      ids,
    );
    const paths: Record<string, string> = {};
    for (const [rid, record] of Object.entries(found)) {
      const file = record.file;
      if (typeof file === 'string' && file) paths[rid] = file;
    }
    pdfPaths.value = paths;
  } catch {
    // Non-fatal — the PDF panel will show "No PDF available" if missing.
  }
}

async function loadPreview() {
  if (!projects.currentProjectId) return;
  isLoading.value = true;
  loadError.value = null;
  try {
    await loadCriteria();
    const response = await backend.call(
      'get_reconciliation_preview',
      {
        project_id: projects.currentProjectId,
        task_id: props.taskId,
      },
    );
    preview.value = response;
    currentIndex.value = 0;
    // Overridable-blocked records with disagreeing reviewers are conflicts
    // too (`conflictItems`): each needs a staged entry to be resolvable.
    const items = conflictItems.value;
    const next: Record<string, StagedRecord> = {};
    for (const item of items) {
      next[item.id] = { criteria: buildDefaultDecisions(item), confirmed: null };
    }
    stagedRecords.value = next;
    if (items.length > 0) {
      await loadPdfPaths(items.map((item) => item.id));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    loadError.value = message;
    notifications.error('Preview failed', message);
  } finally {
    isLoading.value = false;
  }
}

function onToggleCriterion(name: string, value: CriterionDecision) {
  const item = currentItem.value;
  if (!item) return;
  const staged = stagedRecords.value[item.id];
  if (!staged) return;
  const nextCriteria = { ...staged.criteria, [name]: value };
  const nextDerived = deriveScreenDecision(criteriaDefs.value, nextCriteria);
  stagedRecords.value = {
    ...stagedRecords.value,
    [item.id]: {
      criteria: nextCriteria,
      confirmed: staged.confirmed === nextDerived ? staged.confirmed : null,
    },
  };
}

function onConfirmDecision(decision: 'include' | 'exclude') {
  const item = currentItem.value;
  if (!item) return;
  const staged = stagedRecords.value[item.id];
  if (!staged) return;
  if (decision === 'include' && !canIncludeDecision(criteriaDefs.value, staged.criteria)) return;
  if (decision === 'exclude' && !canExcludeDecision(criteriaDefs.value, staged.criteria)) return;
  stagedRecords.value = {
    ...stagedRecords.value,
    [item.id]: { ...staged, confirmed: decision },
  };
  const next = nextUndecidedIndex.value;
  if (next !== -1) currentIndex.value = next;
}

function handleKeydown(e: KeyboardEvent) {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  if (!currentItem.value || !currentStaged.value) return;
  if (confirmedDecisionFor(currentItem.value)) return;

  if (e.key === 'Enter') {
    e.preventDefault();
    const staged = currentStaged.value;
    if (canIncludeDecision(criteriaDefs.value, staged.criteria)) {
      onConfirmDecision('include');
    } else if (canExcludeDecision(criteriaDefs.value, staged.criteria)) {
      onConfirmDecision('exclude');
    }
  }
}

async function applyReconciliation() {
  if (!projects.currentProjectId || !preview.value) return;
  if (hardBlockedItems.value.length > 0) {
    notifications.error(
      'Cannot apply',
      'Some records are missing on dev or a reviewer branch. Restore them via git first.',
    );
    return;
  }
  if (pendingItems.value.length > 0) {
    notifications.error(
      'Cannot apply',
      `${pendingItems.value.length} record(s) still pending reviewer decisions.`,
    );
    return;
  }
  if (conflictItems.value.length > 0 && !allDecided.value) {
    notifications.error(
      'Cannot apply',
      `Resolve all ${conflictItems.value.length} conflict(s) before applying. ${decidedCount.value} resolved.`,
    );
    return;
  }

  const overrideBlocks = overridableBlockedItems.value.length > 0;
  isApplying.value = true;
  try {
    const resolutions = conflictItems.value.map((item) => {
      const staged = stagedRecords.value[item.id];
      return {
        record_id: item.id,
        resolved_status: staged.confirmed === 'include' ? 'rev_included' : 'rev_excluded',
        resolved_criteria_string: formatCriteriaString(staged.criteria),
      };
    });
    const response = await backend.call('apply_reconciliation', {
      project_id: projects.currentProjectId,
      task_id: props.taskId,
      resolutions,
      resolved_by: auth.user?.login ?? 'local-user',
      override_blocks: overrideBlocks,
    });
    notifications.success(
      'Reconciliation applied',
      `${response.resolved_count} record(s) · ${response.commit_sha.slice(0, 8)}`,
    );
    emit('applied', response);
  } catch (err) {
    notifications.error(
      'Reconciliation failed',
      err instanceof Error ? err.message : 'Unknown error',
    );
  } finally {
    isApplying.value = false;
  }
}

function onApplyClicked() {
  void applyReconciliation();
}

watch(
  () => props.taskId,
  () => loadPreview(),
  { immediate: true },
);

onMounted(() => {
  window.addEventListener('keydown', handleKeydown);
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
  <div class="h-full flex flex-col min-h-0" data-testid="screen-reconcile-walkthrough">
    <div
      v-if="isLoading && !preview"
      class="flex-1 flex items-center justify-center text-sm text-muted-foreground"
    >
      <Loader2 class="h-4 w-4 animate-spin mr-2" />
      Loading reconciliation preview...
    </div>

    <div
      v-else-if="loadError !== null && !preview"
      class="flex-1 flex flex-col items-center justify-center max-w-xl mx-auto text-center gap-4"
      data-testid="reconcile-load-error"
    >
      <div class="rounded-full bg-amber-500/15 p-3">
        <AlertTriangle class="h-6 w-6 text-amber-600 dark:text-amber-400" />
      </div>
      <div class="space-y-1">
        <h3 class="text-lg font-medium">Could not load the reconciliation preview</h3>
        <p class="text-sm text-muted-foreground break-words">{{ loadError }}</p>
      </div>
      <div class="flex items-center gap-2">
        <Button variant="ghost" size="sm" data-testid="reconcile-back-btn" @click="emit('close')">
          <ArrowLeft class="h-4 w-4" />
          Back
        </Button>
        <Button size="sm" data-testid="reconcile-retry-btn" @click="loadPreview">
          Retry
        </Button>
      </div>
    </div>

    <div
      v-else-if="hardBlockedItems.length > 0"
      class="flex-1 flex flex-col items-center justify-center max-w-xl mx-auto text-center gap-4"
      data-testid="reconcile-hard-blocked"
    >
      <div class="rounded-full bg-amber-500/15 p-3">
        <AlertTriangle class="h-6 w-6 text-amber-600 dark:text-amber-400" />
      </div>
      <div class="space-y-1">
        <h3 class="text-lg font-medium">Records missing on a branch</h3>
        <p class="text-sm text-muted-foreground">
          Some records are missing on dev or a reviewer branch and can't be
          overridden. Restore them via git before reconciling.
        </p>
      </div>
      <ul class="w-full space-y-2 text-left">
        <li
          v-for="item in hardBlockedItems"
          :key="item.id"
          class="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2"
        >
          <div class="text-sm font-medium">{{ item.title || item.id }}</div>
          <ul class="mt-1 space-y-1">
            <li
              v-for="reason in item.blocked_reasons"
              :key="reason"
              class="text-xs text-amber-700 dark:text-amber-300"
            >
              {{ reason }}
            </li>
          </ul>
        </li>
      </ul>
      <Button variant="ghost" size="sm" data-testid="reconcile-back-btn" @click="emit('close')">
        <ArrowLeft class="h-4 w-4" />
        Back
      </Button>
    </div>

    <div
      v-else-if="pendingItems.length > 0"
      class="flex-1 flex flex-col items-center justify-center max-w-xl mx-auto text-center gap-4"
      data-testid="reconcile-pending"
    >
      <div class="rounded-full bg-muted p-3">
        <Users class="h-6 w-6 text-muted-foreground" />
      </div>
      <div class="space-y-1">
        <h3 class="text-lg font-medium">Waiting on reviewers</h3>
        <p class="text-sm text-muted-foreground">
          {{ preview?.task.reviewers.length === 1 ? 'You' : 'Both reviewers' }} must finish all records before reconciliation can begin.
          {{ pendingItems.length }} record{{ pendingItems.length === 1 ? '' : 's' }} still pending.
        </p>
      </div>
      <Button variant="ghost" size="sm" @click="emit('close')">
        <ArrowLeft class="h-4 w-4" />
        Back
      </Button>
    </div>

    <div
      v-else-if="preview && conflictItems.length === 0"
      class="flex-1 flex flex-col items-center justify-center max-w-xl mx-auto text-center gap-4"
      data-testid="reconcile-no-conflicts"
    >
      <div class="rounded-full bg-green-600/15 p-3">
        <CheckCircle2 class="h-6 w-6 text-green-600 dark:text-green-500" />
      </div>
      <div class="space-y-1">
        <h3 class="text-lg font-medium">No conflicts to resolve</h3>
        <p class="text-sm text-muted-foreground">
          {{ preview.task.reviewers.length === 1 ? 'Every record has your decision.' : 'Both reviewers agreed on every record.' }} Apply reconciliation to finalize
          {{ preview.summary.auto_resolved_count }} auto-resolved decision{{ preview.summary.auto_resolved_count === 1 ? '' : 's' }}.
        </p>
      </div>
      <BlockedRecordsBanner
        v-if="overridableBlockedItems.length > 0"
        :items="overridableBlockedItems"
        class="w-full"
      />
      <ReconcileApplyBar
        :decided-count="0"
        :total-conflicts="0"
        :can-apply="true"
        :is-applying="isApplying"
        :override-block-count="overridableBlockedItems.length"
        class="w-full"
        @apply="onApplyClicked"
        @cancel="emit('close')"
      />
    </div>

    <template v-else-if="currentItem">
      <BlockedRecordsBanner
        v-if="overridableBlockedItems.length > 0"
        :items="overridableBlockedItems"
        class="shrink-0 mb-2"
      />
      <div class="flex items-center gap-3 shrink-0 mb-2">
        <Button
          variant="ghost"
          size="sm"
          :disabled="isApplying"
          data-testid="reconcile-back-btn"
          @click="emit('close')"
        >
          <ArrowLeft class="h-4 w-4" />
          Back
        </Button>
        <div class="flex-1 min-w-0">
          <QueueMap
            :items="progressItems"
            :current-index="currentIndex"
            :decided-count="decidedCount"
            :total-count="conflictItems.length"
            :show-counter="false"
            test-id-prefix="reconcile"
            @seek="goTo"
          />
        </div>
      </div>

      <ScreenSplitPanel class="flex-1 min-h-0">
        <template #left>
          <PdfViewerPanel :pdf-path="currentPdfPath" />
        </template>
        <template #right>
          <div class="h-full flex flex-col min-h-0">
            <div class="shrink-0 px-4 pt-3 pb-2 border-b border-border">
              <div class="text-[11px] uppercase tracking-wide text-muted-foreground">
                Record {{ currentIndex + 1 }} of {{ conflictItems.length }}
              </div>
              <div class="text-sm font-medium truncate" :title="currentItem.title || currentItem.id">
                {{ currentItem.title || currentItem.id }}
              </div>
              <div class="text-xs text-muted-foreground truncate">
                {{ currentItem.author }}<span v-if="currentItem.year"> · {{ currentItem.year }}</span>
              </div>
            </div>
            <div class="flex-1 min-h-0 flex flex-col">
              <ScreenReconcileCriteriaPanel
                v-if="currentStaged"
                class="flex-1 min-h-0"
                :criteria="criteriaDefs"
                :decisions="currentStaged.criteria"
                :reviewers="currentItem.reviewers"
                :confirmed-decision="confirmedDecisionFor(currentItem)"
                @toggle="onToggleCriterion"
                @confirm="onConfirmDecision"
              />
              <ReconcileApplyBar
                variant="inline"
                :decided-count="decidedCount"
                :total-conflicts="conflictItems.length"
                :can-apply="allDecided"
                :is-applying="isApplying"
                :override-block-count="overridableBlockedItems.length"
                @apply="onApplyClicked"
                @cancel="emit('close')"
              />
            </div>
          </div>
        </template>
      </ScreenSplitPanel>
    </template>
  </div>
</template>
