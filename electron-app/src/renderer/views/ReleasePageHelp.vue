<script setup lang="ts">
import { Tag, ShieldCheck, Github, Hash } from 'lucide-vue-next';
import HelpDrawer from '@/components/layout/HelpDrawer.vue';
import HelpSection from '@/components/layout/HelpSection.vue';
</script>

<template>
  <HelpDrawer
    title="Release"
    subtitle="Permanent, citable versions of your approved review."
  >
    <div class="space-y-7">
      <HelpSection :icon="Tag" title="What a release is">
        A release is a named, frozen snapshot of your review (for example v1.0) that you
        can link to in a paper. It stays fixed while the review moves on.
      </HelpSection>

      <HelpSection :icon="ShieldCheck" title="Only approved changes are released">
        A release is made from the approved version of the review, never from your working
        copy. Changes you have not approved on the
        <span class="text-ink-800 font-medium">Approve</span> step are not in it; approve
        them first if they should be.
      </HelpSection>

      <HelpSection :icon="Hash" title="Choosing a version">
        Use a minor version for updates, such as added sources, and a major version for a
        significant new version of the review.
      </HelpSection>

      <HelpSection :icon="Github" title="Where releases live">
        Releases are created on GitHub, so the review has to be there. Each one tags the
        approved version and appears in the list on this page.
      </HelpSection>
    </div>
  </HelpDrawer>
</template>
