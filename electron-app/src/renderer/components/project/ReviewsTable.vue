<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { Loader2, AlertCircle, Ellipsis, Trash2, Info } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatDay, formatFullDate } from '@/lib/dates';
import { forgetLastStep, getLastStep } from '@/lib/lastStep';
import { useProjectsStore, type ProjectListItem } from '@/stores/projects';
import { useBackendStore } from '@/stores/backend';
import { useNotificationsStore } from '@/stores/notifications';
import { useGitStore } from '@/stores/git';

const props = defineProps<{
  projects: ProjectListItem[];
}>();

const router = useRouter();
const projectsStore = useProjectsStore();
const backend = useBackendStore();
const notifications = useNotificationsStore();
const git = useGitStore();

const showDeleteDialog = ref(false);
const projectToDelete = ref<ProjectListItem | null>(null);
const isDeleting = ref(false);
// Whether the project being deleted has a GitHub remote. Read for that one
// project when the dialog opens — the gallery itself reads no repos.
const deleteTargetRemoteUrl = ref<string | null>(null);

// Newest activity first; a review without a date (no git history) goes last.
const rows = computed(() =>
  [...props.projects]
    .sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0))
    .map((project) => ({
      project,
      name: project.title || project.id,
      step: getLastStep(project.path) ?? '–',
    })),
);

function openProject(project: ProjectListItem) {
  if (!isDeleting.value) {
    router.push(`/project/${project.id}`);
  }
}

async function onDeleteClick(project: ProjectListItem) {
  projectToDelete.value = project;
  deleteTargetRemoteUrl.value = git.snapshotFor(project.id)?.remoteUrl ?? null;
  showDeleteDialog.value = true;

  if (!deleteTargetRemoteUrl.value) {
    await git.refreshSnapshotFor(project.id, project.path);
    if (projectToDelete.value?.id === project.id) {
      deleteTargetRemoteUrl.value = git.snapshotFor(project.id)?.remoteUrl ?? null;
    }
  }
}

// The app only deletes the local copy: removing a GitHub repository needs
// admin rights we don't ask the user's token for. Point them at the repo's
// settings page instead, where GitHub's own delete lives.
function gitHubSettingsUrl(): string | null {
  const match = deleteTargetRemoteUrl.value?.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return match ? `https://github.com/${match[1]}/${match[2]}/settings` : null;
}

async function confirmDelete() {
  if (!projectToDelete.value) return;

  isDeleting.value = true;

  try {
    const response = await backend.call('delete_project', {
      project_id: projectToDelete.value.id,
    });

    if (response.success) {
      notifications.success('Review deleted', `Deleted ${projectToDelete.value.id}`);
      // A repo cloned again under this id must not inherit its snapshot.
      await git.forgetProject(projectToDelete.value.id);
      forgetLastStep(projectToDelete.value.path);
      projectsStore.removeProject(projectToDelete.value.id);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    notifications.error('Failed to delete review', message);
  } finally {
    isDeleting.value = false;
    showDeleteDialog.value = false;
    projectToDelete.value = null;
    deleteTargetRemoteUrl.value = null;
  }
}
</script>

<template>
  <div class="rounded-xl border border-border bg-card">
    <Table class="min-w-[640px] table-fixed">
      <TableHeader>
        <TableRow class="hover:bg-transparent">
          <TableHead class="h-11 pl-6 text-[13px] text-muted-foreground">Name</TableHead>
          <TableHead class="h-11 w-40 text-[13px] text-muted-foreground">Step</TableHead>
          <TableHead class="h-11 w-32 text-[13px] text-muted-foreground">Updated</TableHead>
          <TableHead class="h-11 w-16"><span class="sr-only">Actions</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody class="[&>tr:last-child]:border-0">
        <TableRow
          v-for="{ project, name, step } in rows"
          :key="project.id"
          class="cursor-pointer"
          :data-testid="`project-row-${project.id}`"
          @click="openProject(project)"
        >
          <TableCell class="h-[60px] overflow-hidden py-0 pl-6 pr-4">
            <!-- The row takes the pointer; this takes the keyboard. Its click
                 reaches the row. -->
            <button
              type="button"
              class="block max-w-full truncate rounded-sm text-left text-[15px] font-medium text-ink-900 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              :title="name"
              :data-testid="`project-name-${project.id}`"
            >
              {{ name }}
            </button>
            <span v-if="project.error" class="flex items-center gap-1 text-xs text-destructive" :title="project.error">
              <AlertCircle class="h-3 w-3 shrink-0" />
              <span class="truncate">{{ project.error }}</span>
            </span>
          </TableCell>
          <TableCell class="truncate py-0 text-ink-600" :data-testid="`project-step-${project.id}`">{{ step }}</TableCell>
          <TableCell class="truncate py-0 text-muted-foreground" :title="formatFullDate(project.updatedAt)">
            {{ formatDay(project.updatedAt) }}
          </TableCell>
          <TableCell class="py-0 pr-3 text-right" @click.stop>
            <DropdownMenu>
              <DropdownMenuTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                  class="text-muted-foreground"
                  :aria-label="`More actions for ${name}`"
                  :data-testid="`project-menu-${project.id}`"
                >
                  <Ellipsis />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  class="text-destructive focus:text-destructive"
                  :data-testid="`delete-project-${project.id}`"
                  @select="onDeleteClick(project)"
                >
                  <Trash2 class="mr-2 h-4 w-4 text-destructive" />
                  Delete from this computer
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </TableCell>
        </TableRow>
      </TableBody>
    </Table>
  </div>

  <!-- Delete confirmation dialog -->
  <Dialog v-model:open="showDeleteDialog">
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Delete Review</DialogTitle>
        <DialogDescription>
          Are you sure you want to delete "{{ projectToDelete?.title || projectToDelete?.id }}"? This action cannot be undone
          and will permanently remove all local review files.
        </DialogDescription>
      </DialogHeader>

      <!-- The GitHub repository is left untouched -->
      <div
        v-if="gitHubSettingsUrl()"
        class="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground"
        data-testid="delete-github-info"
      >
        <Info class="h-4 w-4 shrink-0" />
        <p>
          This only deletes the review on this computer. The GitHub repository stays, and collaborators keep
          access. To delete it as well, do so on GitHub under
          <a
            :href="gitHubSettingsUrl()!"
            target="_blank"
            rel="noopener noreferrer"
            class="font-medium text-foreground underline underline-offset-2"
          >Settings → Danger Zone</a>.
        </p>
      </div>

      <DialogFooter>
        <Button
          variant="outline"
          :disabled="isDeleting"
          @click="showDeleteDialog = false"
        >
          Cancel
        </Button>
        <Button
          variant="destructive"
          :disabled="isDeleting"
          data-testid="confirm-delete-project"
          @click="confirmDelete"
        >
          <Loader2 v-if="isDeleting" class="h-4 w-4 mr-2 animate-spin" />
          Delete Local
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
