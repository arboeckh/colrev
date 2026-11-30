<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { AlertTriangle, ExternalLink, Loader2, ShieldCheck, Tag } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import StepPageShell from '@/components/layout/StepPageShell.vue';
import ReleasePageHelp from './ReleasePageHelp.vue';
import { useProjectsStore } from '@/stores/projects';
import { useGitStore } from '@/stores/git';
import { useSyncStore } from '@/stores/sync';
import { usePendingChangesStore } from '@/stores/pendingChanges';
import { useConnectionStore } from '@/stores/connection';
import { useSyncGate } from '@/composables/useSyncGate';
import { releaseReadiness, unapprovedSummary } from '@/lib/approval';

const router = useRouter();
const projects = useProjectsStore();
const git = useGitStore();
const sync = useSyncStore();
const pending = usePendingChangesStore();
const connection = useConnectionStore();
const syncGate = useSyncGate();

const approveRoute = computed(() =>
  projects.currentProjectId ? `/project/${projects.currentProjectId}/approve` : '/',
);

const unapproved = computed(() =>
  unapprovedSummary({
    hasDevBranch: git.hasDevBranch,
    unapprovedCommits: git.devAheadOfMain,
    unsavedChanges: pending.pendingCount,
  }),
);
const hasUnapproved = computed(
  () => unapproved.value.kind === 'pending' || unapproved.value.kind === 'unsaved-only',
);

const readiness = computed(() =>
  releaseReadiness({ mainAhead: git.mainAhead, mainBehind: git.mainBehind }),
);

const readinessMessage = computed<string | null>(() => {
  const r = readiness.value;
  if (r.ready) return null;
  switch (r.reason) {
    case 'not-uploaded':
      return 'Your last approval is on this computer only. It is uploaded automatically; you can release once it is.';
    case 'behind':
      return 'A collaborator approved a newer version. Get it first, so that the release has their work too.';
    case 'diverged':
      return 'You and a collaborator both approved changes. Combine them first (see the banner above).';
  }
  return null;
});

const isUpdatingMain = ref(false);
async function updateApprovedVersion() {
  isUpdatingMain.value = true;
  try {
    await sync.fastForwardMainNow();
  } finally {
    isUpdatingMain.value = false;
  }
}

const newReleaseDisabledReason = computed<string | null>(() => {
  if (!connection.isOnline) return 'Requires internet';
  if (!git.isGitHubRemote) return 'Releases need a GitHub remote';
  if (syncGate.isBlocked.value) return syncGate.message.value;
  if (!readiness.value.ready) return readinessMessage.value;
  return null;
});

// Release dialog
const showReleaseDialog = ref(false);
const releaseBump = ref<'minor' | 'major'>('minor');
const releaseTitle = ref('');
const releaseNotes = ref('');
const isCreatingRelease = ref(false);

const releaseTag = computed(() => git.nextReleaseVersion(releaseBump.value));

function openReleaseDialog() {
  releaseBump.value = 'minor';
  releaseTitle.value = '';
  releaseNotes.value = '';
  showReleaseDialog.value = true;
}

async function submitRelease() {
  isCreatingRelease.value = true;
  try {
    const tag = releaseTag.value;
    const success = await git.createRelease({
      tagName: tag,
      name: releaseTitle.value || tag,
      body: releaseNotes.value,
    });
    if (success) {
      showReleaseDialog.value = false;
    }
  } finally {
    isCreatingRelease.value = false;
  }
}

function formatDate(dateStr: string) {
  return new Date(dateStr).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}
</script>

