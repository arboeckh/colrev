<script setup lang="ts">
import {
  Workflow,
  Rocket,
  Eye,
  GitMerge,
  ArrowRight,
  ClipboardList,
  Sparkles,
  Hand,
} from 'lucide-vue-next';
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

      <HelpSection :icon="Sparkles" title="Ranking with ASReview">
        Under <span class="text-ink-800 font-medium">Order</span> on the Launch
        tab, choose <span class="text-ink-800 font-medium">Rank with ASReview</span>
        to have ASReview's active learning (model ELAS u5) order each reviewer's
        queue. The choice is saved as the project's default.
        <ul class="mt-2 space-y-1 list-disc list-inside marker:text-ink-400">
          <li>
            <span class="text-ink-800 font-medium">The ranked queue.</span> After
            each decision, ASReview learns from it and moves the records most
            likely to be relevant to the front of the records you have not seen
            yet. Each reviewer's model learns from their own decisions only, so the
            two reviewers see different orders. The progress bar shows your
            decisions in the order you made them, then the ranked rest.
          </li>
          <li>
            <span class="text-ink-800 font-medium">The random phase.</span> The
            model needs one included and one excluded record before it can rank.
            Until then the records come in random order. To get there faster, use
            <span class="text-ink-800 font-medium">Find a record you know is relevant</span>
            to search for one and include it.
          </li>
        </ul>
      </HelpSection>

      <HelpSection :icon="Hand" title="Stopping early">
        With ASReview, a reviewer need not read every record. The stopping rule
        fires after a number of irrelevant records in a row (50 unless set
        otherwise at launch); the page counts them, for example
        <span class="text-ink-800 font-medium">37 of 50 irrelevant in a row</span>.
        Once it fires, <span class="text-ink-800 font-medium">Stop screening</span>
        ends your review. You can also stop before it fires: the page warns you
        first, and the audit and the PRISMA count say that you stopped early.
        The records you leave unread are
        <span class="text-ink-800 font-medium">not screened</span>: they count as
        excluded, unless the other reviewer includes one, which makes it a
        conflict to resolve at reconciliation. A record neither reviewer read is
        excluded automatically, and the audit says so. You can screen on after
        stopping with <span class="text-ink-800 font-medium">Screen more records</span>.
      </HelpSection>

      <HelpSection :icon="GitMerge" title="Reconcile phase">
        Once both reviewers finish (or stop, when ranking with ASReview), open the Reconcile tab. Click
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
