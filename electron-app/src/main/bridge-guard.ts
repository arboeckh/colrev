import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * What a browser on the web bridge may ask of the main process.
 *
 * Every handler was written for the app's own window, which picks paths in a
 * native dialog and belongs to the person signed in. On the bridge the caller is
 * whoever has the preview's link. Two rules follow:
 *
 * - **Paths stay where the app would put them**: projects in the account's
 *   projects root, exports and imports in the bridge's transfer directory.
 * - **The GitHub account is its owner's**: what acts as the account, or changes
 *   who is signed in, is for the browser that signed in. Anyone else may use the
 *   review itself.
 */
export interface BridgeGuardOptions {
  /** Where the owner of each account is kept (hashes of viewer ids, no secrets). */
  ownersFile: string;
  transferDir: string;
  projectsRoot: () => string;
  activeLogin: () => string | null;
}

/** Act as the signed-in account. `github:*` is all of it. */
const ACCOUNT_CHANNELS = new Set([
  'git:push',
  'git:push-branch',
  'git:delete-remote-branch',
  'git:apply-merge',
]);

/** RPC parameters that name a file anywhere on the machine: the transfer directory only. */
const TRANSFER_PARAMS = new Set(['output_path', 'zip_path']);

/** RPC parameters that name a file of the project: never one outside it. */
const PROJECT_FILE_PARAM = /^(filename|paths?|file|[a-z_]+_(path|file))$/;

export class BridgeRefusal extends Error {
  override name = 'BridgeRefusal';
}

export class BridgeGuard {
  /** The browser whose sign-in is running: only it is told the code. */
  private signingIn: string | null = null;

  constructor(private readonly options: BridgeGuardOptions) {}

  /** Throws `BridgeRefusal` unless `viewer` may make this call. */
  check(viewer: string, channel: string, args: unknown[]): void {
    if (channel === 'colrev:call') this.checkRpc(args);
    else if (channel.startsWith('git:')) this.checkGit(args);
    else if (channel === 'git-state:refresh') this.checkProjectPath(args[1]);
    else if (channel.startsWith('github:')) this.checkGitHub(args);
    this.checkAccount(viewer, channel, args);
  }

  /** Called once a checked call is about to run. */
  begin(viewer: string, channel: string): void {
    if (channel === 'auth:login') this.signingIn = viewer;
  }

  /** The viewer a broadcast is for, or null when it is for everyone. */
  audience(channel: string): string | null {
    return channel === 'auth:device-flow-status' ? this.signingIn ?? '' : null;
  }

  /** The running sign-in succeeded as `login`: the account is that browser's. */
  signedIn(login: string | null): void {
    if (!login || !this.signingIn) return;
    const owners = this.owners();
    owners[login] = hash(this.signingIn);
    fs.mkdirSync(path.dirname(this.options.ownersFile), { recursive: true });
    fs.writeFileSync(this.options.ownersFile, JSON.stringify(owners), { mode: 0o600 });
  }

  private owners(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(this.options.ownersFile, 'utf-8'));
    } catch {
      return {};
    }
  }

  private owns(viewer: string, login: string | null): boolean {
    return login !== null && this.owners()[login] === hash(viewer);
  }

  private checkAccount(viewer: string, channel: string, args: unknown[]): void {
    const active = this.options.activeLogin();
    if (channel.startsWith('github:') || ACCOUNT_CHANNELS.has(channel)) {
      // Signed out, the handler itself says so.
      if (active !== null && !this.owns(viewer, active)) {
        throw new BridgeRefusal(
          `GitHub is signed in as ${active} from another browser. Sign in here to use your own account.`,
        );
      }
    } else if (channel === 'auth:switch-account') {
      this.checkOwner(viewer, args[0]);
    } else if (channel === 'auth:remove-account') {
      this.checkOwner(viewer, args[0], true);
    } else if (channel === 'auth:logout') {
      if (active !== null) this.checkOwner(viewer, active, true);
    } else if (channel === 'auth:cancel-login') {
      if (this.signingIn !== null && this.signingIn !== viewer) {
        throw new BridgeRefusal('Another browser is signing in.');
      }
    } else if (channel.startsWith('__test/')) {
      throw new BridgeRefusal('Test channels are not served to browsers.');
    }
  }

  private checkOwner(viewer: string, login: unknown, orUnowned = false): void {
    const name = typeof login === 'string' ? login : null;
    if (this.owns(viewer, name)) return;
    if (orUnowned && name !== null && !(name in this.owners())) return;
    throw new BridgeRefusal('That account was signed in from another browser.');
  }

  private checkRpc(args: unknown[]): void {
    const params = args[1];
    if (params === undefined || params === null) return;
    if (typeof params !== 'object' || Array.isArray(params)) {
      throw new BridgeRefusal('The call has no named parameters.');
    }
    for (const [name, value] of Object.entries(params)) {
      if (name === 'base_path') {
        if (value !== this.options.projectsRoot()) {
          throw new BridgeRefusal('base_path is not where the projects are.');
        }
      } else if (TRANSFER_PARAMS.has(name)) {
        if (!isInside(this.options.transferDir, value)) {
          throw new BridgeRefusal(`${name} is not in the transfer directory.`);
        }
      } else if (PROJECT_FILE_PARAM.test(name)) {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (typeof item === 'string' && !staysInside(item)) {
            throw new BridgeRefusal(`${name} leaves the project.`);
          }
        }
      }
    }
    // Without one the backend would use its own working directory.
    if ('project_id' in params && !('base_path' in params)) {
      throw new BridgeRefusal('base_path is missing.');
    }
  }

  private checkGit(args: unknown[]): void {
    this.checkProjectPath(args[0]);
    // A ref that starts with a dash would be read by git as an option.
    for (const arg of args.slice(1)) {
      if (typeof arg === 'string' && arg.startsWith('-')) {
        throw new BridgeRefusal('Not a branch or revision.');
      }
    }
  }

  private checkGitHub(args: unknown[]): void {
    const params = args[0];
    if (params && typeof params === 'object' && 'projectPath' in params) {
      this.checkProjectPath(params.projectPath);
    }
  }

  /** A project is a directory directly in the projects root. */
  private checkProjectPath(value: unknown): void {
    const root = path.resolve(this.options.projectsRoot());
    if (typeof value !== 'string' || path.dirname(path.resolve(value)) !== root) {
      throw new BridgeRefusal('Not a project of this account.');
    }
  }
}

/**
 * The PDF of a project that `candidate` names, or null. Links are followed first,
 * so one that leads out of the project, or to something else than a PDF, is refused.
 */
export function pdfInsideProject(projectDir: string, candidate: string | null): string | null {
  if (candidate === null) return null;
  try {
    const root = fs.realpathSync(projectDir);
    const real = fs.realpathSync(candidate);
    const isPdf = (file: string) => path.extname(file).toLowerCase() === '.pdf';
    return isPdf(candidate) && isPdf(real) && real.startsWith(root + path.sep) ? real : null;
  } catch {
    return null;
  }
}

function hash(viewer: string): string {
  return crypto.createHash('sha256').update(viewer).digest('hex');
}

function staysInside(relative: string): boolean {
  return !path.isAbsolute(relative) && !relative.startsWith('~') && !relative.split(/[\\/]/).includes('..');
}

/** True when `file` is in `dir`, whose own directories are ones the bridge made. */
function isInside(dir: string, file: unknown): boolean {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  try {
    const root = fs.realpathSync(dir);
    return fs.realpathSync(path.dirname(path.resolve(file))).startsWith(root + path.sep);
  } catch {
    return false;
  }
}
