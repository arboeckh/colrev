/**
 * Prescreen navigation must not wait on the backend.
 *
 * The RPC pipe is strictly serial — one Python request at a time, behind the
 * main-process git mutex — and every write drags a refresh tail behind it. So
 * awaiting `prescreen_record` before advancing put seconds between the click
 * and the next abstract, on queues of eight records. The decision is applied
 * locally and the walkthrough advances immediately; the write is flushed on a
 * background chain that preserves click order and rolls back on failure.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import {
  branchDeltaResponse,
  setupRendererTest,
  settingsResponse,
  statusResponse,
  tasksResponse,
  type RendererTestContext,
} from '@/test/harness';
import { useProjectDataStore } from '@/stores/projectData';
import { useManagedReviewStore } from '@/stores/managedReview';
import type { ManagedReviewTask, PrescreenQueueRecord } from '@/types/generated/rpc';
import PrescreenPage from './PrescreenPage.vue';

vi.mock('@/components/layout/StepPageShell.vue', () => ({
  default: { name: 'StepPageShell', template: '<div><slot /></div>' },
}));

function queueRecord(id: string) {
  return {
    id,
    title: `Title ${id}`,
    author: 'Author',
    year: '2024',
    abstract: `Abstract ${id}`,
    can_enrich: false,
    journal: null,
    booktitle: null,
    doi: null,
    pubmedid: null,
  };
}

const RECORD_IDS = ['r1', 'r2', 'r3'];

function stubQueue(ctx: RendererTestContext, ids: string[] = RECORD_IDS) {
  ctx.mock.rpc.on('get_prescreen_queue', () => ({
    success: true,
    project_id: 'lit-review',
    total_count: ids.length,
    records: ids.map(queueRecord),
  }));
}

// The page listens on `window`; a page left mounted would answer the next
// test's key presses too.
let mounted: VueWrapper[] = [];

afterEach(() => {
  mounted.forEach((w) => w.unmount());
  mounted = [];
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function mountPage(ctx: RendererTestContext, branch = 'dev'): Promise<VueWrapper> {
  ctx.openProject();
  ctx.setGitState({ branch });
  const wrapper = mount(PrescreenPage);
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

function currentRecordId(wrapper: VueWrapper): string {
  return wrapper.find('[data-testid="prescreen-record-id"]').text();
}

/** Step past the decision debounce, as a user reading the next abstract would. */
function afterReading(): void {
  vi.setSystemTime(Date.now() + 1000);
}

function press(key: string, init: KeyboardEventInit = {}): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
}

describe('PrescreenPage decisions', () => {
  let ctx: RendererTestContext;

  beforeEach(() => {
    // Only Date is faked: the debounce reads it, flushPromises does not.
    vi.useFakeTimers({ toFake: ['Date'] });
    ctx = setupRendererTest();
    // Access control is out of scope here: no managed task, no branch switch.
    ctx.mock.rpc.onError('get_current_managed_review_task', { message: 'not managed' });
    ctx.mock.rpc.on('list_managed_review_tasks', () => tasksResponse('prescreen'));
    stubQueue(ctx);
  });

  it('advances to the next record before the write resolves', async () => {
    // A decision RPC that never settles: if navigation awaited it, the page
    // would still be showing r1.
    ctx.mock.rpc.on('prescreen_record', () => new Promise(() => {}));

    const wrapper = await mountPage(ctx);
    expect(currentRecordId(wrapper)).toBe('r1');

    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();

    expect(currentRecordId(wrapper)).toBe('r2');
    expect(ctx.mock.rpc.countOf('prescreen_record')).toBe(1);
  });

  it('sends decisions in click order even though clicks do not wait', async () => {
    const resolvers: (() => void)[] = [];
    ctx.mock.rpc.on(
      'prescreen_record',
      (params) =>
        new Promise((resolve) => {
          resolvers.push(() =>
            resolve({
              success: true,
              project_id: 'lit-review',
              record: {
                id: params.record_id as string,
                decision: params.decision as 'include' | 'exclude',
                new_status: 'rev_prescreen_included',
              },
              remaining_count: 1,
              already_decided: false,
            }),
          );
        }),
    );

    const wrapper = await mountPage(ctx);
    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();
    afterReading();
    await wrapper.find('[data-testid="prescreen-btn-exclude"]').trigger('click');
    await flushPromises();

    // The second write is still queued behind the first — a parallel fan-out
    // would have sent both and could reorder them on the wire.
    expect(ctx.mock.rpc.countOf('prescreen_record')).toBe(1);
    resolvers[0]();
    await flushPromises();
    expect(ctx.mock.rpc.countOf('prescreen_record')).toBe(2);

    const sent = ctx.mock.rpc.callsTo('prescreen_record').map((c) => c.params.record_id);
    expect(sent).toEqual(['r1', 'r2']);
  });

  it('does not let a lagging response bounce the remaining count back up', async () => {
    // Each response reports the tree as of *that* write, so while later
    // decisions are still queued it trails the optimistic count.
    const resolvers: ((remaining: number) => void)[] = [];
    ctx.mock.rpc.on(
      'prescreen_record',
      (params) =>
        new Promise((resolve) => {
          resolvers.push((remaining: number) =>
            resolve({
              success: true,
              project_id: 'lit-review',
              record: {
                id: params.record_id as string,
                decision: params.decision as 'include' | 'exclude',
                new_status: 'rev_prescreen_included',
              },
              remaining_count: remaining,
              already_decided: false,
            }),
          );
        }),
    );

    const wrapper = await mountPage(ctx);
    const remaining = () =>
      wrapper.find('[data-testid="prescreen-remaining-count"]').text();

    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();
    afterReading();
    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();
    expect(remaining()).toBe('1 remaining');

    // The first write lands while the second is still queued. Its count is one
    // decision behind; adopting it here is the visible bounce.
    resolvers[0](2);
    await flushPromises();
    expect(remaining()).toBe('1 remaining');

    // Once the chain drains, the server's count is the authority again.
    resolvers[1](1);
    await flushPromises();
    expect(remaining()).toBe('1 remaining');
  });

  it('rolls the record back to undecided when the write fails', async () => {
    ctx.mock.rpc.onError('prescreen_record', { message: 'disk full' });

    const wrapper = await mountPage(ctx);
    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();

    // The page moved on optimistically, then the failure put r1 back in play.
    expect(currentRecordId(wrapper)).toBe('r2');
    expect(wrapper.find('[data-testid="prescreen-included-count"]').text()).toBe('0');
    expect(wrapper.find('[data-testid="prescreen-remaining-count"]').text()).toBe('3 remaining');
  });
});

