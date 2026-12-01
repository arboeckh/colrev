import { describe, expect, it } from 'vitest';
import { autoSaveMessage } from './autoSave';

describe('autoSaveMessage', () => {
  it('names the files it saved', () => {
    expect(autoSaveMessage(['data/records.bib', 'settings.json'])).toBe(
      'Auto-save: records.bib, settings.json',
    );
  });

  it('counts the rest once the list gets long', () => {
    expect(autoSaveMessage(['a/1.md', 'a/2.md', 'a/3.md', 'a/4.md', 'a/5.md'])).toBe(
      'Auto-save: 1.md, 2.md, 3.md and 2 more files',
    );
    expect(autoSaveMessage(['1.md', '2.md', '3.md', '4.md'])).toBe(
      'Auto-save: 1.md, 2.md, 3.md and 1 more file',
    );
  });

  it('names a file once when it is both staged and modified', () => {
    expect(autoSaveMessage(['data/records.bib', 'data/records.bib'])).toBe('Auto-save: records.bib');
  });

  it('names an untracked directory by its own name', () => {
    expect(autoSaveMessage(['data/pdfs/'])).toBe('Auto-save: pdfs');
  });

  it('still says it was automatic when it cannot say what changed', () => {
    expect(autoSaveMessage([])).toBe('Auto-save');
  });
});
