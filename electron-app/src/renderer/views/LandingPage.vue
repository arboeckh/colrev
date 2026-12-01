<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Plus, Loader2, RefreshCw, FolderOpen } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { GitHubReviewsTable, InvitationList, NewReviewDialog, ReviewsTable } from '@/components/project';
import { EmptyState, UserMenu } from '@/components/common';
import { useBackendStore } from '@/stores/backend';
import { useProjectsStore } from '@/stores/projects';
import { useAuthStore } from '@/stores/auth';
import { useGithubReposStore } from '@/stores/github-repos';
import { useConnectionStore } from '@/stores/connection';

const backend = useBackendStore();
const projects = useProjectsStore();
const auth = useAuthStore();
const githubRepos = useGithubReposStore();
const connection = useConnectionStore();

const tab = ref<'reviews' | 'github'>('reviews');
const showNewReview = ref(false);
const invitationList = ref<InstanceType<typeof InvitationList> | null>(null);

// Start the backend again after it failed to start or stopped.
const isRetryingBackend = ref(false);
async function retryBackend() {
  isRetryingBackend.value = true;
  try {
    await backend.start();
  } finally {
    isRetryingBackend.value = false;
  }
}

const isBackendDown = computed(
  () => backend.hasStarted && !backend.isRunning && !backend.isStarting && backend.status !== 'restarting',
);

const isRefreshing = computed(() =>
  tab.value === 'github' ? githubRepos.isLoading : projects.isDiscovering,
);

function refresh() {
  if (tab.value === 'github') {
    void githubRepos.fetchRepos(true);
  } else {
    void projects.discoverProjects();
    void invitationList.value?.reload();
  }
}

// App.vue reads the reviews when the backend comes up. Coming back from a
// review, its title and date may have moved, so read them again.
if (backend.isRunning) void projects.discoverProjects();

watch(tab, (value) => {
  if (value === 'github') void githubRepos.fetchRepos(); // cached for a few minutes
});

// Signing out or into local mode leaves nothing to add from.
watch(
  () => auth.isAuthenticated,
  (isAuthenticated) => {
    if (!isAuthenticated) tab.value = 'reviews';
  },
);
</script>

<template>
  <div class="flex h-screen flex-col bg-background">
    <header class="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-border px-6">
      <div class="flex items-center gap-2.5">
        <div
          class="flex h-7 w-7 items-center justify-center rounded-sm bg-eucalyptus-700 font-display text-base font-medium italic text-cream-50"
          aria-hidden="true"
        >
          c
        </div>
        <h1 class="font-display text-base tracking-[-0.01em] text-ink-900">ColRev</h1>
      </div>

      <div class="flex items-center gap-3">
        <!-- Backend status. Only shown when it is something the user can
             act on — a healthy backend reporting "Running" is a developer
             fact, not information a reviewer needs on every visit. -->
        <div v-if="!backend.isRunning" class="flex items-center gap-2 text-sm" data-testid="backend-status">
          <div
            class="h-2 w-2 rounded-full"
            :class="{
              'bg-yellow-500 animate-pulse': backend.isStarting || backend.status === 'restarting',
              'bg-red-500': backend.status === 'error',
              'bg-muted': backend.status === 'stopped',
            }"
          />
          <span class="text-muted-foreground">
            {{ backend.isStarting ? 'Starting up…' : backend.status === 'restarting' ? 'Restarting…' : backend.status === 'error' ? "Couldn't start" : 'Not running' }}
          </span>
        </div>
        <UserMenu compact />
      </div>
    </header>

    <main class="flex-1 overflow-auto">
      <Tabs v-model="tab" class="mx-auto flex max-w-[1048px] flex-col gap-5 px-6 py-11">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <h2 class="sr-only">Reviews</h2>
          <!-- Without an account there is nothing to switch to. -->
          <TabsList v-if="auth.isAuthenticated" class="h-11 bg-cream-300">
            <TabsTrigger value="reviews" class="px-4 data-[state=active]:bg-card" data-testid="tab-reviews">
              My reviews
            </TabsTrigger>
            <TabsTrigger value="github" class="px-4 data-[state=active]:bg-card" data-testid="tab-github">
              Add from GitHub
            </TabsTrigger>
          </TabsList>
          <div v-else class="font-display text-2xl tracking-tight-heading text-ink-900" aria-hidden="true">Reviews</div>

          <div class="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              class="text-muted-foreground"
              aria-label="Refresh"
              :title="tab === 'github' && !connection.isOnline ? 'Requires internet' : 'Refresh'"
              :disabled="isRefreshing || (tab === 'github' ? !connection.isOnline : !backend.isRunning)"
              :data-testid="tab === 'github' ? 'refresh-github-repos' : 'refresh-reviews'"
              @click="refresh"
            >
              <RefreshCw :class="{ 'animate-spin': isRefreshing }" />
            </Button>
            <Button :disabled="!backend.isRunning" data-testid="new-review-trigger" @click="showNewReview = true">
              <Plus />
              New review
            </Button>
          </div>
        </div>

        <div v-if="isBackendDown" class="py-16 text-center" data-testid="backend-not-running">
          <p class="mb-1 font-medium">The review engine is not running.</p>
          <p v-if="backend.error" class="mb-4 text-sm text-muted-foreground">{{ backend.error }}</p>
          <Button :disabled="isRetryingBackend" data-testid="backend-retry-button" @click="retryBackend">
            <Loader2 v-if="isRetryingBackend" class="animate-spin" />
            Retry
          </Button>
        </div>

        <template v-else>
          <TabsContent value="reviews" class="flex flex-col gap-5" force-mount :hidden="tab !== 'reviews'">
            <InvitationList v-if="auth.isAuthenticated" ref="invitationList" />

            <ReviewsTable v-if="projects.hasProjects" :projects="projects.projects" />

            <div v-else-if="projects.discoveryFailed" class="py-16 text-center">
              <p class="mb-4 text-muted-foreground">Your reviews could not be read.</p>
              <Button variant="outline" @click="projects.discoverProjects()">Retry</Button>
            </div>

            <EmptyState
              v-else-if="projects.hasDiscovered"
              :icon="FolderOpen"
              title="No reviews yet"
              :description="
                auth.isAuthenticated
                  ? 'Create your first literature review, or add one from GitHub.'
                  : 'Create your first literature review to get started.'
              "
            >
              <template #action>
                <Button :disabled="!backend.isRunning" @click="showNewReview = true">
                  <Plus />
                  New review
                </Button>
              </template>
            </EmptyState>

            <div v-else class="flex items-center justify-center gap-2 py-16 text-muted-foreground">
              <Loader2 class="h-4 w-4 animate-spin" />
              <span>Loading your reviews…</span>
            </div>
          </TabsContent>

          <TabsContent v-if="auth.isAuthenticated" value="github">
            <GitHubReviewsTable />
          </TabsContent>
        </template>
      </Tabs>
    </main>

    <NewReviewDialog v-model:open="showNewReview" />
  </div>
</template>
