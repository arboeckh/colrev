import { computed, watch } from 'vue';
import { useGitStore } from '@/stores/git';
import { useProjectsStore } from '@/stores/projects';
import { currentStepLabel, rememberLastStep } from '@/lib/lastStep';

/** Notes the open review's step for the home page (see `lib/lastStep`). */
export function useRememberStep(): void {
  const projects = useProjectsStore();
  const git = useGitStore();

  const current = computed(() => {
    const project = projects.currentProject;
    // Before the git snapshot is in, the Approve step reads as not reached;
    // during a branch switch the statuses are a frozen copy.
    if (!project?.status || !git.snapshot || projects.isBranchSwitching) return null;
    return { path: project.path, label: currentStepLabel(projects.getStepStatus) };
  });

  watch(
    current,
    (value) => {
      if (value) rememberLastStep(value.path, value.label);
    },
    { immediate: true },
  );
}
