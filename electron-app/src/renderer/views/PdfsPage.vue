<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import {
  FileDown,
  CheckCircle2,
  FileUp,
  FileWarning,
  Loader2,
  Lock,
  ChevronRight,
  ArrowRight,
} from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { OperationButton, EmptyState, LoadErrorState } from '@/components/common';
import PdfRecordTable from '@/components/pdf-get/PdfRecordTable.vue';
import BatchUploadDialog from '@/components/pdf-get/BatchUploadDialog.vue';
import PdfReviewDialog from '@/components/pdf-get/PdfReviewDialog.vue';
import PdfShareActions from '@/components/shared/PdfShareActions.vue';
import StepPageShell from '@/components/layout/StepPageShell.vue';
import PdfsPageHelp from './PdfsPageHelp.vue';
import type { PdfRecord, UploadResult } from '@/components/pdf-get/pdf-record-utils';
import {
  UPLOAD_STAGE_PILLS,
  PREPARE_STAGE_PILLS,
  FIX_STAGE_PILLS,
  SUMMARY_STAGE_PILLS,
} from '@/components/pdf-get/pdf-record-utils';
import { useProjectsStore } from '@/stores/projects';
import { useBackendStore } from '@/stores/backend';
import { useNotificationsStore } from '@/stores/notifications';
import { usePendingChangesStore } from '@/stores/pendingChanges';
import { useProjectDataStore } from '@/stores/projectData';
import { useProjectDataChanged } from '@/composables/useProjectDataChanged';
import { useReadOnly } from '@/composables/useReadOnly';
import {
  computePdfStages,
  derivePdfCounts,
  pdfAnyActivity,
  pdfsAllDone,
  type PdfStageId,
} from '@/lib/stepStatus';

const projects = useProjectsStore();
const backend = useBackendStore();
const notifications = useNotificationsStore();
const projectData = useProjectDataStore();
const pending = usePendingChangesStore();
const { isReadOnly } = useReadOnly();

type StageId = PdfStageId;
type PendingUploadKind = 'normal' | 'missing-restore';

const records = ref<PdfRecord[]>([]);
// Only the *first* load blanks the table for a spinner. Every later load is a
// background refresh through the invalidation seam, and swapping a rendered
// table for a spinner on each one is the flicker the user sees after every
// single-record action.
const isLoading = ref(false);
const hasLoadedOnce = ref(false);
const loadError = ref<string | null>(null);
// Several uploads can be in flight at once (one file picker, many rows).
const uploadingRecordIds = ref<string[]>([]);
const markingRecordId = ref<string | null>(null);
const undoingRecordId = ref<string | null>(null);
const showBatchUpload = ref(false);
const showRestoreUpload = ref(false);
const pdfFileInput = ref<HTMLInputElement | null>(null);
const pendingUploadRecordId = ref<string | null>(null);
const pendingUploadKind = ref<PendingUploadKind>('normal');
const uploadResults = ref<Record<string, UploadResult>>({});
const previewRecordId = ref<string | null>(null);
const acceptingRecordId = ref<string | null>(null);

const userSelectedStage = ref<StageId | null>(null);

// All PDF stage counts come from the status payload's per-operation steps;
// the stage machine itself lives in the shared status module.
const pdfCounts = computed(() => derivePdfCounts(projects.payloadSteps));
const prescreenIncludedCount = computed(() => pdfCounts.value.prescreenIncluded);
const needsRetrievalCount = computed(() => pdfCounts.value.needsRetrieval);
const importedCount = computed(() => pdfCounts.value.imported);
const preparedCount = computed(() => pdfCounts.value.prepared);
const needsPrepCount = computed(() => pdfCounts.value.needsPrep);
const missingOnDiskRecords = computed(() =>
  records.value.filter((r) => r.file_on_disk === false),
);
const missingOnDiskCount = computed(() => missingOnDiskRecords.value.length);

// Git does not carry PDFs: a clone lists the ones a colleague retrieved without
// having them, and those cannot be prepared here until they are imported.
const missingToPrepareCount = computed(
  () =>
    records.value.filter(
      (r) => r.colrev_status === 'pdf_imported' && r.file_on_disk === false,
    ).length,
);
const readyToPrepareCount = computed(() =>
  Math.max(0, importedCount.value - missingToPrepareCount.value),
);

const anyPdfActivity = computed(() => pdfAnyActivity(pdfCounts.value));

const pageBlocked = computed(
  () => !anyPdfActivity.value && prescreenIncludedCount.value === 0,
);

const stageStatus = computed(() =>
  computePdfStages(pdfCounts.value, missingOnDiskCount.value),
);

