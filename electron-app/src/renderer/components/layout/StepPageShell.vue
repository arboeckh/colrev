<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Check, AlertCircle, HelpCircle, ChevronRight } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
} from '@/components/ui/sheet';
import { useProjectsStore } from '@/stores/projects';
import { resolveNextStepRoute } from '@/lib/stepPageShell';
import type { WorkflowStep } from '@/types/project';
import type { Component } from 'vue';

const props = defineProps<{
  step: WorkflowStep | null;
  subtitle: string;
  pageHelp: Component;
  nextOverride?: string;
  nextLabel?: string;
}>();

const projects = useProjectsStore();
const route = useRoute();
const router = useRouter();

const isHelpOpen = ref(false);

const stepStatus = computed(() =>
  props.step ? projects.getStepStatus(props.step) : null,
);

const statusClasses = computed(() => {
  switch (stepStatus.value) {
    case 'complete':
      return 'border-eucalyptus-600 bg-eucalyptus-600 text-cream-50';
    case 'active':
      return 'border-eucalyptus-700 bg-card text-eucalyptus-700';
    case 'warning':
      return 'border-amber-accent bg-amber-accent text-cream-50';
    default:
      return 'border-ink-200 bg-card';
  }
});

const title = computed(() => (route.meta.title as string | undefined) ?? '');

const nextRoute = computed(() =>
  resolveNextStepRoute(props.step, projects.currentProjectId ?? null, props.nextOverride),
);

/**
 * Whether "Next" should carry primary emphasis.
 *
 * Next stays clickable — moving around a review is never destructive, and
 * trapping people on a step is worse than letting them look ahead. But it
 * should not be the loudest control on a step that hasn't been done: on an
 * empty Search page a solid Next out-competed "Add source", which is the
 * actual task. Primary emphasis is earned by finishing the step.
 */
const isNextPrimary = computed(() => !props.step || stepStatus.value === 'complete');

watch(route, () => {
  isHelpOpen.value = false;
});

function goNext() {
  if (nextRoute.value) {
    router.push(nextRoute.value);
  }
}
</script>

<template>
  <div class="flex flex-col h-full">
    <!-- Shell header -->
    <div
      class="@container flex items-center gap-4 px-6 py-3 border-b shrink-0"
      data-testid="step-page-shell-header"
    >
      <!-- Left: status circle + title block + help button -->
      <div class="flex items-center gap-3 @4xl:gap-4 min-w-0 shrink">
        <!-- Status circle (omitted when step === null) -->
        <div
          v-if="step && stepStatus"
          class="hidden @2xl:flex h-6 w-6 items-center justify-center rounded-full border-2 shrink-0 transition-all"
          :class="statusClasses"
          data-testid="step-status-circle"
          :data-step-status="stepStatus"
        >
          <Check v-if="stepStatus === 'complete'" class="h-3.5 w-3.5" />
          <AlertCircle v-else-if="stepStatus === 'warning'" class="h-3.5 w-3.5" />
          <div v-else-if="stepStatus === 'active'" class="h-2 w-2 rounded-full bg-current" />
        </div>

        <!-- Title + subtitle -->
        <div class="min-w-0">
          <h2 class="text-xl font-bold leading-tight truncate" data-testid="page-title">{{ title }}</h2>
          <p
            class="hidden @2xl:block text-sm text-muted-foreground truncate"
            :title="subtitle"
            data-testid="page-subtitle"
          >
            {{ subtitle }}
          </p>
        </div>

        <!-- Help button -->
        <Button
          variant="ghost"
          size="sm"
          class="gap-1.5 shrink-0 text-muted-foreground hover:text-foreground"
          aria-label="Help"
          data-testid="help-button"
          @click="isHelpOpen = true"
        >
          <HelpCircle class="h-4 w-4" />
          <span class="hidden @4xl:inline">Help</span>
        </Button>
      </div>

      <!-- Middle: page-level controls (e.g. a phase stepper) in the space
           between the title and Next, instead of a row of their own. -->
      <div
        v-if="$slots.header"
        class="flex-1 min-w-fit flex items-center justify-center"
        data-testid="step-page-shell-header-slot"
      >
        <slot name="header" />
      </div>
      <div v-else class="flex-1" />

      <!-- Right: Next. Always available, but only emphasised once the step is
           done — see isNextPrimary. -->
      <Button
        v-if="nextRoute"
        class="shrink-0"
        :variant="isNextPrimary ? 'default' : 'outline'"
        data-testid="next-button"
        :data-next-emphasis="isNextPrimary ? 'primary' : 'secondary'"
        @click="goNext"
      >
        {{ nextLabel ?? 'Next' }}
        <ChevronRight class="h-4 w-4 ml-1" />
      </Button>
    </div>

    <!-- Page body -->
    <div class="flex-1 overflow-auto">
      <slot />
    </div>

    <!-- Help sheet -->
    <Sheet v-model:open="isHelpOpen">
      <SheetContent
        side="right"
        overlay-class="bg-transparent"
        class="w-[560px] sm:max-w-[560px] overflow-y-auto p-0 gap-0"
      >
        <component :is="pageHelp" />
      </SheetContent>
    </Sheet>
  </div>
</template>
