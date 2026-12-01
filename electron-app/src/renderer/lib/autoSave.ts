/**
 * The message of an automatic save (ADR 0007).
 *
 * It names what was saved and that nobody typed it. A commit in a systematic
 * review is provenance, so the history has to let a reader tell a save the
 * reviewer made from one the app made, and see what each one touched.
 */

const NAMED_FILES = 3;

function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed;
}

export function autoSaveMessage(paths: readonly string[]): string {
  const names = [...new Set(paths.map(baseName).filter((name) => name.length > 0))];
  if (names.length === 0) return 'Auto-save';
  const named = names.slice(0, NAMED_FILES).join(', ');
  const rest = names.length - NAMED_FILES;
  if (rest <= 0) return `Auto-save: ${named}`;
  return `Auto-save: ${named} and ${rest} more file${rest === 1 ? '' : 's'}`;
}