<template>
  <StepPageShell
    :step="null"
    subtitle="Permanent, citable versions of your approved review"
    :page-help="ReleasePageHelp"
  >
    <div class="p-6 max-w-3xl space-y-6" data-testid="release-page">
      <div class="rounded-md border border-border bg-card p-4 space-y-2">
        <div class="flex items-center gap-2">
          <ShieldCheck class="h-4 w-4 text-eucalyptus-700" />
          <span class="text-sm font-medium">Only approved changes are released</span>
        </div>
        <p class="text-sm text-muted-foreground max-w-prose">
          A release is a permanent, citable snapshot of the approved version of your
          review, published on GitHub. Work you have not approved stays out of it.
        </p>
        <div
          v-if="hasUnapproved"
          class="flex flex-wrap items-center gap-2 pt-1"
          data-testid="release-unapproved-note"
        >
          <AlertTriangle class="h-3.5 w-3.5 text-amber-600" />
          <span class="text-xs text-amber-700">
            <template v-if="unapproved.kind === 'pending'">
              {{ unapproved.unapprovedCommits }} change{{ unapproved.unapprovedCommits !== 1 ? 's are' : ' is' }}
              not approved yet and would not be in a release.
            </template>
            <template v-else-if="unapproved.kind === 'unsaved-only'">
              You have unsaved changes; they would not be in a release.
            </template>
          </span>
          <Button
            variant="outline"
            size="sm"
            class="h-7 text-xs"
            data-testid="release-go-to-approve"
            @click="router.push(approveRoute)"
          >
            Approve them first
          </Button>
        </div>
      </div>

      <!-- No remote at all -->
      <div
        v-if="!git.hasRemote"
        class="flex flex-col items-center justify-center py-8 text-center"
        data-testid="release-no-remote"
      >
        <Tag class="h-7 w-7 text-muted-foreground/30 mb-2" />
        <p class="text-sm text-muted-foreground">Releases need the review on GitHub</p>
        <p class="text-xs text-muted-foreground/60 mt-0.5">
          Push it to GitHub from the Overview to create citable releases.
        </p>
      </div>

      <template v-else>
        <div class="flex items-center justify-between gap-4">
          <h3 class="text-sm font-medium text-muted-foreground">Releases</h3>
          <Button
            size="sm"
            class="gap-1.5"
            data-testid="new-release-button"
            :disabled="newReleaseDisabledReason !== null"
            :title="newReleaseDisabledReason ?? undefined"
            @click="openReleaseDialog"
          >
            <Tag class="h-3.5 w-3.5" />
            New release
          </Button>
        </div>

        <div
          v-if="readinessMessage"
          class="flex flex-wrap items-center gap-2 text-xs text-amber-700"
          data-testid="release-not-ready"
        >
          <span>{{ readinessMessage }}</span>
          <Button
            v-if="!readiness.ready && readiness.reason === 'behind'"
            variant="outline"
            size="sm"
            class="h-7 text-xs"
            :disabled="isUpdatingMain || !connection.isOnline"
            data-testid="release-update-approved"
            @click="updateApprovedVersion"
          >
            <Loader2 v-if="isUpdatingMain" class="h-3.5 w-3.5 mr-1 animate-spin" />
            Get the newer version
          </Button>
        </div>

        <!-- Releases list -->
        <div v-if="git.isLoadingReleases || !git.releasesLoaded" class="flex items-center justify-center py-4">
          <Loader2 class="h-4 w-4 animate-spin text-muted-foreground" />
        </div>

        <!-- Releases are a GitHub feature. Saying "no releases yet" for a
             remote that can't have them invites the user to click a button
             that cannot work. -->
        <div v-else-if="!git.isGitHubRemote" class="flex flex-col items-center justify-center py-6 text-center">
          <Tag class="h-7 w-7 text-muted-foreground/30 mb-2" />
          <p class="text-sm text-muted-foreground">Releases need a GitHub remote</p>
          <p class="text-xs text-muted-foreground/60 mt-0.5">This review is hosted somewhere else, so citable releases aren't available</p>
        </div>

        <div
          v-else-if="git.releases.length === 0"
          class="flex flex-col items-center justify-center py-6 text-center"
          data-testid="release-empty"
        >
          <Tag class="h-7 w-7 text-muted-foreground/30 mb-2" />
          <p class="text-sm text-muted-foreground">No releases yet</p>
          <p class="text-xs text-muted-foreground/60 mt-0.5">Create one to get a citable record of the approved review</p>
        </div>

        <div v-else class="border border-border rounded-md overflow-hidden" data-testid="release-list">
          <a
            v-for="(release, index) in git.releases"
            :key="release.id"
            :href="release.htmlUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="flex items-center justify-between py-2 px-3 hover:bg-muted/40 transition-colors cursor-pointer no-underline text-inherit"
            :class="index > 0 ? 'border-t border-border' : ''"
            :data-testid="`release-${release.tagName}`"
          >
            <div class="flex items-center gap-2 min-w-0">
              <Tag class="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span class="font-mono text-sm font-medium">{{ release.tagName }}</span>
              <span v-if="release.name !== release.tagName" class="text-xs text-muted-foreground truncate">
                {{ release.name }}
              </span>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <span class="text-xs text-muted-foreground">{{ formatDate(release.createdAt) }}</span>
              <ExternalLink class="h-3 w-3 text-muted-foreground" />
            </div>
          </a>
        </div>
      </template>

      <!-- New release dialog -->
      <Dialog v-model:open="showReleaseDialog">
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create release</DialogTitle>
            <DialogDescription>
              Creates a permanent, citable release of the approved version of your review
              on GitHub. Changes not approved yet are not included.
            </DialogDescription>
          </DialogHeader>
          <div class="space-y-4 py-4">
            <p
              v-if="hasUnapproved"
              class="text-xs text-amber-700"
              data-testid="release-dialog-unapproved"
            >
              <template v-if="unapproved.kind === 'pending'">
                {{ unapproved.unapprovedCommits }} change{{ unapproved.unapprovedCommits !== 1 ? 's' : '' }}
                not approved yet will not be in this release.
              </template>
              <template v-else>Your unsaved changes will not be in this release.</template>
            </p>

            <!-- Version bump toggle -->
            <div class="space-y-2">
              <label class="text-sm font-medium">Version</label>
              <div class="flex items-center gap-2">
                <Button
                  :variant="releaseBump === 'minor' ? 'default' : 'outline'"
                  size="sm"
                  class="text-xs h-7"
                  @click="releaseBump = 'minor'"
                >
                  Minor ({{ git.nextReleaseVersion('minor') }})
                </Button>
                <Button
                  :variant="releaseBump === 'major' ? 'default' : 'outline'"
                  size="sm"
                  class="text-xs h-7"
                  @click="releaseBump = 'major'"
                >
                  Major ({{ git.nextReleaseVersion('major') }})
                </Button>
              </div>
              <p class="text-xs text-muted-foreground">
                <span class="font-mono">{{ releaseTag }}</span>
                — use minor for updates (e.g. added sources), major for significant new versions.
              </p>
            </div>

            <div class="space-y-2">
              <label class="text-sm font-medium">Title</label>
              <Input
                v-model="releaseTitle"
                :placeholder="releaseTag"
                :disabled="isCreatingRelease"
                data-testid="release-title-input"
              />
            </div>

            <div class="space-y-2">
              <label class="text-sm font-medium">Release notes <span class="text-muted-foreground font-normal">(optional)</span></label>
              <Textarea
                v-model="releaseNotes"
                placeholder="Describe what's changed..."
                :disabled="isCreatingRelease"
                rows="4"
                data-testid="release-notes-input"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" :disabled="isCreatingRelease" @click="showReleaseDialog = false">
              Cancel
            </Button>
            <Button
              :disabled="isCreatingRelease"
              data-testid="submit-create-release"
              @click="submitRelease"
            >
              <Loader2 v-if="isCreatingRelease" class="h-4 w-4 mr-2 animate-spin" />
              {{ isCreatingRelease ? 'Creating...' : `Create ${releaseTag}` }}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  </StepPageShell>
</template>