const firstActiveStage = computed<StageId>(() => {
  const order: StageId[] = ['retrieve', 'upload', 'prepare', 'fix', 'summary'];
  return order.find((id) => stageStatus.value[id] === 'active') ?? 'summary';
});

const activeStage = computed<StageId>(
  () => userSelectedStage.value ?? firstActiveStage.value,
);

watch(firstActiveStage, () => {
  userSelectedStage.value = null;
});

const allDone = computed(() => pdfsAllDone(pdfCounts.value, missingOnDiskCount.value));

const canRunPdfGet = computed(() => projects.operationInfo.pdf_get?.runnable ?? false);
const canRunPdfPrep = computed(() => projects.operationInfo.pdf_prep?.runnable ?? false);

const needsRetrievalRecords = computed(() =>
  records.value.filter((r) => r.colrev_status === 'pdf_needs_manual_retrieval'),
);

interface StageMeta {
  id: StageId;
  label: string;
  meta: string;
}

const stages = computed<StageMeta[]>(() => [
  {
    id: 'retrieve',
    label: 'Retrieve',
    meta:
      stageStatus.value.retrieve === 'complete'
        ? 'done'
        : prescreenIncludedCount.value > 0
          ? `${prescreenIncludedCount.value} to find`
          : '',
  },
  {
    id: 'upload',
    label: 'Upload',
    meta:
      stageStatus.value.upload === 'locked'
        ? ''
        : stageStatus.value.upload === 'complete'
          ? 'done'
          : `${needsRetrievalCount.value} to upload`,
  },
  {
    id: 'prepare',
    label: 'Prepare',
    meta:
      stageStatus.value.prepare === 'locked'
        ? ''
        : stageStatus.value.prepare === 'complete'
          ? 'done'
          : readyToPrepareCount.value > 0
            ? `${readyToPrepareCount.value} ready`
            : `${missingToPrepareCount.value} missing`,
  },
  {
    id: 'fix',
    label: 'Fix defects',
    meta:
      stageStatus.value.fix === 'locked'
        ? ''
        : stageStatus.value.fix === 'complete'
          ? 'done'
          : `${needsPrepCount.value} to fix`,
  },
  {
    id: 'summary',
    label: 'Summary',
    meta:
      stageStatus.value.summary === 'locked'
        ? ''
        : stageStatus.value.summary === 'complete'
          ? 'done'
          : `${missingOnDiskCount.value} missing`,
  },
]);

/** The backend's page cap for `get_records` (`MAX_LIMIT` in `records_handler.py`). */
const RECORDS_PAGE_SIZE = 500;

async function loadRecords() {
  if (!projects.currentProjectId || !backend.isRunning) return;

  isLoading.value = !hasLoadedOnce.value;
  loadError.value = null;
  const guard = projectData.snapshot();
  try {
    // `get_records` caps a page at 500 (MAX_LIMIT in records_handler.py), so
    // page through with `has_more` until every PDF-stage record is loaded.
    const loaded: PdfRecord[] = [];
    let offset = 0;
    for (;;) {
      const response = await backend.call('get_records', {
        project_id: projects.currentProjectId,
        filters: {
          status: [
            'rev_prescreen_included',
            'pdf_needs_manual_retrieval',
            'pdf_imported',
            'pdf_not_available',
            'pdf_prepared',
            'pdf_needs_manual_preparation',
            'rev_excluded',
            'rev_included',
            'rev_synthesized',
          ],
        },
        pagination: { offset, limit: RECORDS_PAGE_SIZE },
        fields: [
          'ID',
          'title',
          'author',
          'year',
          'colrev_status',
          'journal',
          'booktitle',
          'doi',
          'pages',
          'file',
          'colrev_data_provenance',
        ],
      });

      // Project/branch switch mid-flight: discard the stale response.
      if (!guard.isCurrent()) return;
      if (!response.success) return;
      const page = response.records as unknown as PdfRecord[];
      loaded.push(...page);
      if (!response.pagination?.has_more || page.length === 0) break;
      offset += page.length;
    }
    records.value = loaded;
    hasLoadedOnce.value = true;
  } catch (err) {
    if (guard.isCurrent()) {
      loadError.value = err instanceof Error ? err.message : 'Unknown error';
    }
  } finally {
    isLoading.value = false;
  }
}

/**
 * Reflect a per-record write locally, without waiting for the refresh.
 *
 * The RPC has already succeeded when this runs, so the new state is a fact,
 * not a guess — and the row is expected to leave one stage's table for the
 * next one the instant the user clicks. The seam's refresh still arrives and
 * replaces the list wholesale; this only removes the visible dead time.
 */
