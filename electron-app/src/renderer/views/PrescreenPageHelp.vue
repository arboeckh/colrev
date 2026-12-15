<script setup lang="ts">
import { Workflow, Rocket, Eye, GitMerge, ArrowRight, ClipboardList } from 'lucide-vue-next';
import HelpDrawer from '@/components/layout/HelpDrawer.vue';
import HelpSection from '@/components/layout/HelpSection.vue';
</script>

<template>
  <HelpDrawer
    title="Prescreen"
    subtitle="Dual-reviewer title and abstract screening with reconciliation."
  >
    <div class="space-y-7">
      <HelpSection :icon="Workflow" title="Three-phase workflow">
        Prescreen runs as a managed dual-reviewer task. Use the stepper at the top
        to move between phases:
        <ol class="mt-2 space-y-1 list-decimal list-inside marker:text-ink-400">
          <li><span class="text-ink-800 font-medium">Launch</span> — set up the task and assign reviewers.</li>
          <li><span class="text-ink-800 font-medium">Review</span> — each reviewer screens independently.</li>
          <li><span class="text-ink-800 font-medium">Reconcile</span> — combine both reviewers' decisions and resolve disagreements.</li>
        </ol>
        Reviewing alone has no Reconcile phase: there is nobody to disagree with.

      </HelpSection>

      <HelpSection :icon="Rocket" title="Launch phase">
        On the Launch tab, resolve any readiness blockers shown on the page (for
        example unsaved changes or missing collaborators), pick two different
        reviewers (or switch to <span class="text-ink-800 font-medium">Alone</span>
        to review every record yourself), and click
        <span class="text-ink-800 font-medium">Launch Prescreen Task</span>.
        CoLRev sets up a separate screening queue for each reviewer and may fetch
        missing abstracts before screening begins.
      </HelpSection>

      <HelpSection :icon="Eye" title="Review phase">
        Each reviewer opens the Review tab — the app opens their assigned queue
        automatically. Work through records one at a time: read the title and
        abstract, then click
        <span class="text-ink-800 font-medium">Include</span> or
        <span class="text-ink-800 font-medium">Exclude</span>. Use the progress
        bar to jump between records. When finished, click
        <span class="text-ink-800 font-medium">Continue to Reconciliation</span>,
        or <span class="text-ink-800 font-medium">Finish prescreen</span> when
        reviewing alone, which applies your decisions directly.
        If you are collaborating online, use
        <span class="text-ink-800 font-medium">Save to remote</span> so the other
        reviewer can see your progress.
      </HelpSection>

      <HelpSection :icon="GitMerge" title="Reconcile phase">
        Once both reviewers finish, open the Reconcile tab. Click
        <span class="text-ink-800 font-medium">Start Reconciliation</span> to walk
        through agreements and conflicts. CoLRev auto-resolves matching decisions
        and asks you to decide on disagreements. After reconciliation is applied,
        export an audit trail if needed.
      </HelpSection>

      <HelpSection :icon="ClipboardList" title="Records nobody screened">
        A prescreen ranked with ASReview can stop early: once a reviewer has marked
        the set number of records irrelevant in a row, the rest of their queue is
        left unread. At reconciliation such a record is excluded as
        <span class="text-ink-800 font-medium">not screened</span>, unless the other
        reviewer included it. When the prescreen is complete, the page counts these
        exclusions apart from the ones a person decided, and names the method, for
        example "ASReview 3.1.2, elas_u5, stopped after 50 irrelevant in a row". In a
        PRISMA 2020 flow diagram they are the records marked ineligible by automation
        tools. A record you include later no longer counts.
      </HelpSection>

      <HelpSection :icon="ArrowRight" title="Moving forward">
        After reconciliation is complete (or you finished reviewing alone), click
        <span class="text-ink-800 font-medium">Next</span> to proceed to PDFs,
        where full-text documents are retrieved and prepared for included records.
      </HelpSection>
    </div>
  </HelpDrawer>
</template>
