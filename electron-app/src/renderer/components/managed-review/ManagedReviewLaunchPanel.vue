<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { AlertTriangle, ArrowRight, CheckCircle2, Loader2, UserPlus } from 'lucide-vue-next';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { ReviewerSelector } from '@/components/common';
import CollaboratorInviteForm from '@/components/common/CollaboratorInviteForm.vue';
import { CriteriaList } from '@/components/review-definition';
import { useBackendStore } from '@/stores/backend';
import { useProjectsStore } from '@/stores/projects';
import { useNotificationsStore } from '@/stores/notifications';
import { useAuthStore } from '@/stores/auth';
import { useGitStore } from '@/stores/git';
import { useReviewDefinitionStore } from '@/stores/reviewDefinition';
import { useConnectionStore } from '@/stores/connection';
import { useManagedReviewStore } from '@/stores/managedReview';
import { useReadOnly } from '@/composables/useReadOnly';
import { useReconcileGate } from '@/composables/useReconcileGate';
import { isSoloTask } from '@/composables/useSoloReviewFinish';
import { mapReadinessIssues, type MappedIssue } from './launch-readiness';
import { useSyncStore } from '@/stores/sync';
import { resolveNextStepRoute } from '@/lib/stepPageShell';
import { WORKFLOW_STEPS } from '@/types/project';
import type {
  GetManagedReviewTaskReadinessResponse,
  ManagedReviewTask,
  PrescreenSettings,
} from '@/types/generated/rpc';
import type { GitHubCollaborator } from '@/types/window';

const props = defineProps<{
  kind: 'prescreen' | 'screen';
  /** A solo finish is under way (`useSoloReviewFinish`). */
  finishing?: boolean;
}>();

const emit = defineEmits<{
  taskCreated: [];
  navigateReview: [];
  /** Reconcile a pair's task; finish (apply the decisions of) a solo one. */
  navigateReconcile: [];
  reviewModeChange: [mode: 'pair' | 'alone'];
}>();

const backend = useBackendStore();
const projects = useProjectsStore();
const notifications = useNotificationsStore();
const auth = useAuthStore();
const git = useGitStore();
const sync = useSyncStore();
const reviewDefStore = useReviewDefinitionStore();
const managedReview = useManagedReviewStore();
const connection = useConnectionStore();
const { isReadOnly } = useReadOnly();
const { canNavigateToReconcile } = useReconcileGate();
const router = useRouter();

const offlineTooltip = 'Requires internet';

const isLoading = ref(false);
const isCreating = ref(false);
const readiness = ref<GetManagedReviewTaskReadinessResponse | null>(null);
// Tasks come from the store, not a local copy: the store is what the invalidation
// seam and every background fetch keep current, so a colleague's progress shows
// without the user leaving and re-entering the page.
const tasks = computed<ManagedReviewTask[]>(() =>
  props.kind === 'screen' ? managedReview.screenTasks : managedReview.prescreenTasks,
);
const currentBranchTask = ref<ManagedReviewTask | null>(null);
const collaborators = ref<GitHubCollaborator[]>([]);
const isLoadingCollaborators = ref(false);
const reviewerA = ref('');
const reviewerB = ref('');
// 'pair' is two reviewers who screen independently and reconcile; 'alone' is
// the signed-in user as the only reviewer, with nobody to reconcile against.
const reviewMode = ref<'pair' | 'alone'>('pair');
const isAlone = computed(() => reviewMode.value === 'alone');
// The workflow stepper shows a Reconcile phase only for a pair.
watch(reviewMode, (mode) => emit('reviewModeChange', mode), { immediate: true });
const myLogin = computed(() => auth.user?.login ?? '');
const reviewerLogins = computed(() =>
  isAlone.value ? [myLogin.value] : [reviewerA.value, reviewerB.value],
);
const reviewersChosen = computed(() =>
  isAlone.value
    ? !!myLogin.value
    : !!reviewerA.value && !!reviewerB.value && reviewerA.value !== reviewerB.value,
);