describe('PrescreenPage changing a decision already made', () => {
  let ctx: RendererTestContext;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ctx = setupRendererTest();
    ctx.mock.rpc.onError('get_current_managed_review_task', { message: 'not managed' });
    ctx.mock.rpc.on('list_managed_review_tasks', () => tasksResponse('prescreen'));
    stubQueue(ctx);
    ctx.mock.rpc.on('prescreen_record', (params) => ({
      success: true,
      project_id: 'lit-review',
      record: {
        id: params.record_id as string,
        decision: params.decision as 'include' | 'exclude',
        new_status: 'rev_prescreen_included',
      },
      remaining_count: 2,
      already_decided: false,
    }));
    ctx.mock.rpc.on('update_prescreen_decisions', () => ({
      success: true,
      project_id: 'lit-review',
      changes_count: 1,
      message: 'ok',
      updated_records: ['r1'],
      skipped: [],
    }));
  });

  it('revises the decision on a record jumped back to', async () => {
    const wrapper = await mountPage(ctx);
    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();
    expect(currentRecordId(wrapper)).toBe('r2');

    await wrapper.find('[data-testid="prescreen-btn-previous"]').trigger('click');
    await flushPromises();
    expect(currentRecordId(wrapper)).toBe('r1');

    const exclude = wrapper.find('[data-testid="prescreen-btn-exclude"]');
    expect(exclude.exists()).toBe(true);
    expect(wrapper.find('[data-testid="prescreen-btn-include"]').attributes('aria-pressed')).toBe('true');

    afterReading();
    await exclude.trigger('click');
    await flushPromises();

    expect(ctx.mock.rpc.countOf('update_prescreen_decisions')).toBe(1);
    expect(ctx.mock.rpc.countOf('prescreen_record')).toBe(1);
    expect(currentRecordId(wrapper)).toBe('r2');

    await wrapper.find('[data-testid="prescreen-btn-previous"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="prescreen-btn-exclude"]').attributes('aria-pressed')).toBe('true');
  });
});

describe('PrescreenPage managed access', () => {
  let ctx: RendererTestContext;

  beforeEach(() => {
    ctx = setupRendererTest();
    ctx.mock.rpc.onError('get_current_managed_review_task', { message: 'not managed' });
    stubQueue(ctx);
  });

  it('fails closed with a Retry when the task list cannot be read', async () => {
    ctx.mock.rpc.onError('list_managed_review_tasks', { message: 'backend down' });

    const wrapper = await mountPage(ctx);

    // No queue, so no decision can land on dev during an active task.
    expect(wrapper.text()).toContain('Could not check your review assignment');
    expect(wrapper.find('[data-testid="prescreen-btn-include"]').exists()).toBe(false);

    ctx.mock.rpc.on('list_managed_review_tasks', () => tasksResponse('prescreen'));
    await wrapper.get('[data-testid="managed-access-retry"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="managed-access-retry"]').exists()).toBe(false);
    expect(currentRecordId(wrapper)).toBe('r1');
  });

  it('runs a full invalidation that arrived mid-pass once the pass is done', async () => {
    ctx.mock.rpc.on('list_managed_review_tasks', () => tasksResponse('prescreen'));
    ctx.mock.rpc
      .on('get_status', statusResponse())
      .on('get_settings', settingsResponse())
      .on('get_branch_delta', branchDeltaResponse());
    let first = true;
    ctx.mock.rpc.on('get_prescreen_queue', async () => {
      if (first) {
        first = false;
        // A pull lands while the page is still loading its queue: the epoch
        // bump discards this response, so only a second pass can fill the queue.
        await useProjectDataStore().invalidateAll();
      }
      return {
        success: true,
        project_id: 'lit-review',
        total_count: 1,
        records: [queueRecord('r1')],
      };
    });

    const wrapper = await mountPage(ctx);
    await vi.waitFor(() => expect(ctx.mock.rpc.countOf('get_prescreen_queue')).toBe(2));
    await flushPromises();

    expect(currentRecordId(wrapper)).toBe('r1');
  });
});

