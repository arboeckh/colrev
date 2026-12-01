<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ArrowRight, CheckCircle2, Loader2, ShieldCheck, Tag } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import StepPageShell from '@/components/layout/StepPageShell.vue';
import ApprovePageHelp from './ApprovePageHelp.vue';
import { useProjectsStore } from '@/stores/projects';
import { useGitStore } from '@/stores/git';
import { usePendingChangesStore } from '@/stores/pendingChanges';
import { useConnectionStore } from '@/stores/connection';
import { useSyncGate } from '@/composables/useSyncGate';
import { ensureWorkingBranch } from '@/composables/useManagedTaskAccess';
import {
  approvalFunnel,
  approvedRecordCount,
  readyToApproveCount,
  readyToApproveSubject,
  unapprovedRecordCount,
  unapprovedSummary,
} from '@/lib/approval';

const router = useRouter();
const projects = useProjectsStore();
const git = useGitStore();
const pending = usePendingChangesStore();
const connection = useConnectionStore();
const syncGate = useSyncGate();

const offlineTooltip = 'Requires internet';

const releaseRoute = computed(() =>
  projects.currentProjectId ? `/project/${projects.currentProjectId}/release` : undefined,
);

const summary = computed(() =>
  unapprovedSummary({
    hasDevBranch: git.hasDevBranch,
    unapprovedCommits: git.devAheadOfMain,
    unsavedChanges: pending.pendingCount,
  }),
);

const funnel = computed(() => approvalFunnel(git.branchDelta));

// Records that have passed every step: what waits at this step.
const readyCount = computed(() => readyToApproveCount(git.branchDelta));
// Every record new, moved on or gone since the approved version. Approving
// takes all of them along, not only the ones that have reached this step.
const unapprovedCount = computed(() => unapprovedRecordCount(git.branchDelta));
// New or moved-on records that have not reached this step: excluded, or still
// at an earlier one. Removed records are listed on their own.
const otherUnapprovedCount = computed(() => {
  const delta = git.branchDelta;
  if (!delta) return 0;
  return delta.new_record_count + delta.changed_record_count - (readyCount.value ?? 0);
});
const approvedCount = computed(() => approvedRecordCount(git.branchDelta));
const approveLabel = computed(() => {
  const ready = readyToApproveSubject(git.branchDelta);
  return ready ? `Approve ${ready}` : 'Approve changes';
});

const isApproving = ref(false);

const approveDisabledReason = computed<string | null>(() => {
  if (!connection.isOnline) return offlineTooltip;
  if (syncGate.isBlocked.value) return syncGate.message.value;
  return null;
});

async function approve() {
  if (isApproving.value) return;
  isApproving.value = true;
  try {
    // Approving moves committed work only, so what is unsaved is saved first:
    // the user asked for their work to be approved, not part of it.
    const saved = await pending.saveIfPending('Save before approving');
    if (!saved) return;
    await git.mergeDevIntoMain();
    // mergeDevIntoMain ends on main; work carries on in the working copy.
    if (git.isOnMain) {
      await ensureWorkingBranch();
    }
  } finally {
    isApproving.value = false;
  }
}
</script>

