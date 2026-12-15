<script setup lang="ts">
import { computed } from 'vue';
import { Check, X, Loader2, ArrowRight, Undo2 } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import type { ReconciliationPreviewItem } from '@/types/generated/rpc';
import { isNotScreened, reviewerStatusToDecision, type ReconcileKind } from './reconcile-utils';

type DecisionState = 'undecided' | 'included' | 'excluded';

const props = withDefaults(
  defineProps<{
    decision: DecisionState;
    reviewers: ReconciliationPreviewItem['reviewers'];
    kind: ReconcileKind;
    disabled?: boolean;
    isSubmitting?: boolean;
    showKeyboardHints?: boolean;
    showSkipToNext?: boolean;
    testIdPrefix?: string;
  }>(),
  {
    disabled: false,
    isSubmitting: false,
    showKeyboardHints: true,
    showSkipToNext: false,
    testIdPrefix: 'reconcile',
  },
);

const emit = defineEmits<{
  (e: 'decide', decision: 'include' | 'exclude'): void;
  (e: 'change'): void;
  (e: 'skip-to-next'): void;
}>();

const includeReviewers = computed(() =>
  props.reviewers.filter(
    (r) => reviewerStatusToDecision(r.status, props.kind) === 'include',
  ),
);

// A reviewer who never read the record (they stopped an ASReview-ranked
// prescreen before it) stands on the exclude side, marked as such.
const excludeReviewers = computed(() =>
  props.reviewers.filter(
    (r) =>
      reviewerStatusToDecision(r.status, props.kind) === 'exclude' || isNotScreened(r.status),
  ),
);
</script>

<template>
  <div
    class="flex items-center justify-center gap-4 shrink-0"
    :data-testid="`${testIdPrefix}-decision-bar`"
  >
    <template v-if="decision === 'undecided'">
      <Button
        variant="outline"
        size="lg"
        class="min-w-[200px] h-12 text-base border-l-[3px] border-l-destructive hover:bg-destructive/5 hover:border-l-destructive"
        :data-testid="`${testIdPrefix}-btn-exclude`"
        :disabled="disabled || isSubmitting"
        @click="emit('decide', 'exclude')"
      >
        <Loader2 v-if="isSubmitting" class="h-5 w-5 animate-spin" />
        <X v-else class="h-5 w-5 text-destructive" />
        <span>Exclude</span>
        <span
          v-for="reviewer in excludeReviewers"
          :key="reviewer.role"
          class="ml-1 text-[11px] px-1.5 py-0.5 rounded border border-border/60 text-muted-foreground font-normal"
          :data-testid="`${testIdPrefix}-btn-exclude-reviewer-${reviewer.role}`"
          :title="isNotScreened(reviewer.status) ? 'Never read this record: stopped screening before it (ASReview stopping rule)' : undefined"
        >
          @{{ reviewer.github_login }}<template v-if="isNotScreened(reviewer.status)"> · not screened</template>
        </span>
        <span
          v-if="showKeyboardHints"
          class="ml-1 text-[11px] text-muted-foreground font-normal"
        >&larr;</span>
      </Button>

      <Button
        variant="outline"
        size="lg"
        class="min-w-[200px] h-12 text-base border-l-[3px] border-l-green-600 hover:bg-green-600/5 hover:border-l-green-600"
        :data-testid="`${testIdPrefix}-btn-include`"
        :disabled="disabled || isSubmitting"
        @click="emit('decide', 'include')"
      >
        <Loader2 v-if="isSubmitting" class="h-5 w-5 animate-spin" />
        <Check v-else class="h-5 w-5 text-green-600" />
        <span>Include</span>
        <span
          v-for="reviewer in includeReviewers"
          :key="reviewer.role"
          class="ml-1 text-[11px] px-1.5 py-0.5 rounded border border-border/60 text-muted-foreground font-normal"
          :data-testid="`${testIdPrefix}-btn-include-reviewer-${reviewer.role}`"
        >
          @{{ reviewer.github_login }}
        </span>
        <span
          v-if="showKeyboardHints"
          class="ml-1 text-[11px] text-muted-foreground font-normal"
        >&rarr;</span>
      </Button>
    </template>

    <template v-else>
      <div
        class="flex items-center gap-2 px-4 py-2 rounded-md border"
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
        variant="outline"
        size="lg"
        :disabled="disabled"
        :data-testid="`${testIdPrefix}-btn-change`"
        @click="emit('change')"
      >
        <Undo2 class="h-4 w-4" />
        Change
      </Button>

      <Button
        v-if="showSkipToNext"
        variant="outline"
        size="lg"
        :data-testid="`${testIdPrefix}-btn-skip-to-undecided`"
        @click="emit('skip-to-next')"
      >
        <ArrowRight class="h-4 w-4" />
        Next undecided
      </Button>
    </template>
  </div>
</template>