describe('PrescreenPage keyboard decisions', () => {
  let ctx: RendererTestContext;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ctx = setupRendererTest();
    ctx.mock.rpc.onError('get_current_managed_review_task', { message: 'not managed' });
    ctx.mock.rpc.on('list_managed_review_tasks', () => tasksResponse('prescreen'));
    ctx.mock.rpc.on('prescreen_record', () => new Promise(() => {}));
    stubQueue(ctx);
  });

  afterEach(() => {
    document.querySelectorAll('[role="dialog"]').forEach((el) => el.remove());
  });

  it('decides with the arrow keys', async () => {
    const wrapper = await mountPage(ctx);

    press('ArrowRight');
    await flushPromises();

    expect(currentRecordId(wrapper)).toBe('r2');
    expect(ctx.mock.rpc.callsTo('prescreen_record')[0].params).toMatchObject({
      record_id: 'r1',
      decision: 'include',
    });
  });

  it('ignores a held key', async () => {
    const wrapper = await mountPage(ctx);

    press('ArrowRight', { repeat: true });
    await flushPromises();

    expect(currentRecordId(wrapper)).toBe('r1');
    expect(ctx.mock.rpc.countOf('prescreen_record')).toBe(0);
  });

  it('decides one record for a double-click, not two', async () => {
    const wrapper = await mountPage(ctx);

    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();

    expect(currentRecordId(wrapper)).toBe('r2');
    expect(ctx.mock.rpc.countOf('prescreen_record')).toBe(1);

    // Once the user has had time to read r2, the next decision lands.
    afterReading();
    press('ArrowLeft');
    await flushPromises();
    // (Its write queues behind the first, which never settles here.)
    expect(currentRecordId(wrapper)).toBe('r3');
  });

  it('ignores an arrow pressed with a modifier', async () => {
    const wrapper = await mountPage(ctx);

    for (const mod of ['metaKey', 'altKey', 'ctrlKey', 'shiftKey'] as const) {
      press('ArrowRight', { [mod]: true });
    }
    await flushPromises();

    expect(currentRecordId(wrapper)).toBe('r1');
    expect(ctx.mock.rpc.countOf('prescreen_record')).toBe(0);
  });

  it('ignores arrows while a dialog is open over the page', async () => {
    const wrapper = await mountPage(ctx);
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);

    press('ArrowRight');
    press('ArrowDown');
    await flushPromises();
    expect(currentRecordId(wrapper)).toBe('r1');
    expect(ctx.mock.rpc.countOf('prescreen_record')).toBe(0);

    dialog.remove();
    press('ArrowRight');
    await flushPromises();
    expect(currentRecordId(wrapper)).toBe('r2');
  });

  it('writes no decision from the arrow keys when read-only', async () => {
    const wrapper = await mountPage(ctx, 'main');

    press('ArrowRight');
    press('ArrowLeft');
    await flushPromises();

    expect(ctx.mock.rpc.countOf('prescreen_record')).toBe(0);
    expect(currentRecordId(wrapper)).toBe('r1');
  });
});

describe('PrescreenPage last decision', () => {
  let ctx: RendererTestContext;

  beforeEach(() => {
    ctx = setupRendererTest();
    ctx.mock.rpc.onError('get_current_managed_review_task', { message: 'not managed' });
    ctx.mock.rpc.on('list_managed_review_tasks', () => tasksResponse('prescreen'));
    stubQueue(ctx, ['r1']);
    ctx.mock.rpc.on('prescreen_record', (params) => ({
      success: true,
      project_id: 'lit-review',
      record: {
        id: params.record_id as string,
        decision: params.decision as 'include' | 'exclude',
        new_status: 'rev_prescreen_included',
      },
      remaining_count: 0,
      already_decided: false,
    }));
  });

  it('shows the completion screen, not "No records", while the final refresh runs', async () => {
    // The refresh that reads the final counts never settles.
    vi.spyOn(useProjectDataStore(), 'refreshNow').mockReturnValue(new Promise(() => {}));

    const wrapper = await mountPage(ctx);
    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();

    expect(wrapper.text()).not.toContain('No records to prescreen');
    expect(wrapper.find('[data-testid="prescreen-complete"]').exists()).toBe(true);
  });

  it('shows no counts until the final refresh has read them', async () => {
    // Before the refresh lands, the status still predates the last decision:
    // its counts are one record short, and must not be shown.
    let finishRefresh: () => void = () => {};
    vi.spyOn(useProjectDataStore(), 'refreshNow').mockReturnValue(
      new Promise<void>((resolve) => {
        finishRefresh = resolve;
      }),
    );

    const wrapper = await mountPage(ctx);
    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="prescreen-complete"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="prescreen-complete-counting"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="prescreen-complete-total"]').exists()).toBe(false);

    finishRefresh();
    await flushPromises();

    expect(wrapper.find('[data-testid="prescreen-complete-counting"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="prescreen-complete-total"]').exists()).toBe(true);
  });
});

