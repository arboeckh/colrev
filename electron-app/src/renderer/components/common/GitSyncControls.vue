<script setup lang="ts">
import { computed } from 'vue';
import { ArrowUp, ArrowDown, Loader2, WifiOff } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useGitStore } from '@/stores/git';
import { useSyncStore } from '@/stores/sync';
import { usePendingChangesStore } from '@/stores/pendingChanges';
import { computeGitSyncState, isPushEnabled } from '@/lib/gitSyncState';
import SyncStatusIndicator from './SyncStatusIndicator.vue';

const git = useGitStore();
const sync = useSyncStore();
const pending = usePendingChangesStore();

const syncState = computed(() =>
  computeGitSyncState({
    ahead: git.ahead,
    behind: git.behind,
    pendingCount: pending.pendingCount,
    isOffline: git.isOffline,
    isResolving: git.isResolving,
    isPushing: git.isPushing,
    isPulling: git.isPulling,
    hasRemote: git.hasRemote,
    autoSave: !sync.autoSaveEnabled ? 'off' : sync.isSuspended ? 'held' : 'on',
  }),
);

async function handlePush() {
  const push = syncState.value.push;
  if (!isPushEnabled(push)) return;
  if (pending.hasPending) {
    const committed = await pending.commit('Save changes');
    if (!committed) return;
    await git.refreshStatus();
  }
  // Offline, the save above is all that can happen; auto-push uploads it when
  // the connection returns, and a push now would only fail and say so.
  if (git.ahead > 0 && !git.isOffline) {
    await sync.pushNow();
  }
}

async function handlePull() {
  const pull = syncState.value.pull;
  if (pull.status === 'divergedWarning') {
    await git.startDivergenceResolution();
  } else if (pull.status === 'active') {
    await sync.pullNow();
  }
}

const pushDisabled = computed(() => !isPushEnabled(syncState.value.push));

const pullDisabled = computed(() => {
  const s = syncState.value.pull.status;
  return s !== 'active' && s !== 'divergedWarning';
});

const pushButtonClass = computed(() => {
  const s = syncState.value.push.status;
  if (s === 'active') return 'border-blue-400 bg-blue-50 text-blue-700 hover:bg-blue-100';
  return 'text-muted-foreground border-border';
});

const pullButtonClass = computed(() => {
  const s = syncState.value.pull.status;
  if (s === 'divergedWarning') return 'border-destructive/50 bg-destructive/10 text-destructive hover:bg-destructive/20';
  if (s === 'active') return 'border-amber-400 bg-amber-50 text-amber-700 hover:bg-amber-100';
  return 'text-muted-foreground border-border';
});
</script>

<template>
  <div v-if="syncState.push.status !== 'hidden'" class="flex items-center gap-1.5">
    <SyncStatusIndicator />

    <TooltipProvider>
      <Tooltip>
        <!-- A disabled <button> emits no pointer events, so a tooltip attached
             directly to it never opens — exactly when the user most needs to
             know why the control is dead. The focusable wrapper carries the
             trigger instead, and the reason is also on the wrapper's title so
             it survives keyboard focus. -->
        <TooltipTrigger as-child>
          <span
            class="inline-flex"
            :tabindex="pushDisabled ? 0 : -1"
            :title="pushDisabled ? syncState.push.tooltip : undefined"
          >
            <Button
              variant="outline"
              size="sm"
              class="h-7 gap-1.5 text-xs px-2.5 transition-colors"
              :class="[pushButtonClass, pushDisabled ? 'pointer-events-none' : '']"
              :disabled="pushDisabled"
              data-testid="push-button"
              @click="handlePush"
            >
              <Loader2 v-if="syncState.push.status === 'loading'" class="h-3 w-3 animate-spin" />
              <WifiOff v-else-if="syncState.push.status === 'offline'" class="h-3 w-3" />
              <ArrowUp v-else class="h-3 w-3" />
              {{ syncState.push.label }}
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent v-if="syncState.push.tooltip">
          <p class="text-xs">{{ syncState.push.tooltip }}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>

    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger as-child>
          <span
            class="inline-flex"
            :tabindex="pullDisabled ? 0 : -1"
            :title="pullDisabled ? syncState.pull.tooltip : undefined"
          >
            <Button
              variant="outline"
              size="sm"
              class="h-7 gap-1.5 text-xs px-2.5 transition-colors"
              :class="[pullButtonClass, pullDisabled ? 'pointer-events-none' : '']"
              :disabled="pullDisabled"
              data-testid="pull-button"
              @click="handlePull"
            >
              <Loader2 v-if="syncState.pull.status === 'loading'" class="h-3 w-3 animate-spin" />
              <WifiOff v-else-if="syncState.pull.status === 'offline'" class="h-3 w-3" />
              <ArrowDown v-else class="h-3 w-3" />
              {{ syncState.pull.label }}
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent v-if="syncState.pull.tooltip">
          <p class="text-xs">{{ syncState.pull.tooltip }}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  </div>
</template>
