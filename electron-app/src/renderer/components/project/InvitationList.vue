<script setup lang="ts">
import { ref } from 'vue';
import { Loader2 } from 'lucide-vue-next';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import type { RepoInvitation } from '@/types/window';
import { useAuthStore } from '@/stores/auth';
import { useConnectionStore } from '@/stores/connection';
import { useGithubReposStore } from '@/stores/github-repos';
import { useNotificationsStore } from '@/stores/notifications';
import { useProjectsStore } from '@/stores/projects';

const auth = useAuthStore();
const connection = useConnectionStore();
const githubRepos = useGithubReposStore();
const notifications = useNotificationsStore();
const projects = useProjectsStore();

const offlineTooltip = 'Requires internet';

const invitations = ref<RepoInvitation[]>([]);
const acceptingInvitationId = ref<number | null>(null);
const decliningInvitationId = ref<number | null>(null);

async function loadInvitations() {
  if (!auth.isAuthenticated) return;
  try {
    const result = await window.github.listInvitations();
    if (result.success) {
      invitations.value = result.invitations;
    }
  } catch {
    // Non-critical
  }
}

async function acceptInvitation(inv: RepoInvitation) {
  acceptingInvitationId.value = inv.id;
  try {
    const result = await window.github.acceptInvitation({ invitationId: inv.id });
    if (result.success) {
      invitations.value = invitations.value.filter((i) => i.id !== inv.id);

      // Clone from the URL the invitation itself carries (the API's
      // repository.html_url; the fake client's local bare path) — deriving a
      // github.com URL from the name breaks any non-github remote.
      const cloneUrl = inv.repoUrl || `https://github.com/${inv.repoFullName}.git`;
      const projectId = inv.repoFullName.split('/').pop() || inv.repoFullName;

      // Automatically clone the repo locally
      try {
        const cloneResult = await window.github.cloneRepo({ cloneUrl, projectId });
        if (cloneResult.success) {
          projects.addProject(projectId, cloneResult.path, projectId, true);
          // Its own title and date, in place of the repository's name.
          void projects.discoverProjects();
          notifications.success('Review added', `${inv.repoFullName} has been added locally`);
        } else {
          notifications.warning('Invitation accepted', `Accepted ${inv.repoFullName} but clone failed: ${cloneResult.error || 'Unknown error'}. You can add it under Add from GitHub.`);
        }
      } catch {
        notifications.warning('Invitation accepted', `Accepted ${inv.repoFullName} but couldn't clone automatically. You can add it under Add from GitHub.`);
      }

      // Refresh GitHub repos so it moves out of "available"
      githubRepos.fetchRepos(true);
    } else {
      notifications.error('Failed to accept', result.error || 'Unknown error');
    }
  } catch (err) {
    notifications.error('Failed to accept', err instanceof Error ? err.message : 'Unknown error');
  } finally {
    acceptingInvitationId.value = null;
  }
}

async function declineInvitation(inv: RepoInvitation) {
  decliningInvitationId.value = inv.id;
  try {
    const result = await window.github.declineInvitation({ invitationId: inv.id });
    if (result.success) {
      invitations.value = invitations.value.filter((i) => i.id !== inv.id);
      notifications.success('Invitation declined', `You declined the invitation to ${inv.repoFullName}`);
    } else {
      notifications.error('Failed to decline', result.error || 'Unknown error');
    }
  } catch (err) {
    notifications.error('Failed to decline', err instanceof Error ? err.message : 'Unknown error');
  } finally {
    decliningInvitationId.value = null;
  }
}

function isBusy(inv: RepoInvitation): boolean {
  return acceptingInvitationId.value === inv.id || decliningInvitationId.value === inv.id;
}

loadInvitations();
defineExpose({ reload: loadInvitations });
</script>

<template>
  <div v-if="invitations.length > 0" class="flex flex-col gap-2" data-testid="pending-invitations">
    <section
      v-for="inv in invitations"
      :key="inv.id"
      :aria-label="`Invitation to ${inv.repoFullName}`"
      class="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border border-eucalyptus-300/70 bg-eucalyptus-50 py-3.5 pl-6 pr-4"
    >
      <Avatar class="h-9 w-9 shrink-0">
        <AvatarImage :src="inv.inviterAvatarUrl" />
        <AvatarFallback class="bg-eucalyptus-700 text-xs font-medium text-cream-50">
          {{ inv.inviter.slice(0, 2).toUpperCase() }}
        </AvatarFallback>
      </Avatar>
      <div class="min-w-0 flex-[1_1_260px]">
        <div class="truncate text-[15px] font-medium text-ink-900" :title="inv.repoFullName">{{ inv.repoFullName }}</div>
        <div class="truncate text-ink-600">{{ inv.inviter }} invited you to this review</div>
      </div>
      <div class="flex shrink-0 gap-2">
        <Button
          variant="ghost"
          class="hover:bg-eucalyptus-100"
          :disabled="isBusy(inv) || !connection.isOnline"
          :title="connection.isOnline ? undefined : offlineTooltip"
          data-testid="decline-invitation"
          @click="declineInvitation(inv)"
        >
          <Loader2 v-if="decliningInvitationId === inv.id" class="animate-spin" />
          {{ decliningInvitationId === inv.id ? 'Declining…' : 'Decline' }}
        </Button>
        <Button
          :disabled="isBusy(inv) || !connection.isOnline"
          :title="connection.isOnline ? undefined : offlineTooltip"
          data-testid="accept-invitation"
          @click="acceptInvitation(inv)"
        >
          <Loader2 v-if="acceptingInvitationId === inv.id" class="animate-spin" />
          {{ acceptingInvitationId === inv.id ? 'Accepting…' : 'Accept' }}
        </Button>
      </div>
    </section>
  </div>
</template>