/**
 * PRISMA 2020 reports the records excluded by automation tools apart. After a
 * prescreen ranked with ASReview, those are the records nobody screened: the
 * completion screen says how many, and with which method.
 */
describe('PrescreenPage records nobody screened', () => {
  let ctx: RendererTestContext;

  beforeEach(() => {
    ctx = setupRendererTest();
    ctx.mock.rpc.onError('get_current_managed_review_task', { message: 'not managed' });
    ctx.mock.rpc.on('list_managed_review_tasks', () => tasksResponse('prescreen'));
    stubQueue(ctx, ['r1']);
    ctx.mock.rpc.on('prescreen_record', (params) => ({
      success: true,
      project_id: 'lit-review',
      record: {
        id: params.record_id as string,
        decision: params.decision as 'include' | 'exclude',
        new_status: 'rev_prescreen_excluded',
      },
      remaining_count: 0,
      already_decided: false,
    }));
  });

  async function finishQueue(): Promise<VueWrapper> {
    const wrapper = await mountPage(ctx);
    await wrapper.find('[data-testid="prescreen-btn-exclude"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="prescreen-complete"]').exists()).toBe(true);
    return wrapper;
  }

  it('reports them apart from the exclusions a person decided, and names the method', async () => {
    ctx.mock.rpc.on('get_prescreen_automation_report', () => ({
      success: true,
      project_id: 'lit-review',
      excluded_count: 40,
      not_screened_count: 31,
      methods: [
        {
          asreview_version: '3.1.2',
          model: 'elas_u5',
          stopping_rule: 'n_consecutive_irrelevant',
          stopping_n: 50,
          not_screened_count: 31,
        },
      ],
    }));

    const wrapper = await finishQueue();

    const text = (id: string) => wrapper.find(`[data-testid="prescreen-complete-${id}"]`).text();
    expect(text('not-screened-count')).toBe('31');
    expect(text('decided-count')).toBe('9');
    expect(text('not-screened')).toContain('Of the 40 excluded, 31 were never screened');
    expect(text('automation-method')).toContain(
      'Method: ASReview 3.1.2, elas_u5, stopped after 50 irrelevant in a row.',
    );
  });

  it('says nothing more when every exclusion was decided', async () => {
    ctx.mock.rpc.on('get_prescreen_automation_report', () => ({
      success: true,
      project_id: 'lit-review',
      excluded_count: 1,
      not_screened_count: 0,
      methods: [],
    }));

    const wrapper = await finishQueue();

    expect(wrapper.find('[data-testid="prescreen-complete-total"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="prescreen-complete-not-screened"]').exists()).toBe(false);
  });

  it('still shows the counts when the report cannot be read', async () => {
    ctx.mock.rpc.onError('get_prescreen_automation_report', { message: 'boom' });

    const wrapper = await finishQueue();

    expect(wrapper.find('[data-testid="prescreen-complete-total"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="prescreen-complete-not-screened"]').exists()).toBe(false);
  });
});

/**
 * The queue map and its "Record n of N" counter show the whole round from the
 * first record. They used to show a first page of 50 and grow once it was done.
 */
