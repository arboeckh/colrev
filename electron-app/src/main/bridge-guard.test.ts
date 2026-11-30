import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BridgeGuard, pdfInsideProject } from './bridge-guard';

let dir: string;
let root: string;
let transfer: string;
let login: string | null;
let guard: BridgeGuard;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-guard-')));
  root = path.join(dir, 'projects', 'alice');
  transfer = path.join(dir, 'transfer');
  fs.mkdirSync(path.join(root, 'p1', 'data'), { recursive: true });
  fs.mkdirSync(path.join(transfer, 'one'), { recursive: true });
  login = 'alice';
  guard = new BridgeGuard({
    ownersFile: path.join(dir, 'owners.json'),
    transferDir: transfer,
    projectsRoot: () => root,
    activeLogin: () => login,
  });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const allowed = (channel: string, ...args: unknown[]) => () => guard.check('v1', channel, args);
const rpc = (params: Record<string, unknown>) =>
  allowed('colrev:call', 'm', { project_id: 'p1', base_path: root, ...params });

/** `viewer` signs in as `name`. */
function signIn(viewer: string, name: string): void {
  guard.check(viewer, 'auth:login', []);
  guard.begin(viewer, 'auth:login');
  login = name;
  guard.signedIn(name);
}

describe('paths', () => {
  it('lets the app’s own calls through', () => {
    expect(rpc({ filename: 'data/search/a.bib' })).not.toThrow();
    expect(rpc({ paths: ['data/records.bib'], output_path: path.join(transfer, 'one', 'x.zip') })).not.toThrow();
    expect(allowed('git:fetch', path.join(root, 'p1'))).not.toThrow();
    expect(allowed('git-state:refresh', 'p1', path.join(root, 'p1'))).not.toThrow();
  });

  it('refuses an export or import outside the transfer directory', () => {
    expect(rpc({ output_path: path.join(dir, 'x.zip') })).toThrow(/transfer/);
    expect(rpc({ zip_path: path.join(transfer, 'one', '..', '..', 'x.zip') })).toThrow(/transfer/);
    expect(rpc({ output_path: '~/x.zip' })).toThrow(/transfer/);
    fs.symlinkSync(dir, path.join(transfer, 'out'));
    expect(rpc({ output_path: path.join(transfer, 'out', 'x.zip') })).toThrow(/transfer/);
  });

  it('refuses another projects root, or none', () => {
    expect(rpc({ base_path: dir })).toThrow(/base_path/);
    expect(allowed('colrev:call', 'm', { project_id: 'p1' })).toThrow(/base_path/);
  });

  it.each([
    ['filename', '../../x'],
    ['filename', '/etc/x'],
    ['search_results_path', '~/x'],
    ['paths', ['ok', '../x']],
  ])('refuses a %s outside the project', (name, value) => {
    expect(rpc({ [name]: value })).toThrow(/leaves the project/);
  });

  it('refuses git work outside the projects, and options posing as refs', () => {
    expect(allowed('git:log', dir)).toThrow(/Not a project/);
    expect(allowed('git:log', path.join(root, 'p1', 'data'))).toThrow(/Not a project/);
    expect(allowed('git:checkout', path.join(root, 'p1'), '--orphan=x')).toThrow(/Not a branch/);
    expect(allowed('git-state:refresh', 'p1', dir)).toThrow(/Not a project/);
    signIn('v1', 'alice');
    expect(allowed('github:create-repo-and-push', { projectPath: dir })).toThrow(/Not a project/);
  });
});

describe('the GitHub account', () => {
  const push = () => [path.join(root, 'p1')];

  it('is its owner’s', () => {
    signIn('v1', 'alice');
    expect(() => guard.check('v1', 'git:push', push())).not.toThrow();
    expect(() => guard.check('v1', 'github:list-colrev-repos', [])).not.toThrow();
    for (const channel of ['git:push', 'git:push-branch', 'git:delete-remote-branch', 'git:apply-merge']) {
      expect(() => guard.check('v2', channel, push())).toThrow(/another browser/);
    }
    expect(() => guard.check('v2', 'github:list-colrev-repos', [])).toThrow(/another browser/);
    for (const channel of ['auth:logout', 'auth:switch-account', 'auth:remove-account']) {
      expect(() => guard.check('v2', channel, ['alice'])).toThrow(/another browser/);
    }
  });

  it('leaves the review itself to everyone', () => {
    signIn('v1', 'alice');
    expect(() => guard.check('v2', 'colrev:call', ['m', { project_id: 'p1', base_path: root }])).not.toThrow();
    expect(() => guard.check('v2', 'git:fetch', push())).not.toThrow();
  });

  it('is nobody’s when it was signed in before owners were kept: sign out or in again', () => {
    expect(() => guard.check('v1', 'git:push', push())).toThrow(/another browser/);
    expect(() => guard.check('v1', 'auth:logout', [])).not.toThrow();
  });

  it('goes to the browser that signs in, and stays its across a restart', () => {
    signIn('v1', 'alice');
    signIn('v2', 'bob');
    expect(() => guard.check('v1', 'auth:switch-account', ['bob'])).toThrow();
    expect(() => guard.check('v1', 'auth:switch-account', ['alice'])).not.toThrow();
    const again = new BridgeGuard({
      ownersFile: path.join(dir, 'owners.json'), transferDir: transfer, projectsRoot: () => root, activeLogin: () => 'bob',
    });
    expect(() => again.check('v2', 'git:push', push())).not.toThrow();
  });

  it('tells the sign-in code to the browser that asked for it alone', () => {
    expect(guard.audience('auth:device-flow-status')).toBe('');
    guard.begin('v1', 'auth:login');
    expect(guard.audience('auth:device-flow-status')).toBe('v1');
    expect(guard.audience('colrev:log')).toBeNull();
    expect(() => guard.check('v2', 'auth:cancel-login', [])).toThrow();
  });

  it('keeps no viewer id on disk', () => {
    signIn('secret-viewer-id', 'alice');
    expect(fs.readFileSync(path.join(dir, 'owners.json'), 'utf-8')).not.toContain('secret-viewer-id');
  });
});

describe('pdfInsideProject', () => {
  it('serves a PDF of the project, and nothing a link or a name leads to elsewhere', () => {
    const project = path.join(root, 'p1');
    const pdf = path.join(project, 'data', 'a.pdf');
    fs.writeFileSync(pdf, '%PDF');
    fs.writeFileSync(path.join(project, 'settings.json'), '{}');
    fs.writeFileSync(path.join(dir, 'other.pdf'), 'x');
    fs.symlinkSync(path.join(dir, 'other.pdf'), path.join(project, 'out.pdf'));
    fs.symlinkSync(path.join(project, 'settings.json'), path.join(project, 'in.pdf'));
    expect(pdfInsideProject(project, pdf)).toBe(pdf);
    expect(pdfInsideProject(project, path.join(project, 'settings.json'))).toBeNull();
    expect(pdfInsideProject(project, path.join(project, 'out.pdf'))).toBeNull();
    expect(pdfInsideProject(project, path.join(project, 'in.pdf'))).toBeNull();
    expect(pdfInsideProject(project, path.join(project, 'none.pdf'))).toBeNull();
    expect(pdfInsideProject(project, null)).toBeNull();
  });
});
