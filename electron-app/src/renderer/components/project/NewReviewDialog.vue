<script setup lang="ts">
import { ref, computed } from 'vue';
import { useRouter } from 'vue-router';
import { Loader2 } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { RepoVisibilityToggle } from '@/components/common';
import { useBackendStore } from '@/stores/backend';
import { useProjectsStore } from '@/stores/projects';
import { useNotificationsStore } from '@/stores/notifications';
import { useAuthStore } from '@/stores/auth';
import { useConnectionStore } from '@/stores/connection';

const open = defineModel<boolean>('open', { required: true });

const router = useRouter();
const backend = useBackendStore();
const projects = useProjectsStore();
const notifications = useNotificationsStore();
const auth = useAuthStore();
const connection = useConnectionStore();

const offlineTooltip = 'Requires internet';

const newProjectName = ref('');
const isCreatingProject = ref(false);
const createOnGitHub = ref(true);
const isPrivateRepo = ref(true);
const isPushingToGitHub = ref(false);

// Auto-generate slug from project name
const generatedSlug = computed(() => {
  const name = newProjectName.value.trim();
  if (!name) return '';
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
});

// Enter in the name field must not get around what the Create button's
// disabled state says: no creating while offline or while one is in progress.
function onNameEnter() {
  if (isCreatingProject.value || !connection.isOnline) return;
  void createProject();
}

async function createProject() {
  if (!generatedSlug.value) {
    notifications.error('Review name required', 'Please enter a review name');
    return;
  }

  isCreatingProject.value = true;

  const title = newProjectName.value.trim();
  const slug = generatedSlug.value;

  try {
    const result = await backend.call('init_project', {
      project_id: slug,
      title,
      review_type: 'colrev.literature_review',
      example: false,
      force_mode: false,
    });

    if (result.success) {
      // Add to projects list and load its status
      projects.addProject(result.project_id, result.path, title);
      await projects.loadProjectStatus(result.project_id);

      // Push to GitHub if requested
      if (createOnGitHub.value && auth.isAuthenticated) {
        isPushingToGitHub.value = true;
        try {
          const ghResult = await window.github.createRepoAndPush({
            repoName: slug,
            projectPath: result.path,
            isPrivate: isPrivateRepo.value,
          });
          if (ghResult.success) {
            notifications.success('Review created', `Created ${title} and pushed to GitHub`);
          } else {
            notifications.error('GitHub push failed', ghResult.error || 'Unknown error. Review was created locally.');
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unknown error';
          notifications.error('GitHub push failed', msg + '. Review was created locally.');
        } finally {
          isPushingToGitHub.value = false;
        }
      } else {
        notifications.success('Review created', `Created ${title}`);
      }

      await window.gitState.refresh(result.project_id, result.path);

      // Create dev branch and switch to it so user starts working there
      try {
        await window.git.createBranch(result.path, 'dev', 'main');
        if (createOnGitHub.value && auth.isAuthenticated) {
          await window.git.push(result.path);
        }
      } catch {
        // Non-critical — dev branch can be created later
      }

      // Reset dialog
      open.value = false;
      newProjectName.value = '';
      createOnGitHub.value = true;

      // Navigate to the new project
      router.push({ name: 'project-overview', params: { id: result.project_id } });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    notifications.error('Failed to create review', message);
  } finally {
    isCreatingProject.value = false;
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Create New Review</DialogTitle>
        <DialogDescription>
          Give your literature review a name.
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-4 py-4">
        <div class="space-y-2">
          <label class="text-sm font-medium">Review Name</label>
          <Input
            v-model="newProjectName"
            placeholder="My Literature Review"
            data-testid="project-id-input"
            :disabled="isCreatingProject"
            @keyup.enter="onNameEnter"
          />
          <!-- Name what actually gets created. The dialog makes a
               repository on the user's GitHub account and previously
               only showed the derived slug as "ID: ...". -->
          <p v-if="generatedSlug" class="text-xs text-muted-foreground">
            Creates the repository
            <span class="font-mono">{{ auth.user?.login ? `${auth.user.login}/${generatedSlug}` : generatedSlug }}</span>
            on GitHub.
          </p>
        </div>

        <div class="flex flex-col gap-2">
          <label class="text-sm font-medium">GitHub Repository</label>
          <RepoVisibilityToggle
            v-model="isPrivateRepo"
            :disabled="isCreatingProject"
            test-id="toggle-repo-visibility"
          />
          <p class="text-xs text-muted-foreground">
            {{ isPrivateRepo
              ? 'Only you and the collaborators you invite can see this review.'
              : 'Anyone can see this review. Collaborators still need an invitation to make changes.' }}
          </p>
        </div>
      </div>

      <DialogFooter>
        <Button
          variant="outline"
          :disabled="isCreatingProject"
          data-testid="cancel-create-project"
          @click="open = false"
        >
          Cancel
        </Button>
        <Button
          :disabled="isCreatingProject || !generatedSlug || !connection.isOnline"
          :title="!connection.isOnline ? offlineTooltip : undefined"
          data-testid="submit-create-project"
          @click="createProject"
        >
          <Loader2 v-if="isCreatingProject" class="h-4 w-4 mr-2 animate-spin" />
          {{ isPushingToGitHub ? 'Pushing to GitHub...' : isCreatingProject ? 'Creating...' : 'Create Review' }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