describe('PrescreenPage whole queue', () => {
  let ctx: RendererTestContext;
  const ids = Array.from({ length: 120 }, (_, i) => `r${i + 1}`);

  beforeEach(() => {
    ctx = setupRendererTest();
    ctx.mock.rpc.onError('get_current_managed_review_task', { message: 'not managed' });
    ctx.mock.rpc.on('list_managed_review_tasks', () => tasksResponse('prescreen'));
  });

  /** A queue that pages as the backend does: `limit` records, the full count. */
  function stubPagedQueue(record: (id: string) => PrescreenQueueRecord) {
    ctx.mock.rpc.on('get_prescreen_queue', (params) => ({
      success: true,
      project_id: 'lit-review',
      total_count: ids.length,
      records: ids.slice(0, (params.limit as number | undefined) ?? 50).map(record),
    }));
  }

  it('shows every record of the round on the queue map from the start', async () => {
    stubPagedQueue(queueRecord);

    const wrapper = await mountPage(ctx);

    expect(wrapper.find('[data-testid="prescreen-record-counter"]').text()).toBe(
      'Record 1 of 120',
    );
    expect(wrapper.find('[data-testid="prescreen-progress-text"]').text()).toBe(
      '0 decided / 120 total',
    );
  });

  function stubEnrichment() {
    ctx.mock.rpc.on('batch_enrich_records', (params) => ({
      success: true,
      project_id: 'lit-review',
      enriched_count: params.record_ids.length,
      failed_count: 0,
      records: params.record_ids.map((id) => ({
        id,
        success: true,
        record: { ...queueRecord(id), abstract: `Fetched ${id}` },
      })),
    }));
    ctx.mock.rpc.on('enrich_record_metadata', (params) => ({
      success: true,
      project_id: 'lit-review',
      enriched_fields: ['abstract'],
      record: { ...queueRecord(params.record_id), abstract: 'Fetched' },
    }));
  }

  function enrichedIds(): string[] {
    return ctx.mock.rpc
      .callsTo('batch_enrich_records')
      .flatMap((c) => c.params.record_ids as string[]);
  }

  it('fetches missing abstracts only for the records just ahead', async () => {
    stubPagedQueue((id) => ({ ...queueRecord(id), abstract: null, can_enrich: true }));
    stubEnrichment();

    await mountPage(ctx);

    expect(enrichedIds()).toEqual(ids.slice(0, 50));
  });

  it('moves the abstract window along as records are decided', async () => {
    stubPagedQueue((id) => ({ ...queueRecord(id), abstract: null, can_enrich: true }));
    stubEnrichment();
    ctx.mock.rpc.on('prescreen_record', (params) => ({
      success: true,
      project_id: 'lit-review',
      record: {
        id: params.record_id as string,
        decision: params.decision as 'include' | 'exclude',
        new_status: 'rev_prescreen_included',
      },
      remaining_count: ids.length - 1,
      already_decided: false,
    }));

    const wrapper = await mountPage(ctx);
    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();

    expect(currentRecordId(wrapper)).toBe('r2');
    expect(enrichedIds()).toEqual(ids.slice(0, 51));
  });
});

/**
 * Decisions made on an earlier visit (or before a restart) are on disk, not in
 * the page: they stay on the map, rather than the round shrinking to what is
 * left of it.
 */
describe('PrescreenPage coming back to a round', () => {
  let ctx: RendererTestContext;
  const ids = Array.from({ length: 129 }, (_, i) => `r${i + 1}`);
  /** Decisions on disk. */
  let onDisk: Map<string, 'include' | 'exclude'>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ctx = setupRendererTest();
    onDisk = new Map(ids.slice(0, 50).map((id, i) => [id, i < 4 ? 'include' : 'exclude']));
    ctx.mock.rpc.on('get_current_managed_review_task', () => ({
      success: true,
      project_id: 'lit-review',
      kind: 'prescreen' as const,
      current_branch: 'review/prescreen/t1/me',
      task: { id: 't1', kind: 'prescreen', state: 'active', reviewers: [], record_ids: ids } as
        unknown as ManagedReviewTask,
    }));
    ctx.mock.rpc.on('get_prescreen_queue', (params) => {
      const records = ids
        .filter((id) => params.include_decided || !onDisk.has(id))
        .map((id) => ({ ...queueRecord(id), decision: onDisk.get(id) ?? null }));
      return { success: true, project_id: 'lit-review', total_count: records.length, records };
    });
    ctx.mock.rpc.on('prescreen_record', (params) => {
      onDisk.set(params.record_id, params.decision);
      return {
        success: true,
        project_id: 'lit-review',
        record: { id: params.record_id, decision: params.decision, new_status: 'x' },
        remaining_count: ids.length - onDisk.size,
        already_decided: false,
      };
    });
  });

  const text = (wrapper: VueWrapper, id: string) =>
    wrapper.find(`[data-testid="prescreen-${id}"]`).text();

  it('shows the whole round and opens on the first undecided record', async () => {
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');

    expect(text(wrapper, 'record-counter')).toBe('Record 51 of 129');
    expect(text(wrapper, 'progress-text')).toBe('50 decided / 129 total');
    expect(text(wrapper, 'included-count')).toBe('4');
    expect(text(wrapper, 'excluded-count')).toBe('46');
    expect(text(wrapper, 'remaining-count')).toBe('79 remaining');
  });

  it('counts on from there', async () => {
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');
    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();

    expect(text(wrapper, 'record-counter')).toBe('Record 52 of 129');
    expect(text(wrapper, 'progress-text')).toBe('51 decided / 129 total');
  });

  it('returns to a skipped record, with no record listed twice', async () => {
    onDisk = new Map(ids.filter((id) => id !== 'r3' && id !== 'r129').map((id) => [id, 'exclude']));
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');
    expect(text(wrapper, 'record-counter')).toBe('Record 3 of 129');

    // Skip r3, decide the last record: the queue reloads and goes back to r3.
    for (let i = 0; i < 126; i++) press('ArrowDown');
    await flushPromises();
    expect(currentRecordId(wrapper)).toBe('r129');
    await wrapper.find('[data-testid="prescreen-btn-include"]').trigger('click');
    await flushPromises();

    expect(text(wrapper, 'record-counter')).toBe('Record 3 of 129');
    expect(text(wrapper, 'progress-text')).toBe('128 decided / 129 total');
  });

  it('shows no queue when every record is decided', async () => {
    onDisk = new Map(ids.map((id) => [id, 'exclude']));
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');

    expect(wrapper.find('[data-testid="prescreen-record-id"]').exists()).toBe(false);
  });
});

