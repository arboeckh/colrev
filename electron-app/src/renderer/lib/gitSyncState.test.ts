import { describe, it, expect } from 'vitest';
import { computeGitSyncState, isPushEnabled } from './gitSyncState';

const base = {
  ahead: 0,
  behind: 0,
  pendingCount: 0,
  isOffline: false,
  isResolving: false,
  isPushing: false,
  isPulling: false,
  hasRemote: true,
};

describe('computeGitSyncState', () => {
  describe('no remote', () => {
    it('returns hidden for both buttons when hasRemote=false', () => {
      const state = computeGitSyncState({ ...base, hasRemote: false });
      expect(state.push.status).toBe('hidden');
      expect(state.pull.status).toBe('hidden');
    });
  });

  describe('offline', () => {
    it('returns offline for both buttons, preserving counts', () => {
      const state = computeGitSyncState({ ...base, isOffline: true, ahead: 2, behind: 1, pendingCount: 1 });
      expect(state.push.status).toBe('offline');
      expect(state.pull.status).toBe('offline');
      expect(state.push.count).toBe(3); // ahead + pending
      expect(state.pull.count).toBe(1);
    });

    it('returns offline for both buttons when nothing to sync', () => {
      const state = computeGitSyncState({ ...base, isOffline: true });
      expect(state.push.status).toBe('offline');
      expect(state.pull.status).toBe('offline');
      expect(state.push.count).toBe(0);
      expect(state.pull.count).toBe(0);
    });
  });

  describe('loading states', () => {
    it('push is loading when isPushing=true', () => {
      const state = computeGitSyncState({ ...base, isPushing: true, ahead: 1 });
      expect(state.push.status).toBe('loading');
    });

    it('pull is loading when isPulling=true', () => {
      const state = computeGitSyncState({ ...base, isPulling: true, behind: 1 });
      expect(state.pull.status).toBe('loading');
    });

    it('both are loading when isResolving=true', () => {
      const state = computeGitSyncState({ ...base, isResolving: true, ahead: 1, behind: 1 });
      expect(state.push.status).toBe('loading');
      expect(state.pull.status).toBe('loading');
    });
  });

  describe('diverged (ahead > 0 && behind > 0)', () => {
    it('push is divergedBlocked and pull is divergedWarning', () => {
      const state = computeGitSyncState({ ...base, ahead: 2, behind: 3 });
      expect(state.push.status).toBe('divergedBlocked');
      expect(state.pull.status).toBe('divergedWarning');
    });

    it('push label keeps the halves apart, pull label shows Pull & merge', () => {
      const state = computeGitSyncState({ ...base, ahead: 1, behind: 2, pendingCount: 1 });
      expect(state.push.count).toBe(2); // ahead + pending
      expect(state.push.label).toBe('Save 1 · Push 1');
      expect(state.pull.count).toBe(2);
      expect(state.pull.label).toContain('Pull & merge');
    });
  });

  describe('fully in sync', () => {
    it('both buttons are idle when nothing to push or pull', () => {
      const state = computeGitSyncState({ ...base });
      expect(state.push.status).toBe('idle');
      expect(state.pull.status).toBe('idle');
      expect(state.push.count).toBe(0);
      expect(state.pull.count).toBe(0);
    });
  });

  describe('pending only', () => {
    it('push is active with pending count, pull is idle', () => {
      const state = computeGitSyncState({ ...base, pendingCount: 3 });
      expect(state.push.status).toBe('active');
      expect(state.push.count).toBe(3);
      expect(state.pull.status).toBe('idle');
    });
  });

  describe('ahead only', () => {
    it('push is active with ahead count, pull is idle', () => {
      const state = computeGitSyncState({ ...base, ahead: 2 });
      expect(state.push.status).toBe('active');
      expect(state.push.count).toBe(2);
      expect(state.pull.status).toBe('idle');
    });
  });

  describe('pending + ahead combined', () => {
    it('push is active with combined count', () => {
      const state = computeGitSyncState({ ...base, ahead: 2, pendingCount: 1 });
      expect(state.push.status).toBe('active');
      expect(state.push.count).toBe(3);
      expect(state.pull.status).toBe('idle');
    });
  });

  describe('behind only', () => {
    it('pull is active with behind count, push is idle', () => {
      const state = computeGitSyncState({ ...base, behind: 4 });
      expect(state.pull.status).toBe('active');
      expect(state.pull.count).toBe(4);
      expect(state.push.status).toBe('idle');
    });
  });

  describe('who saves the unsaved work', () => {
    const unsaved = { ...base, pendingCount: 2 };

    it('says auto-save has it when auto-save is on', () => {
      const tooltip = computeGitSyncState({ ...unsaved, autoSave: 'on' }).push.tooltip;
      expect(tooltip).toContain('saved automatically within a few seconds');
    });

    it('says when, if auto-save is waiting for the user to finish a step', () => {
      const tooltip = computeGitSyncState({ ...unsaved, autoSave: 'held' }).push.tooltip;
      expect(tooltip).toContain('saved automatically when you leave this step');
    });

    it('says the click is the only way when auto-save is off', () => {
      expect(computeGitSyncState({ ...unsaved, autoSave: 'off' }).push.tooltip).toContain(
        'automatic saving is turned off',
      );
      expect(computeGitSyncState(unsaved).push.tooltip).toContain('automatic saving is turned off');
    });

    it('keeps the button usable either way — a click saves now', () => {
      expect(computeGitSyncState({ ...unsaved, autoSave: 'on' }).push.status).toBe('active');
    });
  });

  describe('unsaved vs unpushed', () => {
    /**
     * The bug this split exists to prevent: auto-push clears commits and
     * nothing else, so a badge that adds uncommitted files to the commit count
     * sits at the same number through a successful push and reads as broken.
     */
    it('reports the two halves separately, since only one drains on its own', () => {
      const state = computeGitSyncState({ ...base, ahead: 1, pendingCount: 2 });
      expect(state.push.unsavedCount).toBe(2);
      expect(state.push.unpushedCount).toBe(1);
      expect(state.push.label).toBe('Save 2 · Push 1');
    });

    it('labels uncommitted work as needing a save, not a push', () => {
      const state = computeGitSyncState({ ...base, pendingCount: 2 });
      expect(state.push.label).toBe('Save (2)');
      expect(state.push.tooltip).toMatch(/click to save and push/i);
    });

    it('says the unpushed half is automatic, so the count reads as pending', () => {
      const state = computeGitSyncState({ ...base, ahead: 1 });
      expect(state.push.label).toBe('Push (1)');
      expect(state.push.tooltip).toMatch(/automatically/i);
    });

    it('carries the split through offline and diverged states', () => {
      const offline = computeGitSyncState({ ...base, isOffline: true, ahead: 1, pendingCount: 2 });
      expect(offline.push.label).toBe('Save 2 · Push 1');

      const diverged = computeGitSyncState({ ...base, ahead: 1, behind: 1, pendingCount: 2 });
      expect(diverged.push.unsavedCount).toBe(2);
      expect(diverged.push.unpushedCount).toBe(1);
    });
  });

  describe('labels', () => {
    it('push label shows Push (N) when active', () => {
      const state = computeGitSyncState({ ...base, ahead: 3 });
      expect(state.push.label).toBe('Push (3)');
    });

    it('pull label shows Pull (N) when active', () => {
      const state = computeGitSyncState({ ...base, behind: 2 });
      expect(state.pull.label).toBe('Pull (2)');
    });

    it('push label shows Push when idle', () => {
      const state = computeGitSyncState({ ...base });
      expect(state.push.label).toBe('Push');
    });

    it('pull label shows Pull when idle', () => {
      const state = computeGitSyncState({ ...base });
      expect(state.pull.label).toBe('Pull');
    });

    it('push label shows Pushing... when loading', () => {
      const state = computeGitSyncState({ ...base, isPushing: true });
      expect(state.push.label).toBe('Pushing...');
    });

    it('pull label shows Pulling... when loading', () => {
      const state = computeGitSyncState({ ...base, isPulling: true });
      expect(state.pull.label).toBe('Pulling...');
    });

    it('pull label shows Syncing... when isResolving', () => {
      const state = computeGitSyncState({ ...base, isResolving: true });
      expect(state.pull.label).toBe('Syncing...');
    });
  });

  describe('tooltips', () => {
    it('divergedBlocked push has tooltip about pulling first', () => {
      const state = computeGitSyncState({ ...base, ahead: 1, behind: 1 });
      expect(state.push.tooltip).toMatch(/pull first/i);
    });
  });
});

describe('saving while offline', () => {
  it('keeps the push button usable when there is unsaved work — saving is a local commit', () => {
    const state = computeGitSyncState({ ...base, isOffline: true, pendingCount: 2 });
    expect(state.push.status).toBe('offline');
    expect(isPushEnabled(state.push)).toBe(true);
    expect(state.push.tooltip).toContain('save');
  });

  it('disables it when there is nothing to save — a push cannot go anywhere', () => {
    const state = computeGitSyncState({ ...base, isOffline: true, ahead: 2 });
    expect(isPushEnabled(state.push)).toBe(false);
  });

  it('is enabled online exactly when there is something to push', () => {
    expect(isPushEnabled(computeGitSyncState({ ...base, ahead: 1 }).push)).toBe(true);
    expect(isPushEnabled(computeGitSyncState({ ...base }).push)).toBe(false);
  });
});
