<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { ChevronLeft, ChevronRight, Loader2, ExternalLink, AlertCircle, CheckCircle2, Pencil, Copy, Ban } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useBackendStore } from '@/stores/backend';
import { useNotificationsStore } from '@/stores/notifications';
import RecordEditDialog from '@/components/preprocessing/RecordEditDialog.vue';
import type { Record } from '@/types';

const props = defineProps<{
  open: boolean;
  projectId: string;
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
}>();

const backend = useBackendStore();
const notifications = useNotificationsStore();

// State for each tab
const activeTab = ref<'attention' | 'ready' | 'merged'>('attention');

// Ready records (md_processed)
const readyRecords = ref<Record[]>([]);
const readyTotalCount = ref(0);
const readyCurrentPage = ref(1);
const isLoadingReady = ref(false);

// Merged duplicate records (records with multiple origins)
const mergedRecords = ref<Record[]>([]);
const mergedTotalCount = ref(0);
const mergedCurrentPage = ref(1);
const isLoadingMerged = ref(false);

// Attention records (md_needs_manual_preparation)
const attentionRecords = ref<Record[]>([]);
const attentionTotalCount = ref(0);
const attentionCurrentPage = ref(1);
const isLoadingAttention = ref(false);

// Edit dialog state
const showEditDialog = ref(false);
const selectedRecordId = ref<string | null>(null);

const pageSize = 20;

const readyTotalPages = computed(() => Math.ceil(readyTotalCount.value / pageSize));
const attentionTotalPages = computed(() => Math.ceil(attentionTotalCount.value / pageSize));
const mergedTotalPages = computed(() => Math.ceil(mergedTotalCount.value / pageSize));

const isOpen = computed({
  get: () => props.open,
  set: (value) => emit('update:open', value),
});

/**
 * The last page that still has records for `total`, or null when `page` is
 * already in range. A reload after an edit can leave the current page past the
 * end (the only record on the last page was fixed): the response is then empty
 * while the badge still counts the other pages.
 */
function clampedPage(page: number, total: number): number | null {
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  return page > lastPage ? lastPage : null;
}

async function loadReadyRecords() {
  if (!props.projectId) return;

  isLoadingReady.value = true;
  try {
    const response = await backend.call('get_records', {
      project_id: props.projectId,
      filters: {
        status: 'md_processed',
      },
      pagination: {
        offset: (readyCurrentPage.value - 1) * pageSize,
        limit: pageSize,
      },
      fields: ['ID', 'ENTRYTYPE', 'title', 'author', 'year', 'journal', 'booktitle', 'doi'],
    });

    if (response.success) {
      readyRecords.value = response.records as Record[];
      readyTotalCount.value = response.total_count;
      const page = clampedPage(readyCurrentPage.value, response.total_count);
      if (page !== null) {
        readyCurrentPage.value = page;
        return await loadReadyRecords();
      }
    }
  } catch (err) {
    console.error('Failed to load ready records:', err);
  } finally {
    isLoadingReady.value = false;
  }
}

async function loadAttentionRecords() {
  if (!props.projectId) return;
  selectedAttentionIds.value = new Set();

  isLoadingAttention.value = true;
  try {
    const response = await backend.call('get_records', {
      project_id: props.projectId,
      filters: {
        status: 'md_needs_manual_preparation',
      },
      pagination: {
        offset: (attentionCurrentPage.value - 1) * pageSize,
        limit: pageSize,
      },
      fields: ['ID', 'ENTRYTYPE', 'title', 'author', 'year', 'journal', 'booktitle', 'doi'],
    });

    if (response.success) {
      attentionRecords.value = response.records as Record[];
      attentionTotalCount.value = response.total_count;
      const page = clampedPage(attentionCurrentPage.value, response.total_count);
      if (page !== null) {
        attentionCurrentPage.value = page;
        return await loadAttentionRecords();
      }
    }
  } catch (err) {
    console.error('Failed to load attention records:', err);
  } finally {
    isLoadingAttention.value = false;
  }
}

