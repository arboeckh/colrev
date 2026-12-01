<script setup lang="ts">
import { ref, computed, onMounted, toRaw } from 'vue';
import { useRouter } from 'vue-router';
import { Database } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { EmptyState, LoadErrorState } from '@/components/common';
import {
  PdfViewerPanel,
  ScreenSplitPanel,
} from '@/components/screen';
import {
  DataExtractionPanel,
  DataComplete,
  DataFieldsConfigDialog,
  DataTableDialog,
} from '@/components/data';
import StepPageShell from '@/components/layout/StepPageShell.vue';
import DataPageHelp from './DataPageHelp.vue';
import { useProjectsStore } from '@/stores/projects';
import { useBackendStore } from '@/stores/backend';
import { useReadOnly } from '@/composables/useReadOnly';
import { useProjectDataChanged } from '@/composables/useProjectDataChanged';
import { useSyncSuspense } from '@/composables/useSyncSuspense';
import { useNotificationsStore } from '@/stores/notifications';
import { useGitStore } from '@/stores/git';
import { useSyncStore } from '@/stores/sync';
import { usePendingChangesStore } from '@/stores/pendingChanges';
import type {
  FieldDefinition,
  ExtractionRecord,
} from '@/types/generated/rpc';

// --- Types ---
interface EnrichedRecord extends ExtractionRecord {
  _completed: boolean;
}

// --- Stores ---
const router = useRouter();
const projects = useProjectsStore();
const backend = useBackendStore();
const { isReadOnly } = useReadOnly();
const notifications = useNotificationsStore();
const git = useGitStore();
const sync = useSyncStore();
const pending = usePendingChangesStore();

// A clean-tree auto-pull would reset an unsaved extraction form underneath the
// user, so hold automatic pulls while the page is open.
useSyncSuspense('data-extraction');

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Unknown error';
}

const approveRoute = computed(() =>
  projects.currentProjectId ? `/project/${projects.currentProjectId}/approve` : undefined,
);

// --- State ---
const isConfigured = ref(false);
const fields = ref<FieldDefinition[]>([]);
const queue = ref<EnrichedRecord[]>([]);
const currentIndex = ref(0);
const totalCount = ref(0);
const completedCount = ref(0);
const localValues = ref<Record<string, string>>({});
const isLoading = ref(false);
const loadError = ref<string | null>(null);
const isSaving = ref(false);
const isSavingFields = ref(false);
const isExporting = ref(false);
const isSavingToRemote = ref(false);
const isEditing = ref(false);
const showFieldsDialog = ref(false);
const showDataTable = ref(false);

// --- Computed ---
const currentRecord = computed(() => queue.value[currentIndex.value] || null);

function isFieldComplete(f: FieldDefinition): boolean {
  if (f.optional) return true;
  const val = localValues.value[f.name];
  return !!val && val.trim() !== '' && val !== 'TODO';
}

const incompleteFields = computed(() => {
  if (!currentRecord.value) return [];
  return fields.value.filter((f) => !isFieldComplete(f)).map((f) => f.name);
});

const canSave = computed(() => {
  if (!currentRecord.value || fields.value.length === 0) return false;
  return incompleteFields.value.length === 0;
});

const isComplete = computed(
  () => isConfigured.value && fields.value.length > 0 && totalCount.value > 0 && completedCount.value >= totalCount.value,
);

const hasRecords = computed(() => queue.value.length > 0);

// --- Data loading ---
async function loadQueue() {
  if (!projects.currentProjectId || !backend.isRunning) return;

  isLoading.value = true;
  loadError.value = null;
  try {
    const response = await backend.call(
      'get_data_extraction_queue',
      { project_id: projects.currentProjectId },
    );
    if (response.success) {
      isConfigured.value = response.configured;
      fields.value = response.fields || [];
      totalCount.value = response.total_count;
      completedCount.value = response.completed_count;

      const enriched: EnrichedRecord[] = response.records.map((r) => {
        const hasAllFilled = fields.value.length > 0 && fields.value.every((f) => {
          if (f.optional) return true;
          const val = r.extraction_values?.[f.name];
          return !!val && val.trim() !== '' && val !== 'TODO';
        });
        return { ...r, _completed: hasAllFilled };
      });

      queue.value = enriched;

      // Navigate to first pending record
      const firstPending = enriched.findIndex((r) => !r._completed);
      currentIndex.value = firstPending >= 0 ? firstPending : 0;

      // Initialize local values for current record
      syncLocalValues();
    }
  } catch (err) {
    // Not "unconfigured": the page must not offer first-time setup (and so
    // risk overwriting an existing configuration) when it could not read it.
    loadError.value = errorMessage(err);
  } finally {
    isLoading.value = false;
  }
}

