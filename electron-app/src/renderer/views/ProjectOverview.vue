<script setup lang="ts">
import { ref, computed } from 'vue';
import { useRouter } from 'vue-router';
import {
  Github,
  Globe,
  ExternalLink,
  Loader2,
  HardDrive,
  Tag,
  ShieldCheck,
  CheckCircle2,
  Info,
  HelpCircle,
  UserPlus,
  User,
  Search,
  FileText,
} from 'lucide-vue-next';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import StepPageShell from '@/components/layout/StepPageShell.vue';
import CollaboratorInviteForm from '@/components/common/CollaboratorInviteForm.vue';
import RepoVisibilityToggle from '@/components/common/RepoVisibilityToggle.vue';
import OverviewPageHelp from './OverviewPageHelp.vue';
import { useProjectsStore } from '@/stores/projects';
import { useAuthStore } from '@/stores/auth';
import { useGitStore } from '@/stores/git';
import { useNotificationsStore } from '@/stores/notifications';
import { useConnectionStore } from '@/stores/connection';
import { useReviewDefinitionStore } from '@/stores/reviewDefinition';
import { WORKFLOW_STEPS } from '@/types/project';
import { stepForOperation } from '@/lib/stepStatus';
import { readyToApproveSubject } from '@/lib/approval';
import { isDefinitionEmpty } from '@/lib/reviewDefinition';

const router = useRouter();
const projects = useProjectsStore();
const reviewDefinition = useReviewDefinitionStore();
const auth = useAuthStore();
const git = useGitStore();
const notifications = useNotificationsStore();
const connection = useConnectionStore();

const offlineTooltip = 'Requires internet';

// next_operation is engine-derived; map it to the hosting UI step via the
// shared status module.
const nextStep = computed(() => stepForOperation(projects.nextOperation, WORKFLOW_STEPS));

// A review with nothing in it has no engine-derived next operation, which left
// the header with no forward action at all. In that state the header follows
// the get-started checklist: the definition while it is still blank, search
// after that.
const firstRunCta = computed<{ route: string; label: string } | undefined>(() => {
  if (!isEmptyReview.value) return undefined;
  if (definitionState.value === 'empty') {
    return { route: definitionRoute.value, label: 'Start with Definition' };
  }
  // Hold the button back while the definition is still loading, rather than
  // showing Search and then swapping it out a moment later.
  if (definitionState.value === 'unknown' && reviewDefinition.isLoading) return undefined;
  return { route: searchRoute.value, label: 'Start with Search' };
});

// The pipeline has nothing left to run, but work waits for approval: the
// header points at the Approve step, the end of the pipeline.
const approveCta = computed<{ route: string; label: string } | undefined>(() => {
  if (nextStep.value || isEmptyReview.value || approvalState.value.kind === 'all-approved') {
    return undefined;
  }
  return { route: approveRoute.value, label: 'Continue to Approve' };
});

const nextStepRoute = computed(() => {
  if (!projects.currentProjectId) return undefined;
  if (!nextStep.value) return firstRunCta.value?.route ?? approveCta.value?.route;
  return `/project/${projects.currentProjectId}/${nextStep.value.route}`;
});

const nextStepLabel = computed(() => {
  if (!nextStep.value) return firstRunCta.value?.label ?? approveCta.value?.label;
  return `Continue to ${nextStep.value.label}`;
});

// Push to GitHub dialog state
const showPushDialog = ref(false);
const pushRepoName = ref('');
const isPushPrivate = ref(true);
const isPushing = ref(false);

// Remote status helpers
const remoteUrl = computed(() => git.remoteUrl);
// Collaborators and releases both need a remote to exist at all; the GitHub
// API calls behind them are gated separately on `git.isGitHubRemote`. This
// used to be *named* isGitHubRemote while only testing for a remote, which is
// how a local path ended up rendered as a GitHub repo link.
const hasRemote = computed(() => !!remoteUrl.value);
const gitHubUrl = computed(() => {
  if (!git.isGitHubRemote || !remoteUrl.value) return null;
  return remoteUrl.value
    .replace(/\.git$/, '')
    .replace(/^git@github\.com:/, 'https://github.com/');
});

function openPushDialog() {
  pushRepoName.value = projects.currentProjectId || '';
  isPushPrivate.value = true;
  showPushDialog.value = true;
}

