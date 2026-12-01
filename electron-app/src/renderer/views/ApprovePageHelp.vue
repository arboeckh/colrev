<script setup lang="ts">
import { ShieldCheck, GitMerge, Tag, Repeat } from 'lucide-vue-next';
import HelpDrawer from '@/components/layout/HelpDrawer.vue';
import HelpSection from '@/components/layout/HelpSection.vue';
</script>

<template>
  <HelpDrawer
    title="Approve"
    subtitle="Make your work the approved version of the review."
  >
    <div class="space-y-7">
      <HelpSection :icon="ShieldCheck" title="What approving does">
        Every step of the pipeline works in a working copy of your review. When you click
        <span class="text-ink-800 font-medium">Approve</span>, CoLRev makes that working
        copy the <span class="text-ink-800 font-medium">approved version</span>. On GitHub
        the approved version lives on the <span class="text-ink-800 font-medium">main</span>
        branch and the working copy on <span class="text-ink-800 font-medium">dev</span>.
      </HelpSection>

      <HelpSection :icon="GitMerge" title="What waits for approval">
        The page counts the records that have passed every step (synthesized at Data)
        since the approved version, and shows how far the new ones got through Search →
        Prescreen → Screen → Data. Approving takes along every other change too: records
        that were excluded or are still at an earlier step, the settings, the definition.
        Unsaved changes are saved first when you approve. In the sidebar, Approve shows
        the count of records that passed every step once every earlier step is done.
      </HelpSection>

      <HelpSection :icon="Repeat" title="Approve as often as you like">
        Approving is not final and publishes nothing. It updates the version collaborators
        start from; you can keep working and approve again later.
      </HelpSection>

      <HelpSection :icon="Tag" title="Then release">
        A release is a permanent, citable snapshot, made on the
        <span class="text-ink-800 font-medium">Release</span> page. It is always made from
        the approved version, so only approved changes are ever released.
      </HelpSection>
    </div>
  </HelpDrawer>
</template>