// How a prescreen task orders its queue: in dataset order, or ranked by
// ASReview's active learning. The form starts from the project's default
// (`app_settings.prescreen`), and the launch saves what it is set to as the
// new default. Until the user touches it, every readiness load resets it.
const DEFAULT_STOPPING_N = 50;
const rankWithAsreview = ref(false);
const stoppingN = ref<string | number>(DEFAULT_STOPPING_N);
let rankingTouched = false;
const showRanking = computed(() => props.kind === 'prescreen');
const stoppingNValue = computed(() => Number(stoppingN.value));
const stoppingNValid = computed(
  () => Number.isInteger(stoppingNValue.value) && stoppingNValue.value >= 1,
);

function setRanking(asreview: boolean) {
  rankingTouched = true;
  rankWithAsreview.value = asreview;
}

function onStoppingNInput(value: string | number) {
  rankingTouched = true;
  stoppingN.value = value;
}

watch(
  () => readiness.value?.prescreen_settings,
  (settings) => {
    if (rankingTouched || !settings) return;
    rankWithAsreview.value = settings.ranking === 'asreview';
    stoppingN.value = settings.stopping?.n ?? DEFAULT_STOPPING_N;
  },
);

/** The ranking to launch with; it becomes the project's default. */
function launchRanking(): PrescreenSettings {
  return rankWithAsreview.value
    ? {
      ranking: 'asreview',
      model: 'elas_u5',
      stopping: { rule: 'n_consecutive_irrelevant', n: stoppingNValue.value },
    }
    : {
      ranking: 'dataset_order',
      // Kept, so switching back to ASReview later starts from this n.
      stopping: {
        rule: 'n_consecutive_irrelevant',
        n: stoppingNValid.value ? stoppingNValue.value : DEFAULT_STOPPING_N,
      },
    };
}

const canLaunchRanking = computed(
  () => !showRanking.value || !rankWithAsreview.value || stoppingNValid.value,
);

/** The records a finished round excluded because nobody screened them. */
const notScreenedSuffix = computed(() => {
  const count = displayTask.value?.reconciliation_summary?.not_screened_count ?? 0;
  return count > 0 ? `, ${count} excluded as not screened` : '';
});

/** How the task on show orders its queue, for the task card. */
const displayTaskRanking = computed(() => {
  const settings = displayTask.value?.prescreen;
  if (settings?.ranking !== 'asreview') return null;
  return `Ranked with ASReview (${(settings.model ?? 'elas_u5').replace('elas_', 'ELAS ')}) · stop after ${settings.stopping?.n ?? DEFAULT_STOPPING_N} irrelevant in a row`;
});

// Invite collaborator state
const showInviteForm = ref(false);
const inviteUsername = ref('');
const isInviting = ref(false);

const excludeInviteLogins = computed(() => collaborators.value.map((collab) => collab.login));

const kindLabel = computed(() => (props.kind === 'screen' ? 'Screen' : 'Prescreen'));
const launchButtonLabel = computed(() => {
  if (!isCreating.value) return `Launch ${kindLabel.value} Task`;
  // The ASReview features are built after the abstracts are fetched.
  if (backend.rankingFeatureProgress) return 'Preparing the ASReview ranking…';
  const pct = backend.operationProgress;
  if (pct !== null && pct < 100) return `Fetching abstracts… ${pct}%`;
  return 'Launching…';
});
const activeTask = computed(() => tasks.value.find((task) => task.state === 'active') ?? null);
const displayTask = computed(() => activeTask.value ?? tasks.value[0] ?? null);
// Both reviewers are through the queue: what is left is reconciliation.
const reviewersDone = computed(
  () =>
    !!activeTask.value &&
    activeTask.value.reviewer_progress.length > 0 &&
    activeTask.value.reviewer_progress.every((r) => r.pending_count === 0),
);
const displayTaskSolo = computed(() => isSoloTask(displayTask.value));

