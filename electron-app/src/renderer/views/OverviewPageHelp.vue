<script setup lang="ts">
import { LayoutDashboard, Upload, Share2, Tag, ArrowRight } from 'lucide-vue-next';
import HelpDrawer from '@/components/layout/HelpDrawer.vue';
import HelpSection from '@/components/layout/HelpSection.vue';
</script>

<template>
  <HelpDrawer
    title="Overview"
    subtitle="Your review's home base — track progress, approve and release, and collaborate."
  >
    <div class="space-y-7">
      <HelpSection :icon="LayoutDashboard" title="What this page is for">
        The overview is where you orient yourself. It shows how far your review has
        progressed, whether work waits to be approved, and how to collaborate with
        others. Use <span class="text-ink-800 font-medium">Continue to …</span> in the
        header to jump to whichever step needs attention next.
      </HelpSection>

      <HelpSection :icon="Upload" title="Approving">
        While you work, changes stay in a working copy. The
        <span class="text-ink-800 font-medium">Approve</span> step, the last one of the
        pipeline, makes that working copy the approved version of your review — on
        GitHub this lives on the <span class="text-ink-800 font-medium">main</span>
        branch. The overview says how many records have passed every step and wait for approval,
        and links there.
        Approving publishes nothing and can be done as often as you like.
      </HelpSection>

      <HelpSection :icon="Share2" title="Sharing &amp; collaborators">
        Use <span class="text-ink-800 font-medium">Push to GitHub</span> to back up
        your project online and enable dual-reviewer screening. From here you can
        open the project on GitHub, invite collaborators by username, and see
        pending invitations. Dual-reviewer prescreen and screen tasks need the
        project online with at least two collaborators.
      </HelpSection>

      <HelpSection :icon="Tag" title="Releases">
        A release is a named, frozen snapshot of your review at a specific moment
        (for example v1.0) — something you can link to in a paper. Releases are made
        on the <span class="text-ink-800 font-medium">Release</span> page, always from
        the approved version: only approved changes are released.
      </HelpSection>

      <HelpSection :icon="ArrowRight" title="Where to go next">
        The pipeline runs Definition → Search → Preprocessing → Prescreen → PDFs →
        Screen → Data → Approve. The header button takes you directly to the step that
        still needs work based on current record counts and task state. In a new review
        with no records yet, it points to the Definition until you have written one,
        then to Search.
      </HelpSection>
    </div>
  </HelpDrawer>
</template>