function applyLocalStatus(recordId: string, status: string): void {
  const record = records.value.find((r) => r.ID === recordId);
  if (record) record.colrev_status = status;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = (reader.result as string).split(',')[1];
      resolve(base64);
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

function uploadPdfForRecord(recordId: string) {
  pendingUploadRecordId.value = recordId;
  pendingUploadKind.value = 'normal';
  if (pdfFileInput.value) {
    pdfFileInput.value.value = '';
    pdfFileInput.value.click();
  }
}

function uploadMissingFileForRecord(recordId: string) {
  pendingUploadRecordId.value = recordId;
  pendingUploadKind.value = 'missing-restore';
  if (pdfFileInput.value) {
    pdfFileInput.value.value = '';
    pdfFileInput.value.click();
  }
}

async function handlePdfFileSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  const recordId = pendingUploadRecordId.value;
  const kind = pendingUploadKind.value;
  if (!file || !recordId || !projects.currentProjectId) return;

  // Consume the pending slot now: the next Upload click may set it for another
  // row while this upload is still in flight.
  pendingUploadRecordId.value = null;
  pendingUploadKind.value = 'normal';
  // A new attempt replaces the previous outcome (e.g. a failed one).
  delete uploadResults.value[recordId];
  uploadingRecordIds.value = [...uploadingRecordIds.value, recordId];
  try {
    const content = await readFileAsBase64(file);

    if (kind === 'missing-restore') {
      await backend.call('restore_pdf_file', {
        project_id: projects.currentProjectId,
        record_id: recordId,
        content,
      });
      uploadResults.value[recordId] = { status: 'success' };
      notifications.success('PDF restored', `File placed on disk for ${recordId}`);
      return;
    }

    const response = await backend.call('upload_pdf', {
      project_id: projects.currentProjectId,
      record_id: recordId,
      filename: file.name,
      content,
    });

    if (response.success) {
      // `prep_status` is the record's state when inline prep ran; 'skipped'
      // means it didn't, and the upload's own `new_status` stands.
      applyLocalStatus(
        recordId,
        !response.prep_status || response.prep_status === 'skipped'
          ? response.new_status
          : response.prep_status,
      );
      if (response.prep_status === 'pdf_prepared') {
        uploadResults.value[recordId] = { status: 'success' };
        notifications.success('PDF uploaded & prepared', `PDF for ${recordId} is ready`);
      } else if (
        response.prep_status === 'pdf_needs_manual_preparation' ||
        response.prep_status === 'skipped'
      ) {
        uploadResults.value[recordId] = {
          status: 'prep-failed',
          message: response.prep_message || 'PDF needs a cleaner copy',
        };
        notifications.warning(
          'PDF uploaded, needs a cleaner copy',
          response.prep_message || `${recordId} needs a cleaner copy`,
        );
      } else {
        uploadResults.value[recordId] = { status: 'success' };
        notifications.success('PDF uploaded', `PDF linked to ${recordId}`);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    uploadResults.value[recordId] = { status: 'error', message };
    notifications.error(
      kind === 'missing-restore' ? 'Restore failed' : 'Upload failed',
      message,
    );
  } finally {
    uploadingRecordIds.value = uploadingRecordIds.value.filter((id) => id !== recordId);
  }
}

// -- PDF review dialog ------------------------------------------------------

const flaggedRecordIds = computed(() =>
  records.value
    .filter((r) => r.colrev_status === 'pdf_needs_manual_preparation')
    .map((r) => r.ID),
);

const previewRecord = computed(
  () => records.value.find((r) => r.ID === previewRecordId.value) ?? null,
);

// Prev/next walks the flagged queue, but only while the open record is part of
// it — a PDF opened from the "Prepared" list has no queue to walk.
const previewQueuePosition = computed(() => {
  const index = previewRecordId.value
    ? flaggedRecordIds.value.indexOf(previewRecordId.value)
    : -1;
  return index === -1 ? null : { index, total: flaggedRecordIds.value.length };
});

function openPreview(recordId: string) {
  previewRecordId.value = recordId;
}

function closePreview() {
  previewRecordId.value = null;
}

function stepPreview(delta: number) {
  const pos = previewQueuePosition.value;
  if (!pos) return;
  const nextId = flaggedRecordIds.value[pos.index + delta];
  if (nextId) previewRecordId.value = nextId;
}

/**
 * After a decision in the dialog, move on to the next flagged PDF (or the
 * previous one when this was the last), so a run of false alarms can be
 * cleared without reopening the dialog each time. Close when none are left.
 * `queueBefore` is the queue as it was before the decision removed the record.
 */
function advancePreviewAfterDecision(recordId: string, queueBefore: string[]) {
  if (previewRecordId.value !== recordId) return;
  const index = queueBefore.indexOf(recordId);
  const remaining = queueBefore.filter((id) => id !== recordId);
  previewRecordId.value =
    index === -1 ? null : (remaining[index] ?? remaining[index - 1] ?? null);
}

async function acceptPdfAsIs(recordId: string) {
  if (!projects.currentProjectId) return;

  acceptingRecordId.value = recordId;
  const queueBefore = [...flaggedRecordIds.value];
  try {
    const response = await backend.call('accept_pdf_as_is', {
      project_id: projects.currentProjectId,
      record_id: recordId,
    });

    if (response.success) {
      applyLocalStatus(recordId, response.new_status);
      notifications.success('PDF accepted', recordId);
      advancePreviewAfterDecision(recordId, queueBefore);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    notifications.error('Could not accept PDF', message);
  } finally {
    acceptingRecordId.value = null;
  }
}

function reuploadFromPreview(recordId: string) {
  // The file picker and the upload's own toasts take over from here.
  closePreview();
  uploadPdfForRecord(recordId);
}

async function markNotAvailableFromPreview(recordId: string) {
  const queueBefore = [...flaggedRecordIds.value];
  await markNotAvailable(recordId);
  if (records.value.find((r) => r.ID === recordId)?.colrev_status !== 'pdf_needs_manual_preparation') {
    advancePreviewAfterDecision(recordId, queueBefore);
  }
}

async function markNotAvailable(recordId: string) {
  if (!projects.currentProjectId) return;

  markingRecordId.value = recordId;
  try {
    const response = await backend.call('mark_pdf_not_available', {
      project_id: projects.currentProjectId,
      record_id: recordId,
    });

    if (response.success) {
      // No success toast: the row's status changes in place, and a stack of
      // toasts covers the actions when marking several records in a row.
      applyLocalStatus(recordId, response.new_status);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    notifications.error('Failed', message);
  } finally {
    markingRecordId.value = null;
  }
}

async function undoNotAvailable(recordId: string) {
  if (!projects.currentProjectId) return;

  undoingRecordId.value = recordId;
  try {
    // Previously mistyped as MarkPdfNotAvailableResponse; the typed call
    // returns UndoPdfNotAvailableResponse (same fields read here).
    const response = await backend.call('undo_pdf_not_available', {
      project_id: projects.currentProjectId,
      record_id: recordId,
    });

    if (response.success) {
      // No success toast, as for marking unavailable: the row shows the change.
      applyLocalStatus(recordId, response.new_status);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    notifications.error('Failed', message);
  } finally {
    undoingRecordId.value = null;
  }
}

// Record list + store-level status refresh after any write via the
// invalidation seam (upload_pdf, pdf_get, pdf_prep, mark/undo, batch import
// are all writer RPCs) — no per-action refresh choreography needed.
useProjectDataChanged(async () => {
  await loadRecords();
});

// Both operations refuse to run on uncommitted records, which is what an upload
// (or marking a PDF as not available) leaves behind.
const saveBeforeRetrieving = () => pending.saveIfPending('Save before retrieving PDFs');
const saveBeforePreparing = () => pending.saveIfPending('Save before preparing PDFs');

function handleOperationComplete() {
  userSelectedStage.value = null;
}

function handleOperationError() {
  // Even when the operation surfaces an error toast, the backend may have
  // persisted partial progress before raising — the seam still fires on the
  // error path, so the UI reflects whatever made it to disk.
  userSelectedStage.value = null;
}

function handleBatchUploadComplete() {
  showBatchUpload.value = false;
}

function selectStage(id: StageId) {
  if (stageStatus.value[id] === 'locked') return;
  userSelectedStage.value = id;
}

onMounted(async () => {
  await loadRecords();
});
</script>

<template>
  <StepPageShell
    step="pdfs"
    subtitle="Retrieve and prepare full-text PDFs for included records"
    :page-help="PdfsPageHelp"
  >
  <div class="h-full flex flex-col" data-testid="pdfs-page">
    <!-- Toolbar follows the page's own gating: a step showing "complete
         prescreening first" shouldn't still offer PDF import/export. -->
    <div v-if="!pageBlocked" class="px-8 pt-4 flex justify-end">
      <PdfShareActions variant="default" />
    </div>

    <!-- Blocked: prescreen not done -->
    <div v-if="pageBlocked" class="flex-1 flex items-center justify-center">
      <EmptyState
        :icon="Lock"
        title="Complete prescreening first"
        description="PDF retrieval starts once records have been included in the prescreen."
      />
    </div>

    <div v-else-if="loadError && !isLoading" class="flex-1 flex flex-col">
      <LoadErrorState
        title="Failed to load PDF records"
        :message="loadError"
        test-id="pdfs-load-error"
        @retry="loadRecords"
      />
    </div>

    <template v-else>
      <!-- Stepper -->
      <nav
        class="px-8 pb-6 flex items-center gap-2 text-sm flex-wrap"
        data-testid="pdfs-stepper"
        aria-label="PDFs workflow"
      >
        <template v-for="(stage, idx) in stages" :key="stage.id">
          <ChevronRight
            v-if="idx > 0"
            class="h-3.5 w-3.5 text-muted-foreground/40 shrink-0"
          />
          <button
            type="button"
            :disabled="stageStatus[stage.id] === 'locked'"
            :aria-current="activeStage === stage.id ? 'step' : undefined"
            class="px-2 py-1 rounded transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring text-left"
            :class="[
              stageStatus[stage.id] === 'locked' && 'text-muted-foreground/40 cursor-not-allowed',
              stageStatus[stage.id] !== 'locked' && activeStage === stage.id && 'text-foreground font-medium',
              stageStatus[stage.id] !== 'locked' && activeStage !== stage.id && 'text-muted-foreground hover:text-foreground cursor-pointer',
            ]"
            :data-testid="`pdfs-stage-${stage.id}`"
            @click="selectStage(stage.id)"
          >
            <span class="flex items-center gap-1.5">
              <CheckCircle2
                v-if="stageStatus[stage.id] === 'complete'"
                class="h-3.5 w-3.5 text-green-600 dark:text-green-400"
              />
              {{ stage.label }}
              <span
                v-if="stage.meta"
                class="text-xs tabular-nums text-muted-foreground/70 font-normal"
              >
                · {{ stage.meta }}
              </span>
            </span>
          </button>
        </template>
      </nav>

      <div class="h-px bg-border/60 mx-8" />

      <!-- Stage panels -->
      <div class="flex-1 min-h-0 flex flex-col overflow-hidden">
        <!-- Stage 1: Retrieve -->
        <section
          v-if="activeStage === 'retrieve'"
          class="flex-1 min-h-0 overflow-auto px-8 py-16 text-center"
          data-testid="pdfs-stage-retrieve-panel"
        >
          <div
            class="h-12 w-12 rounded-full bg-muted/50 flex items-center justify-center mx-auto mb-6"
          >
            <FileDown class="h-5 w-5 text-muted-foreground" />
          </div>
          <h2 class="text-xl font-medium mb-3">
            <template v-if="stageStatus.retrieve === 'complete' && !canRunPdfGet">
              Retrieval finished.
            </template>
            <template v-else-if="stageStatus.retrieve === 'complete'">
              Retrieval finished — you can run it again.
            </template>
            <template v-else>
              Let's find the PDFs for your
              <span class="tabular-nums">{{ prescreenIncludedCount }}</span>
              included {{ prescreenIncludedCount === 1 ? 'record' : 'records' }}.
            </template>
          </h2>
          <p class="text-sm text-muted-foreground leading-relaxed max-w-prose mx-auto mb-8">
            <template v-if="stageStatus.retrieve === 'complete' && !canRunPdfGet">
              There are no records left that CoLRev can retrieve for. Add new
              records in earlier steps, or move on to upload the ones below.
            </template>
            <template v-else-if="stageStatus.retrieve === 'complete'">
              Re-run retrieval after adding new sources or credentials to pick
              up anything that failed the first time.
            </template>
            <template v-else>
              CoLRev will try to fetch each PDF automatically from open and
              licensed sources. Anything it can't find will show up in the next
              step for you to upload.
            </template>
          </p>
          <OperationButton
            v-if="projects.currentProjectId && (stageStatus.retrieve !== 'complete' || canRunPdfGet)"
            operation="pdf_get"
            :project-id="projects.currentProjectId"
            :label="stageStatus.retrieve === 'complete' ? 'Re-run retrieval' : 'Start retrieval'"
            running-label="Retrieving PDFs"
            :disabled="!canRunPdfGet"
            show-progress
            test-id="pdfs-retrieve-cta"
            :before-run="saveBeforeRetrieving"
            @success="handleOperationComplete"
            @error="handleOperationError"
          />
          <Button
            v-else-if="stageStatus.upload !== 'locked'"
            variant="default"
            data-testid="pdfs-retrieve-go-upload"
            @click="selectStage('upload')"
          >
            Go to upload
            <ArrowRight class="h-4 w-4 ml-2" />
          </Button>
        </section>

        <!-- Stage 2: Upload -->
        <section
          v-else-if="activeStage === 'upload'"
          class="flex-1 min-h-0 flex flex-col overflow-hidden px-8 pt-10 pb-6"
          data-testid="pdfs-stage-upload-panel"
        >
          <div class="max-w-xl mx-auto text-center mb-8 shrink-0">
            <h2 class="text-xl font-medium mb-3">
              <template v-if="needsRetrievalCount === 0">
                Every record has a PDF.
              </template>
              <template v-else>
                <span class="tabular-nums">{{ needsRetrievalCount }}</span>
                {{ needsRetrievalCount === 1 ? 'record' : 'records' }}
                still {{ needsRetrievalCount === 1 ? 'needs' : 'need' }} a PDF.
              </template>
            </h2>
            <p class="text-sm text-muted-foreground leading-relaxed max-w-prose mx-auto mb-6">
              <template v-if="needsRetrievalCount === 0">
                Move on to preparation when you're ready.
              </template>
              <template v-else>
                CoLRev couldn't find these automatically. Upload them in bulk,
                one at a time below, or mark any you can't find as unavailable.
              </template>
            </p>
            <Button
              v-if="needsRetrievalCount > 0 && !isReadOnly"
              variant="default"
              data-testid="pdfs-batch-upload-btn"
              @click="showBatchUpload = true"
            >
              <FileUp class="h-4 w-4 mr-2" />
              Batch upload PDFs
            </Button>
          </div>

          <div
            v-if="isLoading"
            class="max-w-4xl mx-auto w-full flex items-center justify-center py-12"
          >
            <Loader2 class="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
          <div
            v-else-if="records.length > 0"
            class="max-w-7xl mx-auto w-full flex-1 min-h-0 flex flex-col"
          >
            <PdfRecordTable
              :records="records"
              title="records"
              :show-status="true"
              :show-actions="!isReadOnly"
              :uploading-record-ids="uploadingRecordIds"
              :marking-record-id="markingRecordId"
              :undoing-record-id="undoingRecordId"
              :upload-results="uploadResults"
              :filter-pills="UPLOAD_STAGE_PILLS"
              :default-pill-idx="0"
              test-id="pdfs-upload-section"
              @preview="openPreview"
              @upload="uploadPdfForRecord"
              @mark-not-available="markNotAvailable"
              @undo-not-available="undoNotAvailable"
            />
          </div>
        </section>

        <!-- Stage 3: Prepare -->
        <section
          v-else-if="activeStage === 'prepare'"
          class="flex-1 min-h-0 flex flex-col overflow-hidden px-8 pt-10 pb-6"
          data-testid="pdfs-stage-prepare-panel"
        >
          <!-- Nothing here to prepare: how to get the PDFs is all there is to say. -->
          <div
            v-if="missingToPrepareCount > 0 && readyToPrepareCount === 0"
            class="max-w-xl mx-auto text-center mb-6 shrink-0"
            data-testid="pdfs-prepare-missing"
          >
            <h2 class="text-xl font-medium mb-3">
              <span class="tabular-nums">{{ missingToPrepareCount }}</span>
              {{ missingToPrepareCount === 1 ? "PDF isn't" : "PDFs aren't" }} on this computer.
            </h2>
            <p class="text-sm text-muted-foreground leading-relaxed max-w-prose mx-auto mb-4">
              PDFs aren't shared through GitHub. If you have the files, upload them. If not, ask a
              colleague to click <span class="text-foreground">Export PDFs</span> and send you the
              zip, then import it here.
            </p>
            <div v-if="!isReadOnly" class="flex items-center justify-center gap-2">
              <Button size="sm" data-testid="pdfs-restore-upload" @click="showRestoreUpload = true">
                <FileUp class="h-4 w-4" />
                Upload PDFs
              </Button>
              <PdfShareActions variant="default" actions="import-only" />
            </div>
          </div>

          <div
            v-if="importedCount === 0 || readyToPrepareCount > 0"
            class="max-w-xl mx-auto text-center shrink-0"
            :class="missingToPrepareCount > 0 ? 'mb-4' : 'mb-6'"
          >
            <h2 class="text-xl font-medium mb-3">
              <template v-if="importedCount === 0">
                Nothing to prepare yet.
              </template>
              <template v-else>
                <span class="tabular-nums">{{ readyToPrepareCount }}</span>
                {{ readyToPrepareCount === 1 ? 'PDF is' : 'PDFs are' }} ready to prepare.
              </template>
            </h2>
            <p
              v-if="missingToPrepareCount === 0"
              class="text-sm text-muted-foreground leading-relaxed max-w-prose mx-auto mb-8"
            >
              <template v-if="importedCount === 0">
                Upload PDFs first, then come back here to prepare them.
              </template>
              <template v-else>
                Preparation validates each PDF, extracts its text, and flags any
                that look wrong for you to review.
              </template>
            </p>
            <OperationButton
              v-if="projects.currentProjectId && readyToPrepareCount > 0"
              operation="pdf_prep"
              :project-id="projects.currentProjectId"
              label="Prepare PDFs"
              running-label="Preparing PDFs"
              :disabled="!canRunPdfPrep"
              show-progress
              test-id="pdfs-prepare-btn"
              :before-run="saveBeforePreparing"
              @success="handleOperationComplete"
              @error="handleOperationError"
            />
          </div>

          <!-- Some can be prepared, some are missing: a line above the table, which has
               the rows to upload to, so that it keeps its room. -->
          <div
            v-if="missingToPrepareCount > 0 && readyToPrepareCount > 0"
            class="max-w-7xl mx-auto w-full shrink-0 mb-4 flex items-center gap-3 rounded-md border border-border bg-muted/30 px-3 py-2 text-sm"
            data-testid="pdfs-prepare-missing"
          >
            <FileWarning class="h-4 w-4 shrink-0 text-amber-600" />
            <p class="flex-1 min-w-0 text-muted-foreground">
              <span class="text-foreground font-medium">
                {{ missingToPrepareCount }}
                {{ missingToPrepareCount === 1 ? "PDF isn't" : "PDFs aren't" }} on this computer.
              </span>
              Upload {{ missingToPrepareCount === 1 ? 'it' : 'them' }}, or import a colleague's
              export.
            </p>
            <div v-if="!isReadOnly" class="flex shrink-0 items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                data-testid="pdfs-restore-upload"
                @click="showRestoreUpload = true"
              >
                <FileUp class="h-4 w-4" />
                Upload PDFs
              </Button>
              <PdfShareActions variant="default" actions="import-only" />
            </div>
          </div>

          <div
            v-if="importedCount > 0 || preparedCount > 0"
            class="max-w-7xl mx-auto w-full flex-1 min-h-0 flex flex-col"
          >
            <PdfRecordTable
              :records="records"
              title="records"
              :show-status="true"
              :show-actions="!isReadOnly && missingToPrepareCount > 0"
              :uploading-record-ids="uploadingRecordIds"
              missing-file-actions-only
              :upload-results="uploadResults"
              :filter-pills="PREPARE_STAGE_PILLS"
              :default-pill-idx="0"
              test-id="pdfs-prepare-section"
              @preview="openPreview"
              @upload-missing="uploadMissingFileForRecord"
            />
          </div>
        </section>

        <!-- Stage 4: Fix defects -->
        <section
          v-else-if="activeStage === 'fix'"
          class="flex-1 min-h-0 flex flex-col overflow-hidden px-8 pt-10 pb-6"
          data-testid="pdfs-stage-fix-panel"
        >
          <div class="max-w-xl mx-auto text-center mb-8 shrink-0">
            <h2 class="text-xl font-medium mb-3">
              <span class="tabular-nums">{{ needsPrepCount }}</span>
              {{ needsPrepCount === 1 ? 'PDF was' : 'PDFs were' }} flagged for review.
            </h2>
            <p class="text-sm text-muted-foreground leading-relaxed max-w-prose mx-auto">
              CoLRev's automatic checks flagged these PDFs. The checks can be
              wrong — use <span class="text-foreground">Review PDF</span> to
              look at the file, then accept it as-is or re-upload a better copy.
            </p>
          </div>

          <div
            v-if="isLoading"
            class="max-w-4xl mx-auto w-full flex items-center justify-center py-12"
          >
            <Loader2 class="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
          <div
            v-else
            class="max-w-7xl mx-auto w-full flex-1 min-h-0 flex flex-col"
          >
            <PdfRecordTable
              :records="records"
              title="records"
              :show-status="true"
              :show-actions="!isReadOnly"
              :uploading-record-ids="uploadingRecordIds"
              :marking-record-id="markingRecordId"
              :undoing-record-id="undoingRecordId"
              :upload-results="uploadResults"
              :filter-pills="FIX_STAGE_PILLS"
              :default-pill-idx="0"
              :defects-as-prose="true"
              test-id="pdfs-fix-section"
              @preview="openPreview"
              @upload="uploadPdfForRecord"
              @mark-not-available="markNotAvailable"
              @undo-not-available="undoNotAvailable"
            />
          </div>
        </section>

        <!-- Stage 5: Summary -->
        <div
          v-else-if="activeStage === 'summary' && allDone"
          class="flex-1 min-h-0 overflow-auto max-w-xl mx-auto px-8 py-20 text-center"
          data-testid="pdfs-all-done"
        >
          <div
            class="h-12 w-12 rounded-full bg-green-50 dark:bg-green-950/30 flex items-center justify-center mx-auto mb-6"
          >
            <CheckCircle2 class="h-6 w-6 text-green-600 dark:text-green-400" />
          </div>
          <h2 class="text-xl font-medium mb-2">
            All
            <span class="tabular-nums">{{ preparedCount }}</span>
            {{ preparedCount === 1 ? 'PDF is' : 'PDFs are' }} ready.
          </h2>
          <p class="text-sm text-muted-foreground leading-relaxed">
            You can move on to the Screen step whenever you're ready.
          </p>
        </div>

        <section
          v-else-if="activeStage === 'summary'"
          class="flex-1 min-h-0 flex flex-col overflow-hidden px-8 pt-10 pb-6"
          data-testid="pdfs-stage-summary-panel"
        >
          <div class="max-w-2xl mx-auto text-center mb-8 shrink-0">
            <h2 class="text-xl font-medium mb-3">
              <template v-if="missingOnDiskCount > 0">
                <span class="tabular-nums">{{ missingOnDiskCount }}</span>
                {{ missingOnDiskCount === 1 ? "PDF isn't" : "PDFs aren't" }}
                on this machine.
              </template>
              <template v-else>Every PDF is accounted for</template>
            </h2>
            <p class="text-sm text-muted-foreground leading-relaxed max-w-prose mx-auto mb-4">
              <template v-if="missingOnDiskCount > 0">
                PDFs aren't synced by git. Upload them if you have the files, or import a
                teammate's zip.
              </template>
              <template v-else>
                Everything checks out. Browse the full record list below for a final review.
              </template>
            </p>
            <div
              v-if="missingOnDiskCount > 0 && !isReadOnly"
              class="flex items-center justify-center gap-2"
              data-testid="pdfs-summary-import-cta"
            >
              <Button size="sm" data-testid="pdfs-restore-upload" @click="showRestoreUpload = true">
                <FileUp class="h-4 w-4" />
                Upload PDFs
              </Button>
              <PdfShareActions variant="default" actions="import-only" />
            </div>
          </div>

          <div
            v-if="isLoading"
            class="max-w-4xl mx-auto w-full flex items-center justify-center py-12"
          >
            <Loader2 class="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
          <div
            v-else
            class="max-w-7xl mx-auto w-full flex-1 min-h-0 flex flex-col"
          >
            <PdfRecordTable
              :records="records"
              title="records"
              :show-status="true"
              :show-actions="!isReadOnly"
              :uploading-record-ids="uploadingRecordIds"
              :marking-record-id="markingRecordId"
              :undoing-record-id="undoingRecordId"
              :upload-results="uploadResults"
              :filter-pills="SUMMARY_STAGE_PILLS"
              :default-pill-idx="missingOnDiskCount > 0 ? 0 : 3"
              test-id="pdfs-summary-section"
              @preview="openPreview"
              @upload="uploadPdfForRecord"
              @mark-not-available="markNotAvailable"
              @undo-not-available="undoNotAvailable"
              @upload-missing="uploadMissingFileForRecord"
            />
          </div>
        </section>
      </div>
    </template>

    <!-- Hidden file input for single PDF upload -->
    <input
      ref="pdfFileInput"
      type="file"
      accept=".pdf"
      class="sr-only"
      data-testid="pdf-file-input"
      @change="handlePdfFileSelected"
    />

    <PdfReviewDialog
      :open="previewRecord !== null"
      :record="previewRecord"
      :queue-position="previewQueuePosition"
      :read-only="isReadOnly"
      :accepting="acceptingRecordId !== null && acceptingRecordId === previewRecordId"
      :marking="markingRecordId !== null && markingRecordId === previewRecordId"
      @update:open="(open) => { if (!open) closePreview(); }"
      @accept="acceptPdfAsIs"
      @upload="reuploadFromPreview"
      @mark-not-available="markNotAvailableFromPreview"
      @prev="stepPreview(-1)"
      @next="stepPreview(1)"
    />

    <!-- Batch Upload Dialog -->
    <BatchUploadDialog
      v-model:open="showBatchUpload"
      :records="needsRetrievalRecords"
      @complete="handleBatchUploadComplete"
    />

    <BatchUploadDialog
      v-model:open="showRestoreUpload"
      :records="missingOnDiskRecords"
      restore-missing
      @complete="showRestoreUpload = false"
    />
  </div>
  </StepPageShell>
</template>