async function loadMergedRecords() {
  if (!props.projectId) return;

  isLoadingMerged.value = true;
  try {
    const response = await backend.call('get_records', {
      project_id: props.projectId,
      filters: {
        is_merged_duplicate: true,
      },
      pagination: {
        offset: (mergedCurrentPage.value - 1) * pageSize,
        limit: pageSize,
      },
      fields: ['ID', 'ENTRYTYPE', 'title', 'author', 'year', 'journal', 'booktitle', 'doi', 'colrev_origin'],
    });

    if (response.success) {
      mergedRecords.value = response.records as Record[];
      mergedTotalCount.value = response.total_count;
      const page = clampedPage(mergedCurrentPage.value, response.total_count);
      if (page !== null) {
        mergedCurrentPage.value = page;
        return await loadMergedRecords();
      }
    }
  } catch (err) {
    console.error('Failed to load merged records:', err);
  } finally {
    isLoadingMerged.value = false;
  }
}

function goToPreviousReadyPage() {
  if (readyCurrentPage.value > 1) {
    readyCurrentPage.value--;
    loadReadyRecords();
  }
}

function goToNextReadyPage() {
  if (readyCurrentPage.value < readyTotalPages.value) {
    readyCurrentPage.value++;
    loadReadyRecords();
  }
}

function goToPreviousAttentionPage() {
  if (attentionCurrentPage.value > 1) {
    attentionCurrentPage.value--;
    loadAttentionRecords();
  }
}

function goToNextAttentionPage() {
  if (attentionCurrentPage.value < attentionTotalPages.value) {
    attentionCurrentPage.value++;
    loadAttentionRecords();
  }
}

function goToPreviousMergedPage() {
  if (mergedCurrentPage.value > 1) {
    mergedCurrentPage.value--;
    loadMergedRecords();
  }
}

function goToNextMergedPage() {
  if (mergedCurrentPage.value < mergedTotalPages.value) {
    mergedCurrentPage.value++;
    loadMergedRecords();
  }
}

// Records fixed in the edit dialog are only md_prepared until dedupe runs.
// Dedupe takes the whole dataset, so it runs once when the modal closes, not
// after every single edit.
const needsDedupe = ref(false);

async function runPendingDedupe() {
  if (!needsDedupe.value || !props.projectId) return;
  needsDedupe.value = false;
  try {
    await backend.call('dedupe', { project_id: props.projectId });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    notifications.error('Deduplication after editing failed', message);
  }
}

// Load records when modal opens; finish the pending dedupe when it closes
watch(() => props.open, (newValue) => {
  if (newValue) {
    readyCurrentPage.value = 1;
    attentionCurrentPage.value = 1;
    mergedCurrentPage.value = 1;
    loadReadyRecords();
    loadAttentionRecords();
    loadMergedRecords();
  } else {
    void runPendingDedupe();
  }
});

function openEditDialog(recordId: string) {
  selectedRecordId.value = recordId;
  showEditDialog.value = true;
}

function onRecordUpdated() {
  needsDedupe.value = true;
  loadAttentionRecords();
}

// Records that need attention can be excluded instead of fixed: colrev moves
// them from md_needs_manual_preparation to rev_prescreen_excluded, so they
// skip dedupe and count as excluded in the prescreen (PRISMA).
const selectedAttentionIds = ref<Set<string>>(new Set());
const excludingIds = ref<Set<string>>(new Set());
const isExcluding = computed(() => excludingIds.value.size > 0);

const allAttentionSelected = computed(
  () =>
    attentionRecords.value.length > 0 &&
    attentionRecords.value.every((r) => selectedAttentionIds.value.has(r.ID)),
);

function setAttentionSelected(recordId: string, selected: boolean) {
  const next = new Set(selectedAttentionIds.value);
  if (selected) next.add(recordId);
  else next.delete(recordId);
  selectedAttentionIds.value = next;
}

function setAllAttentionSelected(selected: boolean) {
  selectedAttentionIds.value = selected
    ? new Set(attentionRecords.value.map((r) => r.ID))
    : new Set();
}