describe('PrescreenPage record excluded before the prescreen', () => {
  let ctx: RendererTestContext;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ctx = setupRendererTest();
    // A managed round, so decided records are on the map from the start.
    ctx.mock.rpc.on('get_current_managed_review_task', () => ({
      success: true,
      project_id: 'lit-review',
      kind: 'prescreen' as const,
      current_branch: 'review/prescreen/t1/me',
      task: { id: 't1', kind: 'prescreen', state: 'active', reviewers: [], record_ids: RECORD_IDS } as
        unknown as ManagedReviewTask,
    }));
    ctx.mock.rpc.on('get_prescreen_queue', () => ({
      success: true,
      project_id: 'lit-review',
      total_count: RECORD_IDS.length,
      records: [
        {
          ...queueRecord('r1'),
          decision: 'exclude' as const,
          prescreen_exclusion: 'excluded in manual preparation',
        },
        ...RECORD_IDS.slice(1).map((id) => ({ ...queueRecord(id), decision: null })),
      ],
    }));
    ctx.mock.rpc.on('prescreen_record', () => new Promise(() => {}));
    ctx.mock.rpc.on('update_prescreen_decisions', () => new Promise(() => {}));
  });

  it('shows why the exclusion is locked and offers no way to flip it', async () => {
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');
    expect(currentRecordId(wrapper)).toBe('r2');

    await wrapper.find('[data-testid="prescreen-btn-previous"]').trigger('click');
    await flushPromises();
    expect(currentRecordId(wrapper)).toBe('r1');

    expect(wrapper.find('[data-testid="prescreen-btn-include"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="prescreen-decision-indicator"]').text()).toContain('Excluded');
    expect(wrapper.find('[data-testid="prescreen-locked-exclusion"]').text()).toContain(
      'excluded in manual preparation',
    );

    afterReading();
    press('ArrowRight');
    await flushPromises();

    expect(ctx.mock.rpc.countOf('update_prescreen_decisions')).toBe(0);
    expect(ctx.mock.rpc.countOf('prescreen_record')).toBe(0);
    expect(currentRecordId(wrapper)).toBe('r1');
  });

  it('leaves records decided in the prescreen revisable', async () => {
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');
    expect(wrapper.find('[data-testid="prescreen-locked-exclusion"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="prescreen-btn-include"]').exists()).toBe(true);
  });
});

/**
 * A task ranked with ASReview serves the reviewer's queue in their model's
 * order. The page re-ranks after each flushed decision without waiting for
 * it, reorders only what the reviewer has not seen, and offers to stop once
 * the stopping rule fires (`plans/asreview-prescreen.md` §6.2, §6.5, §6.7).
 */
