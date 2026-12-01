<script setup lang="ts">
import { useRouter } from 'vue-router';
import { User, LogOut, Github, EllipsisVertical, Check, Plus, Moon, Sun } from 'lucide-vue-next';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuLabel,
} from '@/components/ui/dropdown-menu';
import { useAuthStore } from '@/stores/auth';
import { useThemeStore } from '@/stores/theme';

defineProps<{
  /** The avatar alone, opening downwards: for a header, where a name has no room. */
  compact?: boolean;
}>();

const router = useRouter();
const auth = useAuthStore();
const theme = useThemeStore();

async function handleSignOut() {
  await auth.logout();
  router.push('/login');
}

function handleSignIn() {
  auth.isLocalMode = false;
  router.push('/login');
}

function handleAddAccount() {
  router.push('/login?addAccount=1');
}

async function handleSwitchAccount(login: string) {
  const result = await auth.switchAccount(login);
  if (result) {
    // Land on home before the full reload — the previous route may reference
    // a project that doesn't exist (or has stale state) under the new account.
    await router.push('/');
    window.location.reload();
  }
}
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger
      data-testid="user-menu-trigger"
      class="flex items-center gap-2 text-left text-sm outline-none hover:bg-accent transition-colors"
      :class="compact ? 'rounded-full p-1.5 focus-visible:ring-2 focus-visible:ring-ring' : 'w-full rounded-md p-2'"
      :aria-label="compact ? 'Account and appearance' : undefined"
    >
      <Avatar class="h-8 w-8 shrink-0">
        <AvatarImage v-if="auth.isAuthenticated && auth.user?.avatarUrl" :src="auth.user.avatarUrl" />
        <AvatarFallback class="bg-muted">
          <User class="h-4 w-4" />
        </AvatarFallback>
      </Avatar>

      <template v-if="!compact">
        <div v-if="auth.isAuthenticated" class="flex-1 min-w-0">
          <p class="truncate text-sm font-medium leading-none">{{ auth.user?.name || auth.user?.login }}</p>
          <p class="truncate text-xs text-muted-foreground mt-0.5">{{ auth.user?.email || `@${auth.user?.login}` }}</p>
        </div>
        <div v-else class="flex-1 min-w-0">
          <p class="text-sm text-muted-foreground">Local Mode</p>
        </div>

        <EllipsisVertical class="h-4 w-4 shrink-0 text-muted-foreground" />
      </template>
    </DropdownMenuTrigger>

    <DropdownMenuContent
      align="end"
      :side="compact ? 'bottom' : 'top'"
      :class="compact ? 'w-60' : 'w-[--reka-dropdown-menu-trigger-width]'"
    >
      <!-- The trigger shows no name, so the menu says whose account this is -->
      <template v-if="compact">
        <DropdownMenuLabel>
          <span class="block truncate text-sm font-medium">
            {{ auth.isAuthenticated ? auth.user?.name || auth.user?.login : 'Local Mode' }}
          </span>
          <span v-if="auth.isAuthenticated" class="block truncate text-xs font-normal text-muted-foreground">
            {{ auth.user?.email || `@${auth.user?.login}` }}
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
      </template>

      <!-- Account list (when multiple accounts) -->
      <template v-if="auth.accounts.length > 1">
        <DropdownMenuLabel class="text-xs text-muted-foreground font-normal">Switch account</DropdownMenuLabel>
        <DropdownMenuItem
          v-for="account in auth.accounts"
          :key="account.login"
          class="gap-2"
          :data-testid="`switch-account-${account.login}`"
          @click="handleSwitchAccount(account.login)"
        >
          <Avatar class="h-5 w-5 shrink-0">
            <AvatarImage :src="account.avatarUrl" />
            <AvatarFallback class="text-[9px] bg-muted">
              <User class="h-3 w-3" />
            </AvatarFallback>
          </Avatar>
          <span class="flex-1 truncate text-sm">{{ account.name || account.login }}</span>
          <Check v-if="account.isActive" class="h-3.5 w-3.5 shrink-0 text-primary" />
        </DropdownMenuItem>
        <DropdownMenuSeparator />
      </template>

      <!-- Appearance. The toggle used to live only in the Reviews-list header,
           which is unreachable from inside a project — where people actually
           spend their time. The user menu is on every screen. -->
      <DropdownMenuItem data-testid="theme-toggle" @click="theme.toggleTheme()">
        <Moon v-if="theme.theme !== 'dark'" class="h-4 w-4 mr-2" />
        <Sun v-else class="h-4 w-4 mr-2" />
        {{ theme.theme === 'dark' ? 'Light theme' : 'Dark theme' }}
      </DropdownMenuItem>

      <DropdownMenuSeparator v-if="auth.isAuthenticated" />

      <!-- Add another account -->
      <DropdownMenuItem v-if="auth.isAuthenticated" data-testid="add-account-button" @click="handleAddAccount">
        <Plus class="h-4 w-4 mr-2" />
        Add account
      </DropdownMenuItem>

      <!-- Sign out -->
      <DropdownMenuItem v-if="auth.isAuthenticated" data-testid="sign-out-button" @click="handleSignOut">
        <LogOut class="h-4 w-4 mr-2" />
        Sign out
      </DropdownMenuItem>

      <!-- Sign in (when not authenticated) -->
      <DropdownMenuItem v-if="!auth.isAuthenticated" @click="handleSignIn">
        <Github class="h-4 w-4 mr-2" />
        Sign in with GitHub
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