<template>
  <StepPageShell
    step="approve"
    subtitle="Make your work the approved version of the review"
    :page-help="ApprovePageHelp"
    :next-override="releaseRoute"
    next-label="Go to Release"
  >
    <div class="p-6 max-w-3xl space-y-6" data-testid="approve-page">
      <p class="text-sm text-muted-foreground max-w-prose">
        You work in a working copy of the review. Approving makes it the
        <span class="text-foreground font-medium">approved version</span>: the one
        collaborators start from, and the only one a release is made from. Approving
        does not publish anything or freeze it; you can approve as often as you like.
      </p>

      <!-- No working copy apart from the approved version -->
      <div
        v-if="summary.kind === 'no-working-copy'"
        class="rounded-md border border-border/50 bg-muted/30 p-4 text-sm text-muted-foreground"
        data-testid="approve-no-working-copy"
      >
        This review has no working copy yet, so there is nothing to approve. It is
        created when you open a pipeline step.
      </div>

      <template v-else>
        <div v-if="git.isLoadingDelta && !git.branchDelta" class="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 class="h-3.5 w-3.5 animate-spin" />
          Checking what is not approved yet…
        </div>

        <!-- Something waits for approval -->
        <div
          v-if="summary.kind === 'pending'"
          class="rounded-md border border-border p-4 space-y-4"
          data-testid="approve-pending"
        >
          <div v-if="readyCount" class="space-y-1">
            <div class="flex items-baseline gap-2">
              <span class="text-2xl font-semibold" data-testid="approve-ready-count">
                {{ readyCount }}
              </span>
              <span class="text-sm text-muted-foreground">
                record{{ readyCount !== 1 ? 's have' : ' has' }} passed every step and
                {{ readyCount !== 1 ? 'wait' : 'waits' }} for approval
              </span>
            </div>
            <p v-if="otherUnapprovedCount > 0" class="text-xs text-muted-foreground" data-testid="approve-other-records">
              Approving also takes along {{ otherUnapprovedCount }} other new or changed
              record{{ otherUnapprovedCount !== 1 ? 's' : '' }}: excluded, or still on
              {{ otherUnapprovedCount !== 1 ? 'their' : 'its' }} way through the earlier steps.
            </p>
          </div>
          <div v-else class="space-y-1" data-testid="approve-unapproved-other">
            <p class="text-sm">Changes not approved yet</p>
            <p v-if="unapprovedCount === 0" class="text-xs text-muted-foreground">
              No record is new or has moved on. The changes are to something else, such as
              the definition, the settings or record details.
            </p>
            <p v-else-if="otherUnapprovedCount > 0" class="text-xs text-muted-foreground" data-testid="approve-none-ready">
              No record has passed every step yet. {{ otherUnapprovedCount }}
              record{{ otherUnapprovedCount !== 1 ? 's are' : ' is' }} new or changed: excluded,
              or still on {{ otherUnapprovedCount !== 1 ? 'their' : 'its' }} way through the earlier steps.
            </p>
          </div>

          <p v-if="summary.unsavedChanges > 0" class="text-xs text-muted-foreground" data-testid="approve-unsaved-note">
            {{ summary.unsavedChanges }} unsaved change{{ summary.unsavedChanges !== 1 ? 's are' : ' is' }}
            saved first.
          </p>

          <div v-if="approvedCount !== null" class="text-sm text-muted-foreground" data-testid="approve-approved-count">
            <span v-if="approvedCount > 0">
              <span class="text-foreground font-medium">{{ approvedCount }}</span>
              record{{ approvedCount !== 1 ? 's' : '' }} already in the approved version.
            </span>
            <span v-else>No records in the approved version yet.</span>
          </div>

          <!-- New records and how far they got -->
          <div v-if="funnel" data-testid="approve-funnel">
            <div class="text-[11px] text-muted-foreground mb-1.5">
              +{{ funnel.newRecords }} new record{{ funnel.newRecords !== 1 ? 's' : '' }}, and how far they got
            </div>
            <div class="flex items-center gap-1">
              <template v-for="(stage, i) in funnel.stages" :key="stage.label">
                <ArrowRight v-if="i > 0" class="h-3 w-3 text-muted-foreground/40 shrink-0" />
                <div class="flex flex-col items-center gap-0.5">
                  <div
                    class="rounded-full px-2.5 pb-1 leading-none"
                    :class="stage.count > 0 ? 'bg-muted/60 text-foreground' : 'bg-muted/30 text-muted-foreground/40'"
                  >
                    <span class="text-[10px] leading-none">{{ stage.label }}</span>
                  </div>
                  <span
                    class="text-[10px] leading-none tabular-nums"
                    :class="stage.count > 0 ? 'text-muted-foreground' : 'text-muted-foreground/40'"
                  >{{ stage.count }}</span>
                </div>
              </template>
            </div>
          </div>

          <div v-if="git.branchDelta && git.branchDelta.removed_record_count > 0" class="text-xs text-red-500">
            -{{ git.branchDelta.removed_record_count }} removed
          </div>

          <div class="pt-1 space-y-1.5">
            <Button
              :disabled="isApproving || approveDisabledReason !== null"
              :title="approveDisabledReason ?? undefined"
              data-testid="approve-changes"
              @click="approve"
            >
              <Loader2 v-if="isApproving" class="h-4 w-4 mr-2 animate-spin" />
              <ShieldCheck v-else class="h-4 w-4 mr-2" />
              {{ isApproving ? 'Approving…' : approveLabel }}
            </Button>
            <p v-if="syncGate.isBlocked.value" class="text-xs text-amber-600" data-testid="approve-sync-blocked">
              {{ syncGate.message.value }}
            </p>
          </div>
        </div>

        <!-- Only unsaved work: it has to be saved before it can be approved -->
        <div
          v-else-if="summary.kind === 'unsaved-only'"
          class="rounded-md border border-border p-4 space-y-3"
          data-testid="approve-unsaved-only"
        >
          <p class="text-sm">
            {{ summary.unsavedChanges }} unsaved change{{ summary.unsavedChanges !== 1 ? 's' : '' }},
            nothing else to approve.
          </p>
          <Button
            :disabled="isApproving || approveDisabledReason !== null"
            :title="approveDisabledReason ?? undefined"
            data-testid="approve-changes"
            @click="approve"
          >
            <ShieldCheck class="h-4 w-4 mr-2" />
            Save and approve
          </Button>
        </div>

        <!-- Everything approved -->
        <div
          v-else-if="summary.kind === 'all-approved'"
          class="rounded-md border border-border/50 bg-muted/30 p-4 space-y-3"
          data-testid="approve-all-approved"
        >
          <div class="flex items-center gap-2">
            <CheckCircle2 class="h-4 w-4 text-green-600" />
            <span class="text-sm">Everything is approved.</span>
          </div>
          <p class="text-xs text-muted-foreground">
            To make a permanent, citable version of the approved review, create a release.
          </p>
          <Button
            v-if="releaseRoute"
            variant="outline"
            size="sm"
            data-testid="approve-go-to-release"
            @click="router.push(releaseRoute)"
          >
            <Tag class="h-3.5 w-3.5 mr-1.5" />
            Go to Release
          </Button>
        </div>
      </template>
    </div>
  </StepPageShell>
</template>