describe('PrescreenPage ranked with ASReview', () => {
  let ctx: RendererTestContext;
  const ids = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'];
  /** Decisions on disk, in the order they were made. */
  let decided: Map<string, 'include' | 'exclude'>;
  let stopped: boolean;
  /** The model's order of the undecided records; reversed once it can train. */
  let rankUndecided: (undecided: string[]) => string[];
  const N = 2;

  function rankingState() {
    const labels = [...decided.values()];
    let consecutive = 0;
    for (let i = labels.length - 1; i >= 0 && labels[i] === 'exclude'; i--) consecutive += 1;
    const relevant = labels.filter((l) => l === 'include').length;
    return {
      method: 'asreview' as const,
      model: 'elas_u5',
      phase: (relevant > 0 && relevant < labels.length ? 'active' : 'random') as
        | 'active'
        | 'random',
      relevant_count: relevant,
      irrelevant_count: labels.length - relevant,
      stopped,
      stopping: {
        rule: 'n_consecutive_irrelevant' as const,
        n: N,
        consecutive_irrelevant: consecutive,
        fired: consecutive >= N,
      },
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ctx = setupRendererTest();
    decided = new Map();
    stopped = false;
    rankUndecided = (undecided) => undecided;
    ctx.mock.rpc.on('get_current_managed_review_task', () => ({
      success: true,
      project_id: 'lit-review',
      kind: 'prescreen' as const,
      current_branch: 'review/prescreen/t1/me',
      task: {
        id: 't1',
        kind: 'prescreen',
        state: 'active',
        reviewers: [],
        record_ids: ids,
        prescreen: { ranking: 'asreview', model: 'elas_u5', stopping: { n: N } },
      } as unknown as ManagedReviewTask,
    }));
    ctx.mock.rpc.on('get_prescreen_queue', () => {
      const undecided = rankUndecided(ids.filter((id) => !decided.has(id)));
      const records = [
        ...[...decided].map(([id, decision]) => ({ ...queueRecord(id), decision })),
        ...undecided.map((id, i) => ({ ...queueRecord(id), decision: null, rank: i + 1 })),
      ];
      return {
        success: true,
        project_id: 'lit-review',
        total_count: records.length,
        records,
        ranking: rankingState(),
      };
    });
    ctx.mock.rpc.on('prescreen_record', (params) => {
      decided.set(params.record_id, params.decision);
      stopped = false;
      return {
        success: true,
        project_id: 'lit-review',
        record: { id: params.record_id, decision: params.decision, new_status: 'x' },
        remaining_count: ids.length - decided.size,
        already_decided: false,
      };
    });
    ctx.mock.rpc.on('stop_prescreen', (params) => {
      stopped = true;
      return {
        success: true,
        project_id: 'lit-review',
        already_stopped: false,
        stopped_at: '2026-12-15T00:00:00Z',
        rule_fired: params.early !== true,
        not_screened_count: ids.length - decided.size,
      };
    });
  });

  afterEach(() => {
    document.querySelectorAll('[role="dialog"]').forEach((el) => el.remove());
  });

  async function decide(wrapper: VueWrapper, decision: 'include' | 'exclude') {
    afterReading();
    await wrapper.find(`[data-testid="prescreen-btn-${decision}"]`).trigger('click');
    await flushPromises();
  }

  function bodyTestId(id: string): HTMLElement | null {
    return document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  }

  it('reorders only the records not yet shown, after each flushed decision', async () => {
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');
    expect(currentRecordId(wrapper)).toBe('r1');

    // Once trained, the model puts r6 first.
    rankUndecided = (undecided) => [...undecided].reverse();
    await decide(wrapper, 'include');

    // r2 was on screen before the new ranking arrived: it keeps its place.
    expect(currentRecordId(wrapper)).toBe('r2');
    expect(ctx.mock.rpc.countOf('get_prescreen_queue')).toBe(2);
    // The rank the reviewer was shown goes to the screening log.
    expect(ctx.mock.rpc.callsTo('prescreen_record')[0].params).toMatchObject({
      record_id: 'r1',
      rank: 1,
    });

    await decide(wrapper, 'exclude');
    expect(currentRecordId(wrapper)).toBe('r6');
  });

  it('does not wait for the ranking to move on', async () => {
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');
    ctx.mock.rpc.on('get_prescreen_queue', () => new Promise(() => {}));

    await decide(wrapper, 'include');
    expect(currentRecordId(wrapper)).toBe('r2');
    await decide(wrapper, 'exclude');
    expect(currentRecordId(wrapper)).toBe('r3');
  });

  it('says when the order is random and offers the record search', async () => {
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');

    expect(wrapper.find('[data-testid="prescreen-random-phase"]').exists()).toBe(true);
    await wrapper.get('[data-testid="prescreen-find-relevant-btn"]').trigger('click');
    await flushPromises();
    const input = bodyTestId('prescreen-jump-input') as HTMLInputElement | null;
    expect(input?.placeholder).toContain('a record you know is relevant');

    // The record found comes forward to where the unseen records start, so
    // the walkthrough carries on with the best-ranked one after it.
    wrapper.findComponent({ name: 'QueueJumpDialog' }).vm.$emit('jump', 4);
    await flushPromises();
    expect(currentRecordId(wrapper)).toBe('r5');
    expect(wrapper.find('[data-testid="prescreen-record-counter"]').text()).toBe('Record 2 of 6');

    await decide(wrapper, 'include');
    expect(currentRecordId(wrapper)).toBe('r2');

    // Included and excluded: the model ranks from here.
    await decide(wrapper, 'exclude');
    expect(wrapper.find('[data-testid="prescreen-random-phase"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="prescreen-ranked-phase"]').exists()).toBe(true);
  });

  it('counts the stopping rule and offers to stop once it fires', async () => {
    vi.spyOn(useProjectDataStore(), 'refreshNow').mockResolvedValue();
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');
    const progress = () => wrapper.get('[data-testid="prescreen-stopping-progress"]').text();

    await decide(wrapper, 'include');
    expect(progress()).toBe('0 of 2 irrelevant in a row');
    await decide(wrapper, 'exclude');
    expect(progress()).toBe('1 of 2 irrelevant in a row');
    await decide(wrapper, 'exclude');
    expect(progress()).toBe('2 of 2 irrelevant in a row');

    await wrapper.get('[data-testid="prescreen-stop-btn"]').trigger('click');
    await flushPromises();
    expect(bodyTestId('prescreen-stop-early-warning')).toBeNull();
    expect(bodyTestId('prescreen-stop-confirm')?.textContent?.trim()).toBe('Stop screening');
    expect(bodyTestId('prescreen-stop-description')?.textContent).toContain(
      '3 records stay unread',
    );
    expect(bodyTestId('prescreen-stop-description')?.textContent).toContain(
      'unless the other reviewer includes them',
    );

    bodyTestId('prescreen-stop-confirm')!.click();
    await flushPromises();

    expect(ctx.mock.rpc.callsTo('stop_prescreen')[0].params).toMatchObject({
      task_id: 't1',
      early: false,
    });
    expect(wrapper.find('[data-testid="prescreen-complete"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="prescreen-stopped-title"]').text()).toBe('Screening stopped');
    expect(wrapper.get('[data-testid="prescreen-stopped-text"]').text()).toContain(
      'You stopped when the stopping rule fired.',
    );
    expect(wrapper.get('[data-testid="prescreen-complete-unread"]').text()).toBe('3');
  });

  it('lets the reviewer stop before the rule fires, after a warning', async () => {
    vi.spyOn(useProjectDataStore(), 'refreshNow').mockResolvedValue();
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');
    await decide(wrapper, 'include');
    await decide(wrapper, 'exclude');

    await wrapper.get('[data-testid="prescreen-stop-btn"]').trigger('click');
    await flushPromises();
    expect(bodyTestId('prescreen-stop-early-warning')?.textContent).toContain(
      'The stopping rule has not fired: 1 of 2 irrelevant in a row.',
    );
    expect(bodyTestId('prescreen-stop-confirm')?.textContent?.trim()).toBe('Stop early');

    bodyTestId('prescreen-stop-confirm')!.click();
    await flushPromises();

    expect(ctx.mock.rpc.callsTo('stop_prescreen')[0].params).toMatchObject({
      task_id: 't1',
      early: true,
    });
    expect(wrapper.get('[data-testid="prescreen-stopped-text"]').text()).toContain(
      'You stopped before the stopping rule fired.',
    );
    expect(wrapper.get('[data-testid="prescreen-complete-unread"]').text()).toBe('4');
  });

  it('makes the stop early again after an include', async () => {
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');
    await decide(wrapper, 'exclude');
    await decide(wrapper, 'exclude');
    await wrapper.get('[data-testid="prescreen-stop-btn"]').trigger('click');
    await flushPromises();
    expect(bodyTestId('prescreen-stop-early-warning')).toBeNull();
    bodyTestId('prescreen-stop-cancel')!.click();
    await flushPromises();

    await decide(wrapper, 'include');
    expect(wrapper.get('[data-testid="prescreen-stopping-progress"]').text()).toBe(
      '0 of 2 irrelevant in a row',
    );
    await wrapper.get('[data-testid="prescreen-stop-btn"]').trigger('click');
    await flushPromises();
    expect(bodyTestId('prescreen-stop-early-warning')).not.toBeNull();
  });

  it('opens on the completion screen after a stop, and can screen on', async () => {
    decided = new Map([
      ['r1', 'include'],
      ['r2', 'exclude'],
      ['r3', 'exclude'],
    ]);
    stopped = true;
    const wrapper = await mountPage(ctx, 'review/prescreen/t1/me');

    expect(wrapper.find('[data-testid="prescreen-complete"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="prescreen-stopped-text"]').text()).toContain(
      '3 records were left unread',
    );

    await wrapper.get('[data-testid="prescreen-screen-on-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="prescreen-complete"]').exists()).toBe(false);
    expect(currentRecordId(wrapper)).toBe('r4');
  });

  it('finishes a solo round after a stop as at the end of the queue', async () => {
    decided = new Map([
      ['r1', 'include'],
      ['r2', 'exclude'],
      ['r3', 'exclude'],
    ]);
    stopped = true;
    ctx.mock.rpc.on('list_managed_review_tasks', () =>
      tasksResponse('prescreen', [
        { id: 't1', kind: 'prescreen', state: 'active', reviewers: [] } as unknown as ManagedReviewTask,
      ]),
    );
    ctx.openProject();
    ctx.setGitState({ branch: 'review/prescreen/t1/me' });
    await useManagedReviewStore().refresh();
    const wrapper = mount(PrescreenPage, { props: { embedded: true, solo: true } });
    mounted.push(wrapper);
    await flushPromises();

    expect(wrapper.get('[data-testid="prescreen-stopped-text"]').text()).toContain(
      'Finishing the prescreen excludes them as not screened',
    );
    await wrapper.get('[data-testid="prescreen-finish-solo-btn"]').trigger('click');
    expect(wrapper.emitted('navigateReconcile')).toHaveLength(1);
  });
});
