<script setup lang="ts">
import { ArrowRight, CircleCheck, Download, Loader2, Pencil, Table2 } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';

defineProps<{
  completedCount: number;
  totalCount: number;
  isExporting?: boolean;
  hasRemote?: boolean;
  /** Commits not pushed, or changes not committed. */
  hasUnsavedWork?: boolean;
  isSavingToRemote?: boolean;
}>();

const emit = defineEmits<{
  viewData: [];
  exportCsv: [];
  editExtractions: [];
  saveToRemote: [];
  continueToApprove: [];
}>();
</script>

<template>
  <div
    class="flex-1 flex flex-col items-center justify-center text-center"
    data-testid="data-complete"
  >
    <div class="rounded-full bg-green-600/15 p-4 mb-4">
      <CircleCheck class="h-8 w-8 text-green-500" />
    </div>
    <h3 class="text-lg font-medium mb-1">Data extraction complete</h3>
    <p class="text-sm text-muted-foreground mb-6">
      All records have been extracted.
    </p>

    <div class="flex items-center gap-6">
      <div class="flex flex-col items-center gap-1">
        <span
          class="text-2xl font-semibold text-green-500"
          data-testid="data-complete-count"
        >
          {{ completedCount }}
        </span>
        <span class="text-xs text-muted-foreground">Completed</span>
      </div>
      <Separator orientation="vertical" class="h-10" />
      <div class="flex flex-col items-center gap-1">
        <span class="text-2xl font-semibold">
          {{ totalCount }}
        </span>
        <span class="text-xs text-muted-foreground">Total records</span>
      </div>
    </div>

    <!-- Saving runs on its own once the last record is extracted; this only
         shows while it runs, or when it could not finish (offline, say). -->
    <p
      v-if="isSavingToRemote"
      class="flex items-center gap-1.5 text-xs text-muted-foreground mt-5"
      data-testid="data-saving-hint"
    >
      <Loader2 class="h-3 w-3 animate-spin" />
      Saving your extractions{{ hasRemote ? ' and sharing them' : '' }}…
    </p>
    <div
      v-else-if="hasUnsavedWork"
      class="flex flex-col items-center gap-2 mt-5"
      data-testid="data-unsaved-hint"
    >
      <p class="text-xs text-amber-600">
        Your extractions are not {{ hasRemote ? 'saved to the remote' : 'saved' }} yet.
      </p>
      <Button
        size="sm"
        variant="outline"
        data-testid="data-save-to-remote"
        @click="emit('saveToRemote')"
      >
        {{ hasRemote ? 'Save to remote' : 'Save' }}
      </Button>
    </div>

    <p class="text-sm text-muted-foreground mt-6 max-w-sm">
      Data extraction is the last step of the pipeline. Approve your work to make it
      the version a release is made from.
    </p>
    <Button
      size="lg"
      class="mt-3 min-w-56"
      data-testid="data-continue-approve"
      @click="emit('continueToApprove')"
    >
      Continue to Approve
      <ArrowRight class="h-4 w-4 ml-1.5" />
    </Button>

    <div class="flex items-center gap-2 mt-4">
      <Button
        variant="ghost"
        size="sm"
        data-testid="data-export-csv-btn"
        :disabled="isExporting"
        @click="emit('exportCsv')"
      >
        <Download class="h-4 w-4 mr-1.5" />
        {{ isExporting ? 'Exporting...' : 'Export CSV' }}
      </Button>
      <Separator orientation="vertical" class="h-4" />
      <Button
        variant="ghost"
        size="sm"
        data-testid="data-complete-view-btn"
        @click="emit('viewData')"
      >
        <Table2 class="h-4 w-4 mr-1.5" />
        View Data
      </Button>
      <Separator orientation="vertical" class="h-4" />
      <Button
        variant="ghost"
        size="sm"
        data-testid="data-complete-edit-btn"
        @click="emit('editExtractions')"
      >
        <Pencil class="h-4 w-4 mr-1.5" />
        Edit Extractions
      </Button>
    </div>
  </div>
</template>