// A round has been finished and nothing has become eligible since: the step is
// done. Readiness then reports "no records are ready", which is true of a new
// round but read, under a finished one, as "complete the earlier steps first",
// above a launch form that cannot launch anything. Say the step is done and
// point at the next one instead; once new records arrive, the form is back.
const roundDone = computed(
  () =>
    !activeTask.value &&
    tasks.value.some((task) => task.state === 'completed') &&
    readiness.value != null &&
    (readiness.value.eligible_count ?? 0) === 0,
);
const nextStepRoute = computed(() =>
  resolveNextStepRoute(props.kind, projects.currentProjectId ?? null),
);
const nextStepLabel = computed(() => {
  const idx = WORKFLOW_STEPS.findIndex((step) => step.id === props.kind);
  return WORKFLOW_STEPS[idx + 1]?.label ?? null;
});
function goToNextStep() {
  if (nextStepRoute.value) void router.push(nextStepRoute.value);
}
const remoteUrl = computed(() => git.remoteUrl);

// Screen-only: criteria are required to launch and editable only on dev
const showCriteria = computed(() => props.kind === 'screen');
const criteria = computed(() => reviewDefStore.definition?.criteria ?? {});
const criteriaCount = computed(() => Object.keys(criteria.value).length);
const criteriaReadOnly = computed(() => !git.isOnDev || !!activeTask.value || isReadOnly.value);

const isResolvingIssue = ref(false);

const mappedIssues = computed<MappedIssue[]>(() => {
  if (!readiness.value?.issues?.length) return [];
  return mapReadinessIssues(readiness.value.issues, {
    isResolvingIssue,
    git,
    sync,
    projects,
    notifications,
    refreshData,
  });
});

function collaboratorAvatar(login: string): string | null {
  return collaborators.value.find((c) => c.login === login)?.avatarUrl ?? null;
}

function prettyDate(value?: string | null) {
  if (!value) return 'Not finished';
  return new Date(value).toLocaleString();
}

async function loadCollaborators() {
  collaborators.value = [];
  if (!remoteUrl.value) return;

  isLoadingCollaborators.value = true;
  try {
    const result = await window.github.listCollaborators({ remoteUrl: remoteUrl.value });
    if (result.success) {
      collaborators.value = result.collaborators;
    }
  } finally {
    isLoadingCollaborators.value = false;
  }
}

async function refreshData() {
  if (!projects.currentProjectId || !backend.isRunning) return;

  isLoading.value = true;
  try {
    // Fetch remote refs so we can see other reviewers' progress
    if (git.hasRemote) {
      await sync.fetchNow();
    }
    const [readinessResponse, currentTaskResponse] = await Promise.all([
      backend.call('get_managed_review_task_readiness', {
        project_id: projects.currentProjectId,
        kind: props.kind,
      }),
      backend.call('get_current_managed_review_task', {
        project_id: projects.currentProjectId,
        kind: props.kind,
      }),
      managedReview.refresh(),
    ]);

    readiness.value = readinessResponse;
    currentBranchTask.value = currentTaskResponse.task ?? null;
  } catch (err) {
    notifications.error(`${kindLabel.value} launch failed`, err instanceof Error ? err.message : 'Unknown error');
  } finally {
    isLoading.value = false;
  }
}

async function createBranches(task: ManagedReviewTask, launchRef: string) {
  if (!projects.currentProject?.path) return;
  const path = projects.currentProject.path;
  const myLogin = auth.user?.login?.toLowerCase();

  // Create and push all reviewer branches
  for (const reviewer of task.reviewers) {
    const createResult = await window.git.createLocalBranch(path, reviewer.branch_name, launchRef);
    if (!createResult.success && !createResult.error?.includes('already exists')) {
      throw new Error(createResult.error || `Failed to create ${reviewer.branch_name}`);
    }

    const pushResult = await window.git.pushBranch(path, reviewer.branch_name);
    if (!pushResult.success) {
      throw new Error(pushResult.error || `Failed to push ${reviewer.branch_name}`);
    }
  }

  // Delete local branches for other reviewers so _branch_ref uses
  // the remote ref (which stays up-to-date after fetch). Without this,
  // the stale local branch would make the other reviewer's progress
  // always show as 0.
  for (const reviewer of task.reviewers) {
    if (reviewer.github_login.toLowerCase() !== myLogin) {
      await window.git.deleteLocalBranch(path, reviewer.branch_name);
    }
  }
}