async function pushToGitHub() {
  if (!pushRepoName.value || !projects.currentProject) return;
  isPushing.value = true;
  try {
    const result = await window.github.createRepoAndPush({
      repoName: pushRepoName.value,
      projectPath: projects.currentProject.path,
      isPrivate: isPushPrivate.value,
    });
    if (result.success) {
      notifications.success('Pushed to GitHub', `Repository created at ${result.htmlUrl}`);
      showPushDialog.value = false;
      await git.refreshStatus();
    } else {
      notifications.error('Push failed', result.error || 'Unknown error');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    notifications.error('Push failed', msg);
  } finally {
    isPushing.value = false;
  }
}

// Collaborators
import type { GitHubCollaborator, PendingRepoInvitation } from '@/types/window';

const collaborators = ref<GitHubCollaborator[]>([]);
const pendingInvitations = ref<PendingRepoInvitation[]>([]);
const isLoadingCollaborators = ref(false);
const showInviteForm = ref(false);
const inviteUsername = ref('');
const isInviting = ref(false);

const excludeInviteLogins = computed(() => [
  ...collaborators.value.map((collab) => collab.login),
  ...pendingInvitations.value.map((invitation) => invitation.inviteeLogin),
]);

async function loadCollaborators() {
  if (!remoteUrl.value) return;
  isLoadingCollaborators.value = true;
  try {
    const [collabResult, invResult] = await Promise.all([
      window.github.listCollaborators({ remoteUrl: remoteUrl.value }),
      window.github.listPendingInvitations({ remoteUrl: remoteUrl.value }),
    ]);
    if (collabResult.success) {
      collaborators.value = collabResult.collaborators;
    }
    if (invResult.success) {
      // Filter out anyone who's already in the collaborators list
      const collabLogins = new Set(collaborators.value.map((c) => c.login));
      pendingInvitations.value = invResult.invitations.filter(
        (inv) => !collabLogins.has(inv.inviteeLogin),
      );
    }
  } finally {
    isLoadingCollaborators.value = false;
  }
}

async function inviteCollaborator() {
  if (!inviteUsername.value || !remoteUrl.value) return;
  isInviting.value = true;
  try {
    const result = await window.github.addCollaborator({
      remoteUrl: remoteUrl.value,
      username: inviteUsername.value,
    });
    if (result.success) {
      const msg = result.invited
        ? `Invitation sent to ${inviteUsername.value}`
        : `${inviteUsername.value} is already a collaborator`;
      notifications.success('Collaborator added', msg);
      inviteUsername.value = '';
      showInviteForm.value = false;
      await loadCollaborators();
    } else {
      notifications.error('Invite failed', result.error || 'Unknown error');
    }
  } catch (err) {
    notifications.error('Invite failed', err instanceof Error ? err.message : 'Unknown error');
  } finally {
    isInviting.value = false;
  }
}

// Load collaborators on mount (fire-and-forget)
loadCollaborators();

// What waits on the Approve step, for the summary that links there.
const approveRoute = computed(() =>
  projects.currentProjectId ? `/project/${projects.currentProjectId}/approve` : '/',
);
const releaseRoute = computed(() =>
  projects.currentProjectId ? `/project/${projects.currentProjectId}/release` : '/',
);
// What the Approve step holds. Records count there once they have passed every
// step: work still on its way through the pipeline is not approved either, but
// it is not waiting for approval. Once the pipeline has reached Approve with no
// record that passed every step (all excluded, or only the settings changed),
// there are still changes to approve.
const approvalState = computed<
  | { kind: 'all-approved' }
  | { kind: 'ready' | 'changes' | 'in-progress'; text: string }
>(() => {
  if (!git.hasDevBranch || git.devAheadOfMain === 0) return { kind: 'all-approved' };
  const ready = readyToApproveSubject(git.branchDelta);
  if (ready) return { kind: 'ready', text: `${ready} ready to approve` };
  if (projects.getStepStatus('approve') === 'active') {
    return { kind: 'changes', text: 'Changes not approved yet' };
  }
  return { kind: 'in-progress', text: 'No records have reached Approve yet' };
});
const unapprovedText = computed(() => {
  const state = approvalState.value;
  return state.kind === 'ready' || state.kind === 'changes' ? state.text : null;
});
const latestRelease = computed(() => git.releases[0] ?? null);

/**
 * A review with no records anywhere yet.
 *
 * The generic Overview has nothing to say in this state — it reported "All
 * changes published, your review is up to date", which is true and useless,
 * and the "Continue to …" header CTA is absent because the engine has no next
 * operation to point at. A first-time user was left with no action on the
 * first screen inside their own review.
 */
const isEmptyReview = computed(() => (projects.currentStatus?.total_records ?? 0) === 0);

const searchRoute = computed(() =>
  projects.currentProjectId ? `/project/${projects.currentProjectId}/search` : '/',
);

const definitionRoute = computed(() =>
  projects.currentProjectId ? `/project/${projects.currentProjectId}/review-definition` : '/',
);

/**
 * Whether the research question and criteria have been written down yet.
 * `unknown` until this project's definition has loaded — the store can still
 * hold the previously opened project's, which would otherwise show a freshly
 * created review as already defined.
 */
const definitionState = computed<'unknown' | 'empty' | 'defined'>(() => {
  const definition = reviewDefinition.definition;
  if (!definition || reviewDefinition.loadedProjectId !== projects.currentProjectId) {
    return 'unknown';
  }
  return isDefinitionEmpty(definition) ? 'empty' : 'defined';
});

// Fire-and-forget, like collaborators below; only the get-started checklist
// reads it.
reviewDefinition.loadDefinition();

</script>

<template>
  <TooltipProvider :delay-duration="300">
    <StepPageShell
      :step="null"
      subtitle="Your literature review at a glance"
      :page-help="OverviewPageHelp"
      :next-override="nextStepRoute"
      :next-label="nextStepLabel"
    >
      <div class="p-6 max-w-4xl space-y-6">

        <!-- First run: the review has no records, so give it the actions that
             matter instead of a publishing panel with nothing to say. The
             definition comes first but is not a gate — search works without
             it, so its button stays available either way. -->
        <div
          v-if="isEmptyReview"
          class="rounded-md border border-border bg-card p-6"
          data-testid="overview-get-started"
        >
          <h3 class="text-lg font-medium mb-4">Get started</h3>
          <ol class="space-y-5">
            <li class="flex gap-4" data-testid="overview-step-definition" :data-state="definitionState">
              <div
                class="h-6 w-6 shrink-0 rounded-full flex items-center justify-center text-xs font-medium"
                :class="definitionState === 'defined' ? 'text-green-600' : 'bg-muted text-muted-foreground'"
              >
                <CheckCircle2 v-if="definitionState === 'defined'" class="h-5 w-5" />
                <span v-else>1</span>
              </div>
              <div class="min-w-0 flex-1">
                <h4 class="text-sm font-medium mb-1">Define your review</h4>
                <p class="text-sm text-muted-foreground max-w-prose mb-3">
                  <template v-if="definitionState === 'defined'">
                    Your research question and criteria are written down. You can refine
                    them at any time.
                  </template>
                  <template v-else>
                    Write down your research question and the inclusion and exclusion
                    criteria. They shape what you search for and what you keep when
                    screening.
                  </template>
                </p>
                <Button
                  :variant="definitionState === 'defined' ? 'outline' : 'default'"
                  size="sm"
                  data-testid="overview-define-review"
                  @click="router.push(definitionRoute)"
                >
                  <FileText class="h-4 w-4 mr-2" />
                  {{ definitionState === 'defined' ? 'Edit definition' : 'Define review' }}
                </Button>
              </div>
            </li>

            <li class="flex gap-4" data-testid="overview-step-search">
              <div
                class="h-6 w-6 shrink-0 rounded-full bg-muted text-muted-foreground flex items-center justify-center text-xs font-medium"
              >
                2
              </div>
              <div class="min-w-0 flex-1">
                <h4 class="text-sm font-medium mb-1">Add a search source</h4>
                <p class="text-sm text-muted-foreground max-w-prose mb-3">
                  A review begins by collecting candidate papers. Add a search source — a
                  database like PubMed or OpenAlex, or a file you exported from one — and
                  CoLRev pulls the results in, cleans them up and removes duplicates.
                </p>
                <Button
                  :variant="definitionState === 'empty' ? 'outline' : 'default'"
                  size="sm"
                  data-testid="overview-add-first-source"
                  @click="router.push(searchRoute)"
                >
                  <Search class="h-4 w-4 mr-2" />
                  Add a search source
                </Button>
              </div>
            </li>
          </ol>
        </div>

        <!-- Approval and releases: the actions live on their own pages (the
             Approve step and Release); this only says where things stand. -->
        <div v-if="!isEmptyReview" class="space-y-3" data-testid="overview-approval">
          <h3 class="text-sm font-medium text-muted-foreground">Approval and releases</h3>

          <div class="rounded-md border border-border/50 p-3 flex items-center justify-between gap-3">
            <div class="flex items-center gap-2 text-sm">
              <template v-if="unapprovedText">
                <ShieldCheck class="h-4 w-4 text-amber-600 shrink-0" />
                <span data-testid="overview-unapproved">{{ unapprovedText }}</span>
              </template>
              <template v-else-if="approvalState.kind === 'in-progress'">
                <ShieldCheck class="h-4 w-4 text-muted-foreground shrink-0" />
                <span class="text-muted-foreground" data-testid="overview-none-ready">{{ approvalState.text }}</span>
              </template>
              <template v-else>
                <CheckCircle2 class="h-4 w-4 text-green-600 shrink-0" />
                <span class="text-muted-foreground" data-testid="overview-all-approved">Everything is approved</span>
              </template>
            </div>
            <Button
              variant="outline"
              size="sm"
              class="h-7 text-xs shrink-0"
              data-testid="overview-go-to-approve"
              @click="router.push(approveRoute)"
            >
              Go to Approve
            </Button>
          </div>

          <div
            v-if="hasRemote"
            class="rounded-md border border-border/50 p-3 flex items-center justify-between gap-3"
          >
            <div class="flex items-center gap-2 text-sm">
              <Tag class="h-4 w-4 text-muted-foreground shrink-0" />
              <span v-if="latestRelease" data-testid="overview-latest-release">
                Latest release
                <span class="font-mono font-medium">{{ latestRelease.tagName }}</span>
              </span>
              <span v-else class="text-muted-foreground">No releases yet</span>
            </div>
            <Button
              variant="outline"
              size="sm"
              class="h-7 text-xs shrink-0"
              data-testid="overview-go-to-release"
              @click="router.push(releaseRoute)"
            >
              Go to Release
            </Button>
          </div>
        </div>

        <Separator />

        <!-- Repository / Sharing section -->
        <div class="space-y-4">
          <h3 class="text-sm font-medium text-muted-foreground">Repository / Sharing</h3>

          <!-- Remote status -->
          <div class="flex items-center gap-2 text-sm flex-wrap">
            <template v-if="gitHubUrl">
              <a
                :href="gitHubUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground transition-colors"
                data-testid="github-repo-link"
              >
                <Github class="h-4 w-4" />
                {{ gitHubUrl.replace('https://github.com/', '') }}
                <ExternalLink class="h-3 w-3" />
              </a>
            </template>
            <template v-else-if="remoteUrl">
              <Globe class="h-4 w-4 text-muted-foreground" />
              <span class="text-muted-foreground">{{ remoteUrl }}</span>
            </template>
            <template v-else>
              <span class="inline-flex items-center gap-1.5 text-muted-foreground text-xs">
                <HardDrive class="h-3.5 w-3.5" />
                Local only
              </span>
              <Tooltip>
                <TooltipTrigger as-child>
                  <HelpCircle class="h-3.5 w-3.5 text-muted-foreground/50 cursor-help" />
                </TooltipTrigger>
                <TooltipContent side="bottom" class="max-w-[240px]">
                  <p class="text-xs">This review only exists on your computer. Push to GitHub to back it up and collaborate with others.</p>
                </TooltipContent>
              </Tooltip>
              <Button
                v-if="auth.isAuthenticated"
                variant="outline"
                size="sm"
                class="h-7 text-xs"
                data-testid="push-to-github-button"
                :disabled="!connection.isOnline"
                :title="connection.isOnline ? undefined : offlineTooltip"
                @click="openPushDialog"
              >
                <Github class="h-3.5 w-3.5 mr-1" />
                Push to GitHub
              </Button>
            </template>
          </div>

          <!-- Collaborators (GitHub only) -->
          <div v-if="hasRemote" class="space-y-3">
            <div class="flex items-center justify-between">
              <div class="flex items-center gap-2">
                <h4 class="text-sm font-medium text-muted-foreground">Collaborators</h4>
                <Badge v-if="collaborators.length > 0" variant="secondary" class="text-xs">
                  {{ collaborators.length }}
                </Badge>
              </div>
              <Button
                v-if="!showInviteForm"
                variant="ghost"
                size="sm"
                class="gap-1.5 text-xs h-7"
                :disabled="!connection.isOnline"
                :title="connection.isOnline ? undefined : offlineTooltip"
                @click="showInviteForm = true"
              >
                <UserPlus class="h-3.5 w-3.5" />
                Invite
              </Button>
            </div>

            <CollaboratorInviteForm
              v-if="showInviteForm"
              v-model="inviteUsername"
              :remote-url="remoteUrl!"
              :exclude-logins="excludeInviteLogins"
              :disabled="!connection.isOnline"
              :is-inviting="isInviting"
              send-label="Send"
              placeholder="GitHub username..."
              @submit="inviteCollaborator"
              @cancel="showInviteForm = false; inviteUsername = ''"
            />

            <!-- Collaborator list -->
            <div v-if="isLoadingCollaborators" class="flex items-center gap-2 text-xs text-muted-foreground py-2">
              <Loader2 class="h-3.5 w-3.5 animate-spin" />
              Loading collaborators...
            </div>

            <div v-else-if="collaborators.length > 0 || pendingInvitations.length > 0" class="flex flex-wrap gap-3">
              <!-- Active collaborators -->
              <Tooltip v-for="collab in collaborators" :key="collab.login">
                <TooltipTrigger as-child>
                  <div class="flex items-center gap-1.5 cursor-default">
                    <Avatar class="h-6 w-6 shrink-0">
                      <AvatarImage :src="collab.avatarUrl" />
                      <AvatarFallback class="text-[9px] bg-muted">
                        <User class="h-3 w-3" />
                      </AvatarFallback>
                    </Avatar>
                    <span class="text-xs text-muted-foreground">{{ collab.login }}</span>
                  </div>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <p class="text-xs">{{ collab.name || collab.login }}</p>
                </TooltipContent>
              </Tooltip>

              <!-- Pending invitations -->
              <Tooltip v-for="inv in pendingInvitations" :key="`pending-${inv.id}`">
                <TooltipTrigger as-child>
                  <div class="flex items-center gap-1.5 cursor-default opacity-50">
                    <Avatar class="h-6 w-6 shrink-0 ring-1 ring-dashed ring-amber-400/50">
                      <AvatarImage :src="inv.inviteeAvatarUrl" />
                      <AvatarFallback class="text-[9px] bg-muted">
                        <User class="h-3 w-3" />
                      </AvatarFallback>
                    </Avatar>
                    <span class="text-xs text-muted-foreground">{{ inv.inviteeLogin }}</span>
                    <Badge variant="outline" class="text-[9px] px-1 py-0 text-amber-500 border-amber-500/30">
                      pending
                    </Badge>
                  </div>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <p class="text-xs">Invitation sent — waiting for {{ inv.inviteeLogin }} to accept</p>
                </TooltipContent>
              </Tooltip>
            </div>

            <div v-else class="text-xs text-muted-foreground py-1">
              No collaborators yet. Invite someone to start collaborating.
            </div>
          </div>

          <!-- No GitHub remote -->
          <div v-if="!remoteUrl" class="flex items-center gap-2 text-xs text-muted-foreground">
            <Info class="h-3.5 w-3.5" />
            Connect to GitHub to collaborate with others and create citable releases.
          </div>
        </div>

        <!-- Push to GitHub Dialog -->
        <Dialog v-model:open="showPushDialog">
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Push to GitHub</DialogTitle>
              <DialogDescription>
                Create a GitHub repository and push this review. This enables collaboration and backup.
              </DialogDescription>
            </DialogHeader>
            <div class="space-y-4 py-4">
              <div class="space-y-2">
                <label class="text-sm font-medium">Repository Name</label>
                <Input
                  v-model="pushRepoName"
                  placeholder="my-literature-review"
                  :disabled="isPushing"
                  data-testid="push-repo-name-input"
                />
              </div>
              <RepoVisibilityToggle
                v-model="isPushPrivate"
                :disabled="isPushing"
                test-id="push-toggle-visibility"
              />
            </div>
            <DialogFooter>
              <Button variant="outline" :disabled="isPushing" @click="showPushDialog = false">
                Cancel
              </Button>
              <Button :disabled="isPushing || !pushRepoName" data-testid="submit-push-to-github" @click="pushToGitHub">
                <Loader2 v-if="isPushing" class="h-4 w-4 mr-2 animate-spin" />
                {{ isPushing ? 'Pushing...' : 'Push to GitHub' }}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

      </div>
    </StepPageShell>
  </TooltipProvider>
</template>