function syncLocalValues() {
  if (!currentRecord.value) {
    localValues.value = {};
    return;
  }
  localValues.value = { ...currentRecord.value.extraction_values };
}

// --- Save ---
async function saveExtraction() {
  if (!currentRecord.value || !projects.currentProjectId || isSaving.value || !canSave.value) return;

  isSaving.value = true;
  try {
    const response = await backend.call(
      'save_data_extraction',
      {
        project_id: projects.currentProjectId,
        record_id: currentRecord.value.id,
        values: { ...toRaw(localValues.value) },
      },
    );

    if (response.success) {
      // Update local state
      currentRecord.value._completed = true;
      currentRecord.value.extraction_values = { ...localValues.value };
      completedCount.value = totalCount.value - response.remaining_count;

      // The last record is done: save the step and share it. Nothing else
      // would — extractions are written uncommitted, and this page holds
      // automatic sync off while it is open.
      if (response.remaining_count === 0) {
        void saveCompletedExtraction();
      }

      // All complete: the completion screen takes over, unless the user is
      // editing, in which case they carry on with the next record.
      if (
        !isEditing.value &&
        response.remaining_count === 0 &&
        completedCount.value >= totalCount.value
      ) {
        return;
      }

      // Auto-advance to next pending
      skipToNextPending();
    }
  } catch (err) {
    notifications.error('Could not save extraction', errorMessage(err));
  } finally {
    isSaving.value = false;
  }
}

/**
 * Commit the extractions and push them, once every record is extracted (and
 * after each edit made afterwards). A step boundary, not background work: the
 * commit holds a finished data step, which is why it is safe to make without
 * asking (unlike auto-committing half-done work, see ADR 0004).
 */
async function saveCompletedExtraction(): Promise<boolean> {
  if (isSavingToRemote.value || isReadOnly.value) return false;
  isSavingToRemote.value = true;
  try {
    const saved = await pending.saveIfPending(
      `Data extraction: ${completedCount.value} record${completedCount.value !== 1 ? 's' : ''}`,
    );
    if (!saved) return false;
    if (git.hasRemote && git.ahead > 0) {
      return await sync.pushNow();
    }
    return true;
  } finally {
    isSavingToRemote.value = false;
  }
}

const hasUnsavedWork = computed(() => git.ahead > 0 || pending.hasPending);

// --- Navigation ---
function goToRecord(index: number) {
  if (index >= 0 && index < queue.value.length) {
    currentIndex.value = index;
    syncLocalValues();
  }
}

function skipToNextPending() {
  // Search forward from current
  for (let i = currentIndex.value + 1; i < queue.value.length; i++) {
    if (!queue.value[i]._completed) {
      currentIndex.value = i;
      syncLocalValues();
      return;
    }
  }
  // Search from beginning
  for (let i = 0; i < currentIndex.value; i++) {
    if (!queue.value[i]._completed) {
      currentIndex.value = i;
      syncLocalValues();
      return;
    }
  }
  // All complete — if editing, advance to next record; otherwise refresh
  if (isEditing.value) {
    const next = (currentIndex.value + 1) % queue.value.length;
    currentIndex.value = next;
    syncLocalValues();
  } else {
    loadQueue();
  }
}

function finishEditing() {
  isEditing.value = false;
}

function updateValue(fieldName: string, value: string) {
  localValues.value[fieldName] = value;
}

// --- Fields configuration ---
async function handleFieldsConfigured(configuredFields: FieldDefinition[]) {
  if (!projects.currentProjectId) return;

  isSavingFields.value = true;
  try {
    const response = await backend.call(
      'configure_structured_endpoint',
      {
        project_id: projects.currentProjectId,
        fields: configuredFields,
      },
    );

    if (response.success) {
      showFieldsDialog.value = false;
      await loadQueue();
    }
  } catch (err) {
    notifications.error('Could not save extraction fields', errorMessage(err));
  } finally {
    isSavingFields.value = false;
  }
}

