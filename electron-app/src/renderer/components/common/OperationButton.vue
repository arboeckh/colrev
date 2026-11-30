<script setup lang="ts">
import { ref, computed } from 'vue';
import { Play, Loader2, Lock } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import ProgressCircle from './ProgressCircle.vue';
import { useBackendStore } from '@/stores/backend';
import { useNotificationsStore } from '@/stores/notifications';
import { useReadOnly } from '@/composables/useReadOnly';

const props = defineProps<{
  operation: string;
  projectId: string;
  label?: string;
  runningLabel?: string;
  disabled?: boolean;
  params?: Record<string, unknown>;
  testId?: string;
  showProgress?: boolean;
  /** Runs before the operation; false cancels it (and reports why itself). */
  beforeRun?: () => Promise<boolean>;
}>();

const emit = defineEmits<{
  success: [result: unknown];
  error: [error: Error];
}>();

const backend = useBackendStore();
const notifications = useNotificationsStore();
const { isReadOnly, readOnlyReason } = useReadOnly();
const isRunning = ref(false);

const progressPct = computed(() =>
  props.showProgress && isRunning.value ? (backend.operationProgress ?? null) : null
);

async function run() {
  if (isRunning.value || props.disabled || !backend.isRunning || isReadOnly.value) return;
  // Store-level guard: another operation (possibly triggered from a different
  // surface) is already in flight — don't queue a second write.
  if (backend.runningOperation) return;

  isRunning.value = true;

  try {
    if (props.beforeRun && !(await props.beforeRun())) return;

    const result = await backend.callUntyped(props.operation, {
      project_id: props.projectId,
      ...props.params,
    });

    notifications.success(`${props.label || props.operation} completed`);
    emit('success', result);
  } catch (err) {
    const error = err instanceof Error ? err : new Error('Unknown error');
    notifications.error(`${props.label || props.operation} failed`, error.message);
    emit('error', error);
  } finally {
    isRunning.value = false;
  }
}
</script>

<template>
  <TooltipProvider v-if="isReadOnly">
    <Tooltip>
      <TooltipTrigger as-child>
        <Button
          disabled
          :data-testid="testId || `run-${operation}-button`"
        >
          <Lock class="h-4 w-4 mr-2" />
          {{ label || operation }}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        <p>{{ readOnlyReason }}</p>
      </TooltipContent>
    </Tooltip>
  </TooltipProvider>
  <Button
    v-else
    :disabled="disabled || isRunning || !backend.isRunning || backend.runningOperation !== null"
    :data-testid="testId || `run-${operation}-button`"
    @click="run"
  >
    <!-- Progress circle when percentage is known -->
    <ProgressCircle
      v-if="isRunning && progressPct !== null"
      :percentage="progressPct"
      :size="16"
      :stroke-width="2"
      class="mr-2"
    />
    <!-- Indeterminate spinner when running without percentage data -->
    <Loader2 v-else-if="isRunning" class="h-4 w-4 mr-2 animate-spin" />
    <Play v-else class="h-4 w-4 mr-2" />
    {{ isRunning && runningLabel ? runningLabel : (label || operation) }}
  </Button>
</template>