async function createTask() {
  if (!projects.currentProjectId || !reviewersChosen.value) return;

  if (!canLaunchRanking.value) return;

  isCreating.value = true;
  backend.resetOperationProgress();
  try {
    const response = await backend.call('create_managed_review_task', {
      project_id: projects.currentProjectId,
      kind: props.kind,
      reviewer_logins: reviewerLogins.value,
      created_by: auth.user?.login ?? 'local-user',
      ...(showRanking.value ? { prescreen: launchRanking() } : {}),
    });

    await createBranches(response.task, response.launch_ref);

    // Push dev so the other reviewer can see the task manifest. By name, not
    // HEAD: the task is visible (and Review clickable) as soon as the launch
    // commit exists, so the user can already be on their reviewer branch by
    // the time this runs — pushing HEAD then published that instead of dev.
    if (git.hasRemote) {
      await sync.pushBranchNow(response.task.base_branch);
    }

    const enriched = response.enriched_count ?? 0;
    const enrichSuffix = enriched > 0
      ? ` · fetched abstracts for ${enriched} record${enriched === 1 ? '' : 's'}`
      : '';
    notifications.success(
      `${kindLabel.value} task created`,
      `${isAlone.value ? 'Your review branch is' : 'Reviewer branches are'} ready${enrichSuffix}`,
    );
    reviewerA.value = '';
    reviewerB.value = '';
    await refreshData();
    emit('taskCreated');
  } catch (err) {
    notifications.error(
      `${kindLabel.value} launch failed`,
      err instanceof Error ? err.message : 'Unknown error',
    );
  } finally {
    isCreating.value = false;
    backend.resetOperationProgress();
  }
}

async function cancelTask() {
  if (!displayTask.value || !projects.currentProjectId) return;
  try {
    await backend.call('cancel_managed_review_task', {
      project_id: projects.currentProjectId,
      task_id: displayTask.value.id,
      canceled_by: auth.user?.login ?? 'local-user',
    });
    notifications.success('Task canceled');
    await refreshData();
  } catch (err) {
    notifications.error('Cancel failed', err instanceof Error ? err.message : 'Unknown error');
  }
}

async function handleAddCriterion(data: {
  name: string;
  explanation: string;
  comment?: string;
  criterion_type: 'inclusion_criterion' | 'exclusion_criterion';
}) {
  const success = await reviewDefStore.addCriterion(data);
  if (success) {
    notifications.success('Added', `Criterion "${data.name}" added`);
  } else {
    notifications.error('Failed', 'Could not add criterion');
  }
}

async function handleUpdateCriterion(name: string, data: {
  explanation: string;
  comment?: string;
  criterion_type: 'inclusion_criterion' | 'exclusion_criterion';
}) {
  const success = await reviewDefStore.updateCriterion({ criterion_name: name, ...data });
  if (success) {
    notifications.success('Updated', `Criterion "${name}" updated`);
  } else {
    notifications.error('Failed', 'Could not update criterion');
  }
}