async function excludeRecords(recordIds: string[]) {
  if (!props.projectId || recordIds.length === 0 || isExcluding.value) return;
  excludingIds.value = new Set(recordIds);
  try {
    const response = await backend.call('prep_man_exclude_records', {
      project_id: props.projectId,
      record_ids: recordIds,
    });
    const count = response.excluded_ids.length;
    notifications.success(
      count === 1 ? 'Record excluded' : `${count} records excluded`,
      'Excluded records are counted as excluded in the prescreen.',
    );
    const skipped = Object.keys(response.skipped ?? {});
    if (skipped.length > 0) {
      notifications.warning(
        `${skipped.length} record${skipped.length === 1 ? ' was' : 's were'} not excluded`,
        'They no longer need attention.',
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    notifications.error('Excluding records failed', message);
  } finally {
    excludingIds.value = new Set();
    selectedAttentionIds.value = new Set();
    await loadAttentionRecords();
  }
}

function onRecordExcluded() {
  loadAttentionRecords();
}

function getOriginSources(record: Record): string[] {
  const origins = record.colrev_origin;
  if (!Array.isArray(origins)) return [];
  return origins
    .filter((o: string) => !o.startsWith('md_'))
    .map((o: string) => {
      // Origin format: "pubmed.bib/Smith2020" → "pubmed"
      const filename = o.split('/')[0] || o;
      return filename.replace(/\.[^/.]+$/, '');
    });
}

function truncate(text: string | undefined, maxLength: number): string {
  if (!text) return '';
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength) + '...';
}
</script>

<template>
  <Dialog v-model:open="isOpen">
    <DialogContent class="w-[80vw] max-w-[80vw] sm:max-w-[80vw] h-[80vh] flex flex-col" data-testid="preprocessing-results-modal">
      <DialogHeader>
        <DialogTitle>Preprocessing Results</DialogTitle>
        <DialogDescription>
          Review records after preprocessing
        </DialogDescription>
        <p
          v-if="needsDedupe"
          class="text-xs text-muted-foreground"
          data-testid="results-dedupe-pending"
        >
          Fixed records are deduplicated and moved to Ready when you close this window.
        </p>
      </DialogHeader>

      <Tabs v-model="activeTab" class="flex-1 flex flex-col min-h-0 overflow-hidden">
        <TabsList class="w-fit shrink-0">
          <TabsTrigger
            value="attention"
            class="flex items-center gap-2"
            :class="attentionTotalCount > 0 ? 'data-[state=active]:bg-amber-500/15 data-[state=active]:text-amber-700 dark:data-[state=active]:text-amber-400' : ''"
            data-testid="tab-attention"
          >
            <AlertCircle class="h-4 w-4" />
            Needs Attention
            <Badge
              :variant="attentionTotalCount > 0 ? 'default' : 'secondary'"
              :class="attentionTotalCount > 0 ? 'bg-amber-500/80 text-white hover:bg-amber-500/80 ml-1' : 'ml-1'"
            >{{ attentionTotalCount }}</Badge>
          </TabsTrigger>
          <TabsTrigger value="ready" class="flex items-center gap-2" data-testid="tab-ready">
            <CheckCircle2 class="h-4 w-4" />
            Ready
            <Badge variant="secondary" class="ml-1">{{ readyTotalCount }}</Badge>
          </TabsTrigger>
          <TabsTrigger value="merged" class="flex items-center gap-2" data-testid="tab-merged">
            <Copy class="h-4 w-4" />
            Merged Duplicates
            <Badge variant="secondary" class="ml-1">{{ mergedTotalCount }}</Badge>
          </TabsTrigger>
        </TabsList>

        <!-- Tab content wrapper - fixed height container -->
        <div class="flex-1 min-h-0 relative mt-4">
          <!-- Attention Tab -->
          <TabsContent value="attention" class="absolute inset-0 flex flex-col m-0 data-[state=inactive]:hidden">
          <div class="flex-1 overflow-auto min-h-0">
            <!-- Loading state -->
            <div v-if="isLoadingAttention" class="flex items-center justify-center py-12">
              <Loader2 class="h-8 w-8 animate-spin text-muted-foreground" />
            </div>

            <!-- Empty state -->
            <div v-else-if="attentionRecords.length === 0" class="flex flex-col items-center justify-center py-12 text-muted-foreground">
              <CheckCircle2 class="h-12 w-12 mb-4 text-emerald-500" />
              <p>All records are ready!</p>
              <p class="text-sm">No records need manual preparation.</p>
            </div>

            <!-- Records table -->
            <template v-else>
            <div class="flex items-center justify-between gap-4 mb-2 min-h-8">
              <p class="text-xs text-muted-foreground">
                Fix a record by clicking it, or exclude it: excluded records skip
                deduplication and count as excluded in the prescreen.
              </p>
              <Button
                v-if="selectedAttentionIds.size > 0"
                variant="outline"
                size="sm"
                class="shrink-0 text-destructive hover:text-destructive"
                :disabled="isExcluding"
                data-testid="attention-exclude-selected"
                @click="excludeRecords([...selectedAttentionIds])"
              >
                <Loader2 v-if="isExcluding" class="h-4 w-4 mr-1 animate-spin" />
                <Ban v-else class="h-4 w-4 mr-1" />
                Exclude selected ({{ selectedAttentionIds.size }})
              </Button>
            </div>
            <div class="border rounded-lg overflow-hidden">
              <table class="w-full text-sm" data-testid="attention-records-table">
                <thead class="bg-muted/50">
                  <tr>
                    <th class="pl-4 py-3 w-8">
                      <Checkbox
                        :model-value="allAttentionSelected"
                        aria-label="Select all records on this page"
                        data-testid="attention-select-all"
                        @update:model-value="(v) => setAllAttentionSelected(v === true)"
                      />
                    </th>
                    <th class="px-4 py-3 text-left font-medium w-16">#</th>
                    <th class="px-4 py-3 text-left font-medium">Title</th>
                    <th class="px-4 py-3 text-left font-medium w-48">Authors</th>
                    <th class="px-4 py-3 text-left font-medium w-20">Year</th>
                    <th class="px-4 py-3 text-left font-medium w-32">Type</th>
                    <th class="px-4 py-3 text-left font-medium w-36"></th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-border">
                  <tr
                    v-for="(record, index) in attentionRecords"
                    :key="record.ID"
                    class="hover:bg-muted/30 cursor-pointer"
                    :data-testid="`attention-record-row-${index}`"
                    @click="openEditDialog(record.ID)"
                  >
                    <td class="pl-4 py-3" @click.stop>
                      <Checkbox
                        :model-value="selectedAttentionIds.has(record.ID)"
                        :aria-label="`Select ${record.ID}`"
                        :data-testid="`attention-select-${index}`"
                        @update:model-value="(v) => setAttentionSelected(record.ID, v === true)"
                      />
                    </td>
                    <td class="px-4 py-3 text-muted-foreground">
                      {{ (attentionCurrentPage - 1) * pageSize + index + 1 }}
                    </td>
                    <td class="px-4 py-3">
                      <div class="space-y-1">
                        <div class="font-medium break-words" :title="record.title">
                          {{ truncate(record.title, 80) }}
                        </div>
                        <div v-if="record.journal || record.booktitle" class="text-xs text-muted-foreground break-words">
                          {{ record.journal || record.booktitle }}
                        </div>
                        <div v-if="record.doi" class="text-xs">
                          <a
                            :href="`https://doi.org/${record.doi}`"
                            target="_blank"
                            rel="noopener noreferrer"
                            class="text-primary hover:underline inline-flex items-center gap-1 max-w-full break-all"
                            @click.stop
                          >
                            {{ record.doi }}
                            <ExternalLink class="h-3 w-3" />
                          </a>
                        </div>
                      </div>
                    </td>
                    <td class="px-4 py-3 text-muted-foreground break-words" :title="record.author">
                      {{ truncate(record.author, 30) }}
                    </td>
                    <td class="px-4 py-3">
                      {{ record.year || '-' }}
                    </td>
                    <td class="px-4 py-3">
                      <Badge variant="outline" class="text-xs">
                        {{ record.ENTRYTYPE }}
                      </Badge>
                    </td>
                    <td class="px-4 py-3 text-muted-foreground">
                      <div class="flex items-center justify-end gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          class="h-7 px-2 text-destructive hover:text-destructive"
                          :disabled="isExcluding"
                          :data-testid="`attention-exclude-${index}`"
                          @click.stop="excludeRecords([record.ID])"
                        >
                          <Loader2 v-if="excludingIds.has(record.ID)" class="h-4 w-4 mr-1 animate-spin" />
                          <Ban v-else class="h-4 w-4 mr-1" />
                          Exclude
                        </Button>
                        <Pencil class="h-4 w-4" />
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            </template>
          </div>

            <!-- Pagination -->
            <div v-if="attentionTotalPages > 1" class="flex items-center justify-between pt-4 border-t shrink-0">
              <div class="text-sm text-muted-foreground">
                Showing {{ (attentionCurrentPage - 1) * pageSize + 1 }}-{{ Math.min(attentionCurrentPage * pageSize, attentionTotalCount) }} of {{ attentionTotalCount }}
              </div>
              <div class="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  :disabled="attentionCurrentPage === 1 || isLoadingAttention"
                  data-testid="attention-prev-page"
                  @click="goToPreviousAttentionPage"
                >
                  <ChevronLeft class="h-4 w-4" />
                  Previous
                </Button>
                <span class="text-sm text-muted-foreground px-2">
                  Page {{ attentionCurrentPage }} of {{ attentionTotalPages }}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  :disabled="attentionCurrentPage === attentionTotalPages || isLoadingAttention"
                  data-testid="attention-next-page"
                  @click="goToNextAttentionPage"
                >
                  Next
                  <ChevronRight class="h-4 w-4" />
                </Button>
              </div>
            </div>
          </TabsContent>

          <!-- Ready Tab -->
          <TabsContent value="ready" class="absolute inset-0 flex flex-col m-0 data-[state=inactive]:hidden">
          <div class="flex-1 overflow-auto min-h-0">
            <!-- Loading state -->
            <div v-if="isLoadingReady" class="flex items-center justify-center py-12">
              <Loader2 class="h-8 w-8 animate-spin text-muted-foreground" />
            </div>

            <!-- Empty state -->
            <div v-else-if="readyRecords.length === 0" class="flex flex-col items-center justify-center py-12 text-muted-foreground">
              <CheckCircle2 class="h-12 w-12 mb-4 text-muted-foreground/50" />
              <p>No records ready for prescreening yet.</p>
              <p class="text-sm">Run preprocessing to prepare records.</p>
            </div>

            <!-- Records table -->
            <div v-else class="border rounded-lg overflow-hidden">
              <table class="w-full text-sm" data-testid="ready-records-table">
                <thead class="bg-muted/50">
                  <tr>
                    <th class="px-4 py-3 text-left font-medium w-16">#</th>
                    <th class="px-4 py-3 text-left font-medium">Title</th>
                    <th class="px-4 py-3 text-left font-medium w-48">Authors</th>
                    <th class="px-4 py-3 text-left font-medium w-20">Year</th>
                    <th class="px-4 py-3 text-left font-medium w-32">Type</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-border">
                  <tr
                    v-for="(record, index) in readyRecords"
                    :key="record.ID"
                    class="hover:bg-muted/30"
                    :data-testid="`ready-record-row-${index}`"
                  >
                    <td class="px-4 py-3 text-muted-foreground">
                      {{ (readyCurrentPage - 1) * pageSize + index + 1 }}
                    </td>
                    <td class="px-4 py-3">
                      <div class="space-y-1">
                        <div class="font-medium break-words" :title="record.title">
                          {{ truncate(record.title, 80) }}
                        </div>
                        <div v-if="record.journal || record.booktitle" class="text-xs text-muted-foreground break-words">
                          {{ record.journal || record.booktitle }}
                        </div>
                        <div v-if="record.doi" class="text-xs">
                          <a
                            :href="`https://doi.org/${record.doi}`"
                            target="_blank"
                            rel="noopener noreferrer"
                            class="text-primary hover:underline inline-flex items-center gap-1 max-w-full break-all"
                            @click.stop
                          >
                            {{ record.doi }}
                            <ExternalLink class="h-3 w-3" />
                          </a>
                        </div>
                      </div>
                    </td>
                    <td class="px-4 py-3 text-muted-foreground break-words" :title="record.author">
                      {{ truncate(record.author, 30) }}
                    </td>
                    <td class="px-4 py-3">
                      {{ record.year || '-' }}
                    </td>
                    <td class="px-4 py-3">
                      <Badge variant="outline" class="text-xs">
                        {{ record.ENTRYTYPE }}
                      </Badge>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

            <!-- Pagination -->
            <div v-if="readyTotalPages > 1" class="flex items-center justify-between pt-4 border-t shrink-0">
              <div class="text-sm text-muted-foreground">
                Showing {{ (readyCurrentPage - 1) * pageSize + 1 }}-{{ Math.min(readyCurrentPage * pageSize, readyTotalCount) }} of {{ readyTotalCount }}
              </div>
              <div class="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  :disabled="readyCurrentPage === 1 || isLoadingReady"
                  @click="goToPreviousReadyPage"
                >
                  <ChevronLeft class="h-4 w-4" />
                  Previous
                </Button>
                <span class="text-sm text-muted-foreground px-2">
                  Page {{ readyCurrentPage }} of {{ readyTotalPages }}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  :disabled="readyCurrentPage === readyTotalPages || isLoadingReady"
                  @click="goToNextReadyPage"
                >
                  Next
                  <ChevronRight class="h-4 w-4" />
                </Button>
              </div>
            </div>
          </TabsContent>

          <!-- Merged Duplicates Tab -->
          <TabsContent value="merged" class="absolute inset-0 flex flex-col m-0 data-[state=inactive]:hidden">
          <div class="flex-1 overflow-auto min-h-0">
            <!-- Loading state -->
            <div v-if="isLoadingMerged" class="flex items-center justify-center py-12">
              <Loader2 class="h-8 w-8 animate-spin text-muted-foreground" />
            </div>

            <!-- Empty state -->
            <div v-else-if="mergedRecords.length === 0" class="flex flex-col items-center justify-center py-12 text-muted-foreground">
              <CheckCircle2 class="h-12 w-12 mb-4 text-muted-foreground/50" />
              <p>No merged duplicates found.</p>
              <p class="text-sm">No records were identified as duplicates during deduplication.</p>
            </div>

            <!-- Records table -->
            <div v-else class="border rounded-lg overflow-hidden">
              <table class="w-full text-sm" data-testid="merged-records-table">
                <thead class="bg-muted/50">
                  <tr>
                    <th class="px-4 py-3 text-left font-medium w-16">#</th>
                    <th class="px-4 py-3 text-left font-medium">Title</th>
                    <th class="px-4 py-3 text-left font-medium w-48">Authors</th>
                    <th class="px-4 py-3 text-left font-medium w-20">Year</th>
                    <th class="px-4 py-3 text-left font-medium w-24">Sources</th>
                    <th class="px-4 py-3 text-left font-medium w-32">Type</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-border">
                  <tr
                    v-for="(record, index) in mergedRecords"
                    :key="record.ID"
                    class="hover:bg-muted/30"
                    :data-testid="`merged-record-row-${index}`"
                  >
                    <td class="px-4 py-3 text-muted-foreground">
                      {{ (mergedCurrentPage - 1) * pageSize + index + 1 }}
                    </td>
                    <td class="px-4 py-3">
                      <div class="space-y-1">
                        <div class="font-medium break-words" :title="record.title">
                          {{ truncate(record.title, 80) }}
                        </div>
                        <div v-if="record.journal || record.booktitle" class="text-xs text-muted-foreground break-words">
                          {{ record.journal || record.booktitle }}
                        </div>
                        <div v-if="record.doi" class="text-xs">
                          <a
                            :href="`https://doi.org/${record.doi}`"
                            target="_blank"
                            rel="noopener noreferrer"
                            class="text-primary hover:underline inline-flex items-center gap-1 max-w-full break-all"
                            @click.stop
                          >
                            {{ record.doi }}
                            <ExternalLink class="h-3 w-3" />
                          </a>
                        </div>
                      </div>
                    </td>
                    <td class="px-4 py-3 text-muted-foreground break-words" :title="record.author">
                      {{ truncate(record.author, 30) }}
                    </td>
                    <td class="px-4 py-3">
                      {{ record.year || '-' }}
                    </td>
                    <td class="px-4 py-3">
                      <div class="flex flex-wrap gap-1">
                        <Badge
                          v-for="source in getOriginSources(record)"
                          :key="source"
                          variant="secondary"
                          class="text-xs"
                        >
                          {{ source }}
                        </Badge>
                      </div>
                    </td>
                    <td class="px-4 py-3">
                      <Badge variant="outline" class="text-xs">
                        {{ record.ENTRYTYPE }}
                      </Badge>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

            <!-- Pagination -->
            <div v-if="mergedTotalPages > 1" class="flex items-center justify-between pt-4 border-t shrink-0">
              <div class="text-sm text-muted-foreground">
                Showing {{ (mergedCurrentPage - 1) * pageSize + 1 }}-{{ Math.min(mergedCurrentPage * pageSize, mergedTotalCount) }} of {{ mergedTotalCount }}
              </div>
              <div class="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  :disabled="mergedCurrentPage === 1 || isLoadingMerged"
                  @click="goToPreviousMergedPage"
                >
                  <ChevronLeft class="h-4 w-4" />
                  Previous
                </Button>
                <span class="text-sm text-muted-foreground px-2">
                  Page {{ mergedCurrentPage }} of {{ mergedTotalPages }}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  :disabled="mergedCurrentPage === mergedTotalPages || isLoadingMerged"
                  @click="goToNextMergedPage"
                >
                  Next
                  <ChevronRight class="h-4 w-4" />
                </Button>
              </div>
            </div>
          </TabsContent>
        </div>
      </Tabs>
    </DialogContent>
  </Dialog>

  <!-- Edit Dialog (rendered outside the main dialog to avoid z-index issues) -->
  <RecordEditDialog
    v-model:open="showEditDialog"
    :project-id="props.projectId"
    :record-id="selectedRecordId"
    @record-updated="onRecordUpdated"
    @record-excluded="onRecordExcluded"
  />
</template>
