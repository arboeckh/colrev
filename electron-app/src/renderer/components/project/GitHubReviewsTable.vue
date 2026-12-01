<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { Loader2 } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatDay, formatFullDate } from '@/lib/dates';
import { useConnectionStore } from '@/stores/connection';
import { useGithubReposStore } from '@/stores/github-repos';
import { useProjectsStore } from '@/stores/projects';
import type { GitHubRepo } from '@/types/window';

const router = useRouter();
const connection = useConnectionStore();
const githubRepos = useGithubReposStore();
const projects = useProjectsStore();

// Reviews added from this table stay in it, as Open: a row that vanished on
// success would leave nothing to click for what was just added.
const addedHere = ref<string[]>([]);

const rows = computed(() => {
  const available = new Set(githubRepos.availableRepos.map((r) => r.fullName));
  return githubRepos.remoteRepos
    .filter((r) => available.has(r.fullName) || addedHere.value.includes(r.fullName))
    .map((repo) => ({ repo, isLocal: !available.has(repo.fullName) }))
    .sort((a, b) => (Date.parse(b.repo.updatedAt) || 0) - (Date.parse(a.repo.updatedAt) || 0));
});

async function add(repo: GitHubRepo) {
  await githubRepos.cloneRepo(repo);
  if (projects.projects.some((p) => p.id === repo.name)) addedHere.value.push(repo.fullName);
}
</script>

<template>
  <div data-testid="github-projects-section">
    <!-- A refresh failed: the rows below are from before it. -->
    <p v-if="githubRepos.error && rows.length > 0" class="mb-3 break-words text-destructive">{{ githubRepos.error }}</p>

    <div
      v-if="githubRepos.isLoading && githubRepos.remoteRepos.length === 0"
      class="flex items-center justify-center gap-2 py-16 text-muted-foreground"
    >
      <Loader2 class="h-4 w-4 animate-spin" />
      <span>Looking for reviews on your GitHub account…</span>
    </div>

    <div v-else-if="githubRepos.error && rows.length === 0" class="py-16 text-center">
      <p class="mb-4 break-words text-destructive">{{ githubRepos.error }}</p>
      <Button variant="outline" :disabled="!connection.isOnline" @click="githubRepos.fetchRepos(true)">Retry</Button>
    </div>

    <p v-else-if="rows.length === 0" class="py-16 text-center text-muted-foreground" data-testid="github-empty">
      {{
        githubRepos.remoteRepos.length > 0
          ? 'All your reviews on GitHub are already on this computer.'
          : 'There are no reviews on your GitHub account yet.'
      }}
    </p>

    <div v-else class="rounded-xl border border-border bg-card">
      <Table class="min-w-[640px] table-fixed">
        <TableHeader>
          <TableRow class="hover:bg-transparent">
            <TableHead class="h-11 pl-6 text-[13px] text-muted-foreground">Name</TableHead>
            <TableHead class="h-11 w-40 text-[13px] text-muted-foreground">Visibility</TableHead>
            <TableHead class="h-11 w-32 text-[13px] text-muted-foreground">Updated</TableHead>
            <TableHead class="h-11 w-32"><span class="sr-only">Actions</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody class="[&>tr:last-child]:border-0">
          <TableRow v-for="{ repo, isLocal } in rows" :key="repo.fullName" :data-testid="`github-repo-${repo.name}`">
            <TableCell
              class="h-[60px] truncate py-0 pl-6 pr-4 text-[15px] font-medium text-ink-900"
              :title="repo.description ? `${repo.fullName}: ${repo.description}` : repo.fullName"
            >
              {{ repo.name }}
            </TableCell>
            <TableCell class="truncate py-0 text-ink-600">{{ repo.isPrivate ? 'Private' : 'Public' }}</TableCell>
            <TableCell class="truncate py-0 text-muted-foreground" :title="formatFullDate(repo.updatedAt)">
              {{ formatDay(repo.updatedAt) }}
            </TableCell>
            <TableCell class="py-0 pr-3 text-right">
              <Button
                v-if="isLocal"
                variant="ghost"
                class="w-24"
                :data-testid="`open-repo-${repo.name}`"
                @click="router.push(`/project/${repo.name}`)"
              >
                Open
              </Button>
              <Button
                v-else
                variant="outline"
                class="w-24"
                :disabled="githubRepos.isCloning(repo.fullName) || !connection.isOnline"
                :title="connection.isOnline ? undefined : 'Requires internet'"
                :aria-label="`Add ${repo.name} to this computer`"
                :data-testid="`clone-repo-${repo.name}`"
                @click="add(repo)"
              >
                <Loader2 v-if="githubRepos.isCloning(repo.fullName)" class="animate-spin" />
                {{ githubRepos.isCloning(repo.fullName) ? 'Adding' : 'Add' }}
              </Button>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </div>
  </div>
</template>
