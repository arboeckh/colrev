<script setup lang="ts">
import { computed } from 'vue';
import type { ReconciliationReviewerScreening } from '@/types/generated/rpc';

/**
 * What the ASReview stopping rule left unread, for a reconciliation: which
 * reviewers stopped, with how many records unread, and how many records
 * nobody read and are excluded as not screened.
 */
const props = defineProps<{
  screening: ReconciliationReviewerScreening[];
  /** Auto-resolved exclusions of records nobody screened. */
  notScreenedCount: number;
  solo: boolean;
}>();

const stopped = computed(() => props.screening.filter((entry) => entry.stopped && entry.stop));
const visible = computed(() => stopped.value.length > 0 || props.notScreenedCount > 0);
</script>

<template>
  <div
    v-if="visible"
    class="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground text-left space-y-1 w-full"
    data-testid="reconcile-not-screened-summary"
  >
    <p
      v-for="entry in stopped"
      :key="entry.role"
      :data-testid="`reconcile-stopped-${entry.role}`"
    >
      {{ entry.github_login }} stopped screening
      {{ entry.stop!.rule_fired
        ? `when the stopping rule fired (${entry.stop!.rule.n} irrelevant in a row)`
        : `before the stopping rule fired (${entry.stop!.consecutive_irrelevant} of ${entry.stop!.rule.n} irrelevant in a row)` }}, with
      {{ entry.stop!.not_screened_count }} record{{ entry.stop!.not_screened_count === 1 ? '' : 's' }} unread.
    </p>
    <p v-if="notScreenedCount > 0" data-testid="reconcile-not-screened-count">
      {{ notScreenedCount }} record{{ notScreenedCount === 1 ? '' : 's' }}
      {{ solo ? 'you did not read' : 'that neither reviewer read' }}
      {{ notScreenedCount === 1 ? 'is' : 'are' }} excluded as not screened (ASReview stopping rule).
    </p>
  </div>
</template>
