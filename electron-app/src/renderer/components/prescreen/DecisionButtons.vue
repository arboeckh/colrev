<script setup lang="ts">
import { Check, X, Loader2, ArrowRight } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';

type DecisionState = 'undecided' | 'included' | 'excluded';

withDefaults(
  defineProps<{
    decision: DecisionState;
    disabled?: boolean;
    isSubmitting?: boolean;
    showKeyboardHints?: boolean;
    showSkipToNext?: boolean;
    /** Keep both buttons on a decided record, marking the current decision,
     * so it can be changed. */
    editable?: boolean;
    testIdPrefix?: string;
  }>(),
  {
    editable: false,
    disabled: false,
    isSubmitting: false,
    showKeyboardHints: true,
    showSkipToNext: false,
    testIdPrefix: 'prescreen',
  },
);

const emit = defineEmits<{
  (e: 'decide', decision: 'include' | 'exclude'): void;
  (e: 'skip-to-next'): void;
}>();
</script>

<template>
  <div
    class="flex flex-wrap items-center gap-2 w-full max-w-xl mx-auto shrink-0"
    :data-testid="`${testIdPrefix}-decision-bar`"
  >
    <template v-if="decision === 'undecided' || editable">
      <Button
        variant="outline"
        size="lg"
        class="flex-1 basis-[7rem] h-11 px-3 gap-1.5 text-base border-l-[3px] border-l-destructive hover:bg-destructive/5 hover:border-l-destructive"
        :class="decision === 'excluded' && 'bg-destructive/10 border-destructive/40 font-semibold'"
        :aria-pressed="editable ? decision === 'excluded' : undefined"
        :data-testid="`${testIdPrefix}-btn-exclude`"
        :disabled="disabled || isSubmitting"
        @click="emit('decide', 'exclude')"
      >
        <Loader2 v-if="isSubmitting" class="h-5 w-5 animate-spin" />
        <X v-else class="h-5 w-5 text-destructive" />
        <span>Exclude</span>
        <span
          v-if="showKeyboardHints"
          class="ml-1 text-[11px] text-muted-foreground font-normal"
        >&larr;</span>
      </Button>

      <Button
        variant="outline"
        size="lg"
        class="flex-1 basis-[7rem] h-11 px-3 gap-1.5 text-base border-l-[3px] border-l-green-600 hover:bg-green-600/5 hover:border-l-green-600"
        :class="decision === 'included' && 'bg-green-600/10 border-green-600/40 font-semibold'"
        :aria-pressed="editable ? decision === 'included' : undefined"
        :data-testid="`${testIdPrefix}-btn-include`"
        :disabled="disabled || isSubmitting"
        @click="emit('decide', 'include')"
      >
        <Loader2 v-if="isSubmitting" class="h-5 w-5 animate-spin" />
        <Check v-else class="h-5 w-5 text-green-600" />
        <span>Include</span>
        <span
          v-if="showKeyboardHints"
          class="ml-1 text-[11px] text-muted-foreground font-normal"
        >&rarr;</span>
      </Button>

      <Button
        v-if="editable && decision !== 'undecided' && showSkipToNext"
        variant="ghost"
        size="lg"
        class="basis-full h-9 text-muted-foreground hover:text-foreground"
        :data-testid="`${testIdPrefix}-btn-skip-to-undecided`"
        @click="emit('skip-to-next')"
      >
        <ArrowRight class="h-4 w-4" />
        Next undecided
      </Button>
    </template>

    <template v-else>
      <div
        class="flex-1 basis-[7rem] flex items-center justify-center gap-2 px-4 h-11 rounded-md border"
        :class="
          decision === 'included'
            ? 'bg-green-600/10 text-green-600 border-green-600/30 dark:text-green-500'
            : 'bg-destructive/10 text-destructive border-destructive/30'
        "
        :data-testid="`${testIdPrefix}-decision-indicator`"
      >
        <Check v-if="decision === 'included'" class="h-4 w-4" />
        <X v-else class="h-4 w-4" />
        <span class="font-medium text-sm">
          {{ decision === 'included' ? 'Included' : 'Excluded' }}
        </span>
      </div>

      <Button
        v-if="showSkipToNext"
        variant="outline"
        size="lg"
        class="flex-1 basis-[7rem]"
        :data-testid="`${testIdPrefix}-btn-skip-to-undecided`"
        @click="emit('skip-to-next')"
      >
        <ArrowRight class="h-4 w-4" />
        Next undecided
      </Button>
    </template>
  </div>
</template>