// --- Export ---
async function exportCsv() {
  if (!projects.currentProjectId || isExporting.value) return;

  isExporting.value = true;
  try {
    const response = await backend.call(
      'export_data_csv',
      { project_id: projects.currentProjectId },
    );

    if (response.success) {
      await window.fileOps.saveDialog({
        defaultName: response.filename,
        content: response.csv_content,
        filters: [{ name: 'CSV Files', extensions: ['csv'] }],
      });
    }
  } catch (err) {
    notifications.error('Could not export the data', errorMessage(err));
  } finally {
    isExporting.value = false;
  }
}

// --- Lifecycle ---
// A pull / reset / merge replaced the working tree: reload the queue rather
// than keep rendering pre-pull records.
useProjectDataChanged(async (event) => {
  if (!event.full) return;
  await loadQueue();
});

onMounted(async () => {
  await loadQueue();
});
</script>

<template>
  <StepPageShell
    step="data"
    subtitle="Extract structured data from included full-text records"
    :page-help="DataPageHelp"
    :next-override="approveRoute"
    next-label="Continue to Approve"
  >
  <div class="h-full flex flex-col" data-testid="data-page">
    <!-- Load failure: retry UI, distinguishable from "not configured" -->
    <LoadErrorState
      v-if="!isLoading && loadError"
      title="Failed to load data extraction"
      :message="loadError"
      test-id="data-load-error"
      @retry="loadQueue"
    />

    <!-- Not configured state -->
    <EmptyState
      v-else-if="!isLoading && !isConfigured"
      :icon="Database"
      title="Configure data extraction"
      description="Set up extraction fields to begin structured data extraction from your included records."
    >
      <template #action>
        <Button
          data-testid="data-setup-btn"
          :disabled="isReadOnly"
          @click="showFieldsDialog = true"
        >
          Configure Fields
        </Button>
      </template>
    </EmptyState>

    <!-- Configured but no fields -->
    <EmptyState
      v-else-if="!isLoading && isConfigured && fields.length === 0"
      :icon="Database"
      title="No extraction fields"
      description="Add fields to begin extracting data from your records."
    >
      <template #action>
        <Button
          data-testid="data-setup-btn"
          :disabled="isReadOnly"
          @click="showFieldsDialog = true"
        >
          Configure Fields
        </Button>
      </template>
    </EmptyState>

    <!-- Completion state -->
    <DataComplete
      v-else-if="!isLoading && isComplete && !isEditing"
      :completed-count="completedCount"
      :total-count="totalCount"
      :is-exporting="isExporting"
      :has-remote="git.hasRemote"
      :has-unsaved-work="hasUnsavedWork"
      :is-saving-to-remote="isSavingToRemote"
      @view-data="showDataTable = true"
      @save-to-remote="saveCompletedExtraction"
      @continue-to-approve="approveRoute && router.push(approveRoute)"
      @export-csv="exportCsv"
      @edit-extractions="isEditing = true"
    />

    <!-- No records available (screening not done) -->
    <EmptyState
      v-else-if="!isLoading && !hasRecords && isConfigured && fields.length > 0"
      :icon="Database"
      title="No records to extract"
      description="There are no records ready for data extraction yet. Complete screening first."
    />

    <!-- Extraction interface -->
    <ScreenSplitPanel
      v-else-if="currentRecord"
      class="flex-1 min-h-0"
      data-testid="data-extraction-card"
    >
      <template #left>
        <PdfViewerPanel :pdf-path="currentRecord.pdf_path" />
      </template>
      <template #right>
        <DataExtractionPanel
          :key="currentRecord.id"
          :record="currentRecord"
          :fields="fields"
          :local-values="localValues"
          :total-count="totalCount"
          :completed-count="completedCount"
          :is-saving="isSaving"
          :can-save="canSave && !isReadOnly"
          :incomplete-fields="incompleteFields"
          :queue-records="queue"
          :current-index="currentIndex"
          :is-editing="isEditing"
          @update-value="updateValue"
          @save="saveExtraction"
          @skip-to-next="skipToNextPending"
          @navigate="goToRecord"
          @configure-fields="showFieldsDialog = true"
          @finish-editing="finishEditing"
        />
      </template>
    </ScreenSplitPanel>

    <!-- Fields config dialog -->
    <DataFieldsConfigDialog
      v-model:open="showFieldsDialog"
      :existing-fields="fields"
      :is-saving="isSavingFields"
      @configured="handleFieldsConfigured"
    />

    <!-- Data table dialog -->
    <DataTableDialog
      v-model:open="showDataTable"
      :fields="fields"
      :records="queue"
    />
  </div>
  </StepPageShell>
</template>
