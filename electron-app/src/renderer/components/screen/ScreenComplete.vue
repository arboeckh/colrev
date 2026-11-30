<script setup lang="ts">
import { computed, ref } from 'vue';
import { Check, X, Pencil, CircleCheck, ArrowRight, Loader2 } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { useReconcileGate } from '@/composables/useReconcileGate';
import { useGitStore } from '@/stores/git';
import { useSyncStore } from '@/stores/sync';
import { usePendingChangesStore } from '@/stores/pendingChanges';

const props = defineProps<{
  includedCount: number;
  excludedCount: number;
  readOnly?: boolean;
  showReconcileCta?: boolean;
  reconcileReady?: boolean;
  /** Reviewed alone: finishing applies the decisions, with no reconciliation. */
  showFinishCta?: boolean;
  finishing?: boolean;
}>();

const emit = defineEmits<{
  editDecisions: [];
  navigateReconcile: [];
}>();

const git = useGitStore();
const sync = useSyncStore();
const pending = usePendingChangesStore();
const reconcileReady = computed(() => props.reconcileReady ?? true);
const { canNavigateToReconcile } = useReconcileGate({ ready: reconcileReady });

const isSavingToRemote = ref(false);
const hasUnsavedWork = computed(() => git.ahead > 0 || pending.hasPending);
const showReconcileButton = computed(() => props.showReconcileCta && canNavigateToReconcile.value);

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
</script>

<template>
  <div
    class="flex-1 flex flex-col items-center justify-center text-center"
    data-testid="screen-complete"
  >
    <div class="rounded-full bg-green-600/15 p-4 mb-4">
      <CircleCheck class="h-8 w-8 text-green-500" />
    </div>
    <h3 class="text-lg font-medium mb-1">Screening complete</h3>
    <p class="text-sm text-muted-foreground mb-6">
      All records have been reviewed.
    </p>

    <div class="flex items-center gap-6">
      <div class="flex flex-col items-center gap-1">
        <span
          class="text-2xl font-semibold text-green-500"
          data-testid="screen-complete-included"
        >
          {{ includedCount }}
        </span>
        <span class="text-xs text-muted-foreground flex items-center gap-1">
          <Check class="h-3 w-3" /> Included
        </span>
      </div>
      <Separator orientation="vertical" class="h-10" />
      <div class="flex flex-col items-center gap-1">
        <span
          class="text-2xl font-semibold text-red-400"
          data-testid="screen-complete-excluded"
        >
          {{ excludedCount }}
        </span>
        <span class="text-xs text-muted-foreground flex items-center gap-1">
          <X class="h-3 w-3" /> Excluded
        </span>
      </div>
      <Separator orientation="vertical" class="h-10" />
      <div class="flex flex-col items-center gap-1">
        <span class="text-2xl font-semibold" data-testid="screen-complete-total">
          {{ includedCount + excludedCount }}
        </span>
        <span class="text-xs text-muted-foreground">Total reviewed</span>
      </div>
    </div>

    <p
      v-if="git.hasRemote && hasUnsavedWork && !showFinishCta"
      class="text-xs text-amber-500 mt-5"
      data-testid="screen-unsaved-hint"
    >
      Your decisions are saved on this device. Push them to the remote so
      collaborators can see your work.
    </p>

    <div class="flex flex-col items-center gap-3 mt-6">
      <Button
        v-if="showFinishCta"
        size="lg"
        class="min-w-56"
        :disabled="finishing || readOnly"
        data-testid="screen-finish-solo-btn"
        @click="emit('navigateReconcile')"
      >
        <Loader2 v-if="finishing" class="h-4 w-4 mr-1.5 animate-spin" />
        {{ finishing ? 'Applying your decisions…' : 'Finish screen' }}
        <ArrowRight v-if="!finishing" class="h-4 w-4 ml-1.5" />
      </Button>
      <Button
        v-else-if="showReconcileButton"
        size="lg"
        class="min-w-56"
        data-testid="screen-continue-reconcile-btn"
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
          data-testid="screen-save-to-remote"
          @click="saveToRemote"
        >
          {{ isSavingToRemote ? 'Saving...' : 'Save to remote' }}
        </Button>
        <Button
          variant="outline"
          size="sm"
          data-testid="screen-edit-decisions-btn"
          :disabled="readOnly || finishing"
          @click="emit('editDecisions')"
        >
          <Pencil class="h-4 w-4 mr-1.5" />
          Edit Decisions
        </Button>
      </div>
    </div>
  </div>
</template>