async function handleDeleteCriterion(name: string) {
  const success = await reviewDefStore.removeCriterion(name);
  if (success) {
    notifications.success('Removed', `Criterion "${name}" removed`);
  } else {
    notifications.error('Failed', 'Could not remove criterion');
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

// Re-fetch readiness whenever any input that affects it changes. The git
// store refreshes after every writer RPC (see backend.ts post-write hook),
// so committing/pushing/adding a criterion all flow through here and keep
// the "Blocked" state + action buttons in sync without a page refresh.
watch(
  () => [git.isClean, git.ahead, git.behind, git.currentBranch, criteriaCount.value],
  () => { void refreshData(); },
);

onMounted(async () => {
  await refreshData();
  await loadCollaborators();
  if (showCriteria.value) {
    await reviewDefStore.loadDefinition();
  }
});

defineExpose({ refreshData, activeTask, tasks });
</script>

<template>
  <div class="space-y-6">
    <!-- Loading state -->
    <div v-if="isLoading && !readiness" class="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2 class="h-4 w-4 animate-spin" />
      Checking readiness...
    </div>

    <template v-else>
      <!-- Readiness status. Only meaningful when no task is running: it answers
           "can a NEW round be launched?", and rendering it above a finished task
           told users they were blocked while their own completed work sat below
           it with a Continue button. -->
      <div
        v-if="roundDone"
        class="flex flex-wrap items-center gap-3"
        data-testid="round-done"
      >
        <Badge variant="default">Done</Badge>
        <span class="text-sm text-muted-foreground">
          Every record that has reached this step is {{ kind === 'screen' ? 'screened' : 'prescreened' }}. New records will show up here once they are ready.
        </span>
        <Button
          v-if="nextStepRoute && nextStepLabel"
          size="sm"
          data-testid="round-done-next-btn"
          @click="goToNextStep"
        >
          Continue to {{ nextStepLabel }}
          <ArrowRight class="h-3.5 w-3.5 ml-1" />
        </Button>
      </div>

      <div v-else-if="!activeTask" class="space-y-3">
        <div class="flex items-center gap-3">
          <Badge :variant="readiness?.ready ? 'default' : 'secondary'">
            {{ readiness?.ready ? 'Ready' : 'Not ready' }}
          </Badge>
          <span class="text-sm text-muted-foreground">
            {{ readiness?.eligible_count ?? 0 }} eligible record{{ readiness?.eligible_count === 1 ? '' : 's' }}
          </span>
        </div>

        <div v-if="mappedIssues.length" class="space-y-1.5">
          <div
            v-for="(issue, idx) in mappedIssues"
            :key="idx"
            class="flex items-center gap-2 text-sm text-amber-600 dark:text-amber-400"
          >
            <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
            <span>{{ issue.message }}</span>
            <Button
              v-if="issue.action"
              variant="outline"
              size="sm"
              class="h-7 text-xs shrink-0"
              :disabled="issue.action.isRunning.value"
              @click="issue.action.handler"
            >
              <Loader2 v-if="issue.action.isRunning.value" class="h-3 w-3 mr-1 animate-spin" />
              {{ issue.action.label }}
            </Button>
          </div>
        </div>
      </div>

      <Separator />

      <!-- Screening criteria (screen kind only, dev branch only) -->
      <template v-if="showCriteria">
        <div class="space-y-3 max-w-md">
          <div class="flex items-baseline justify-between">
            <h3 class="text-sm font-medium">Screening criteria</h3>
            <span class="text-xs text-muted-foreground">
              {{ criteriaCount }} defined
            </span>
          </div>

          <div
            v-if="!git.isOnDev"
            class="flex items-center gap-2 text-xs text-amber-600 dark:text-amber-400"
          >
            <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
            <span>Switch to the dev branch to edit screening criteria.</span>
          </div>
          <div
            v-else-if="activeTask"
            class="flex items-center gap-2 text-xs text-muted-foreground"
          >
            <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
            <span>Criteria are frozen while a managed task is active. Cancel the task and relaunch to change them.</span>
          </div>

          <CriteriaList
            :criteria="criteria"
            :is-saving="reviewDefStore.isSaving"
            :read-only="criteriaReadOnly"
            @add-criterion="handleAddCriterion"
            @update-criterion="handleUpdateCriterion"
            @delete-criterion="handleDeleteCriterion"
          />
        </div>

        <Separator />
      </template>

      <!-- Create task form (when no active task, and something to launch) -->
      <div v-if="!activeTask && !roundDone" class="space-y-4">
        <div class="space-y-1.5">
          <h3 class="text-sm font-medium">Reviewers</h3>
          <div
            class="inline-flex rounded-md border border-border p-0.5"
            role="radiogroup"
            :aria-label="`${kindLabel} mode`"
            data-testid="review-mode-toggle"
          >
            <button
              v-for="option in ([{ id: 'pair', label: 'Pair' }, { id: 'alone', label: 'Alone' }] as const)"
              :key="option.id"
              type="button"
              role="radio"
              :aria-checked="reviewMode === option.id"
              class="px-3 py-1 text-xs font-medium rounded-sm transition-colors"
              :class="reviewMode === option.id ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'"
              :data-testid="`review-mode-${option.id}`"
              @click="reviewMode = option.id"
            >
              {{ option.label }}
            </button>
          </div>
          <p class="text-xs text-muted-foreground">
            {{ isAlone
              ? 'You review every record yourself. There is nobody to disagree with, so there is no reconcile step: finishing the review applies your decisions as they are.'
              : 'Two reviewers screen the same records independently, then reconcile their differences.' }}
          </p>
        </div>

        <div v-if="isAlone" class="text-sm" data-testid="alone-reviewer">
          Reviewer: <span class="font-medium">{{ myLogin || 'not signed in' }}</span>
        </div>

        <template v-else>
          <div class="flex items-start gap-3">
            <div>
              <h3 class="text-sm font-medium">Assign Reviewers</h3>
              <p class="text-xs text-muted-foreground mt-0.5">
                {{ isLoadingCollaborators ? 'Loading collaborators...' : `${collaborators.length} collaborator${collaborators.length === 1 ? '' : 's'} available` }}
              </p>
            </div>
            <Button
              v-if="remoteUrl && !showInviteForm"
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
            class="max-w-md"
            placeholder="GitHub username to invite..."
            @submit="inviteCollaborator"
            @cancel="showInviteForm = false; inviteUsername = ''"
          />

          <!-- Reviewer selection dropdowns -->
          <div class="grid gap-4 md:grid-cols-2 max-w-md">
            <div class="space-y-1.5" data-testid="reviewer-a-selector">
              <label class="text-xs font-medium text-muted-foreground">Reviewer A</label>
              <ReviewerSelector
                v-model="reviewerA"
                :collaborators="collaborators"
                :exclude-login="reviewerB"
                :disabled="isLoadingCollaborators"
                placeholder="Select reviewer A..."
              />
            </div>
            <div class="space-y-1.5" data-testid="reviewer-b-selector">
              <label class="text-xs font-medium text-muted-foreground">Reviewer B</label>
              <ReviewerSelector
                v-model="reviewerB"
                :collaborators="collaborators"
                :exclude-login="reviewerA"
                :disabled="isLoadingCollaborators"
                placeholder="Select reviewer B..."
              />
            </div>
          </div>
        </template>

        <div v-if="showRanking" class="space-y-1.5 max-w-md" data-testid="prescreen-ranking">
          <h3 class="text-sm font-medium">Order</h3>
          <div
            class="inline-flex rounded-md border border-border p-0.5"
            role="radiogroup"
            aria-label="Prescreen order"
            data-testid="prescreen-ranking-toggle"
          >
            <button
              v-for="option in ([{ id: 'dataset_order', label: 'Dataset order', asreview: false }, { id: 'asreview', label: 'Rank with ASReview', asreview: true }] as const)"
              :key="option.id"
              type="button"
              role="radio"
              :aria-checked="rankWithAsreview === option.asreview"
              :disabled="isCreating"
              class="px-3 py-1 text-xs font-medium rounded-sm transition-colors"
              :class="rankWithAsreview === option.asreview ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'"
              :data-testid="`prescreen-ranking-${option.id}`"
              @click="setRanking(option.asreview)"
            >
              {{ option.label }}
            </button>
          </div>
          <p class="text-xs text-muted-foreground">
            {{ rankWithAsreview
              ? 'ASReview learns from each decision and shows the records most likely to be relevant first. Each reviewer\'s model learns from their own decisions only. A reviewer may stop once the stopping rule fires; the records they leave unread count as excluded unless the other reviewer includes them.'
              : 'Every reviewer screens every record, in the order of the dataset.' }}
            The choice becomes the project's default.
          </p>
          <div
            v-if="rankWithAsreview"
            class="flex items-center gap-2 text-sm"
            data-testid="prescreen-stopping"
          >
            <label for="prescreen-stopping-n" class="text-muted-foreground">Stop after</label>
            <Input
              id="prescreen-stopping-n"
              :model-value="stoppingN"
              type="number"
              min="1"
              step="1"
              class="h-8 w-20"
              :aria-invalid="!stoppingNValid"
              :disabled="isCreating"
              data-testid="prescreen-stopping-n"
              @update:model-value="onStoppingNInput"
            />
            <span class="text-muted-foreground">irrelevant records in a row</span>
          </div>
          <p v-if="rankWithAsreview && !stoppingNValid" class="text-xs text-destructive">
            Enter a whole number of at least 1.
          </p>
        </div>

        <div class="flex items-center gap-3">
          <Button
            size="sm"
            :disabled="isReadOnly || isCreating || !readiness?.ready || !reviewersChosen || (showCriteria && criteriaCount === 0) || !canLaunchRanking || !connection.isOnline"
            :title="connection.isOnline ? undefined : offlineTooltip"
            data-testid="launch-managed-task-btn"
            @click="createTask"
          >
            <Loader2 v-if="isCreating" class="h-3 w-3 mr-1 animate-spin" />
            {{ launchButtonLabel }}
          </Button>
          <span
            v-if="isCreating && backend.rankingFeatureProgress"
            class="text-xs text-muted-foreground"
            data-testid="prescreen-ranking-progress"
          >
            {{ backend.rankingFeatureProgress.message }}
          </span>
          <span v-else-if="!isAlone && reviewerA && reviewerB && reviewerA === reviewerB" class="text-xs text-destructive">
            Reviewers must be different
          </span>
          <span v-else-if="showCriteria && criteriaCount === 0" class="text-xs text-destructive">
            Add at least one screening criterion
          </span>
        </div>
      </div>

      <!-- Active/completed task display -->
      <div v-if="displayTask" class="space-y-4 max-w-md" data-testid="launch-task-card">
        <div class="flex items-center justify-between">
          <div>
            <!-- With no task in flight this is the previous round, shown below
                 the form for the next one — not an "active" task. -->
            <h3 class="text-sm font-medium">
              {{ displayTask.state === 'active' ? 'Active' : 'Last' }} {{ kindLabel.toLowerCase() }} task
            </h3>
            <p class="text-xs text-muted-foreground">Created by {{ displayTask.created_by }} · {{ prettyDate(displayTask.created_at) }}</p>
          </div>
          <Badge :variant="displayTask.state === 'completed' ? 'default' : 'secondary'" class="text-xs">
            {{ displayTask.state }}
          </Badge>
        </div>
        <p
          v-if="displayTaskRanking"
          class="text-xs text-muted-foreground"
          data-testid="launch-task-ranking"
        >
          {{ displayTaskRanking }}
        </p>

        <!-- Reviewer progress -->
        <div class="border border-border rounded-md overflow-hidden">
          <div
            v-for="(reviewer, index) in displayTask.reviewer_progress"
            :key="reviewer.role"
            class="flex items-center justify-between py-2.5 px-3"
            :class="index > 0 ? 'border-t border-border' : ''"
          >
            <div class="flex items-center gap-2">
              <Avatar class="h-5 w-5 shrink-0">
                <AvatarImage v-if="collaboratorAvatar(reviewer.github_login)" :src="collaboratorAvatar(reviewer.github_login)!" />
                <AvatarFallback class="text-[9px] bg-muted">{{ reviewer.github_login.slice(0, 2).toUpperCase() }}</AvatarFallback>
              </Avatar>
              <span class="text-sm font-medium">{{ reviewer.github_login }}</span>
            </div>
            <span class="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
              <span
                v-if="reviewer.unpublished_count"
                class="text-amber-600 dark:text-amber-400"
                title="These decisions are saved on this device but have not reached the remote, so the other reviewer cannot see them yet."
                :data-testid="`reviewer-unshared-${reviewer.github_login}`"
              >
                not shared yet
              </span>
              <span
                v-if="reviewer.stopped"
                :title="`Stopped ${reviewer.stopped_early ? 'before' : 'when'} the stopping rule fired. ${reviewer.not_screened_count} record${reviewer.not_screened_count === 1 ? ' was' : 's were'} left unread.`"
                :data-testid="`reviewer-stopped-${reviewer.github_login}`"
              >
                {{ reviewer.stopped_early ? 'stopped early' : 'stopped' }} · {{ reviewer.not_screened_count }} not screened
              </span>
              <span :data-testid="`reviewer-progress-${reviewer.github_login}`">{{ reviewer.completed_count }} / {{ displayTask.record_count }}</span>
            </span>
          </div>
        </div>

        <!-- Reconciliation summary -->
        <div v-if="displayTask.reconciliation_summary" class="flex items-center gap-2 text-sm text-muted-foreground">
          <CheckCircle2 class="h-3.5 w-3.5 text-emerald-600" />
          <span v-if="displayTaskSolo" data-testid="solo-finished-summary">Finished by {{ displayTask.reconciliation_summary.resolved_by }} — {{ displayTask.reconciliation_summary.record_count }} decision{{ displayTask.reconciliation_summary.record_count === 1 ? '' : 's' }} applied{{ notScreenedSuffix }}</span>
          <span v-else data-testid="reconciled-summary">Reconciled by {{ displayTask.reconciliation_summary.resolved_by }} — {{ displayTask.reconciliation_summary.auto_resolved_count }} auto, {{ displayTask.reconciliation_summary.manual_conflict_count }} manual{{ notScreenedSuffix }}</span>
        </div>

        <!-- Continue to Review CTA + cancel -->
        <div class="flex items-center gap-2">
          <Button
            v-if="displayTask.state === 'active' && reviewersDone && displayTaskSolo"
            size="sm"
            :disabled="finishing || isReadOnly"
            data-testid="finish-solo-btn"
            @click="emit('navigateReconcile')"
          >
            <Loader2 v-if="finishing" class="h-3.5 w-3.5 mr-1 animate-spin" />
            {{ finishing ? 'Applying your decisions…' : `Finish ${kindLabel.toLowerCase()}` }}
            <ArrowRight v-if="!finishing" class="h-3.5 w-3.5 ml-1" />
          </Button>
          <Button
            v-else-if="displayTask.state === 'active' && reviewersDone"
            size="sm"
            :disabled="!canNavigateToReconcile"
            :title="canNavigateToReconcile ? undefined : 'Save and sync your changes first'"
            data-testid="continue-to-reconcile-btn"
            @click="emit('navigateReconcile')"
          >
            Continue to Reconciliation
            <ArrowRight class="h-3.5 w-3.5 ml-1" />
          </Button>
          <Button
            v-else-if="displayTask.state === 'active'"
            size="sm"
            data-testid="continue-to-review-btn"
            @click="emit('navigateReview')"
          >
            Continue to Review
            <ArrowRight class="h-3.5 w-3.5 ml-1" />
          </Button>
          <Button
            v-if="displayTask.state !== 'completed' && displayTask.state !== 'aborted'"
            variant="ghost"
            size="sm"
            class="text-destructive hover:text-destructive"
            :disabled="isReadOnly"
            @click="cancelTask"
          >
            Cancel Task
          </Button>
        </div>
      </div>
    </template>
  </div>
</template>
