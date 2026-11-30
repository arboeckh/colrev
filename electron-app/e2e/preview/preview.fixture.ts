import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { once } from 'events';
import type { AddressInfo } from 'net';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { test as base, type BrowserContext, type Page } from '@playwright/test';
import { startGateway } from './gateway';

const REPO = path.resolve(__dirname, '../../..');
const DATA = path.join(__dirname, '../fixtures/data');
const VITE = 'http://127.0.0.1:5173';

export const ALICE = { login: 'alice', name: 'Alice Doe', token: 'tok-alice' };
export const BOB = { login: 'bob', name: 'Bob Roe', token: 'tok-bob' };

/* eslint-disable @typescript-eslint/no-explicit-any */
type AppWindow = any;

/** A preview running as on a fresh agentixxx machine, behind the gateway's stand-in. */
export class Preview {
  readonly root = fs.mkdtempSync(path.join(os.tmpdir(), 'colrev-hunt-'));
  readonly userData = path.join(this.root, 'preview', 'userData');
  readonly registry = path.join(this.root, 'registry.json');
  readonly pdfs = path.join(DATA, 'pdfs');
  /** Cloudflare's limits: a test may shorten the first for its own call, and puts it back. */
  readonly limits = { ms: 100_000, body: 100 * 1024 ** 2 };
  private readonly viewer = crypto.randomBytes(32).toString('hex');
  private process: ChildProcess | null = null;
  private gateway: ReturnType<typeof startGateway> | null = null;

  async start(): Promise<void> {
    // The fake GitHub moves the backend's HOME into userData: make it the machine's home, with
    // the git identity earlier refreshes left there, and nothing more. No .colrev: that a machine
    // without one works is part of what is tested.
    fs.mkdirSync(this.userData, { recursive: true });
    const gitconfig = '[user]\n\tname = agentixxx\n\temail = agentixxx@users.noreply.github.com\n' +
      // The remotes the fake GitHub makes have `main`, as GitHub's do.
      '[init]\n\tdefaultBranch = main\n';
    fs.writeFileSync(path.join(this.userData, '.gitconfig'), gitconfig);
    const account = ({ login, name, token }: typeof ALICE) => ({ login, name, token, avatarUrl: '' });
    const data = { accounts: [account(ALICE), account(BOB)], repos: [], collaborators: [], invitations: [], releases: [] };
    fs.writeFileSync(this.registry, JSON.stringify(data));
    this.signInOnDisk(ALICE);
    const log = fs.openSync(path.join(this.root, 'preview.log'), 'w');
    this.process = spawn('bash', [path.join(REPO, 'scripts/agentixxx/preview.sh')], {
      cwd: REPO,
      detached: true,
      stdio: ['ignore', log, log],
      env: {
        ...process.env,
        COLREV_PREVIEW_STATE: path.join(this.root, 'preview'),
        COLREV_FAKE_GITHUB_REGISTRY: this.registry,
        COLREV_FAKE_PUBMED_REGISTRY: path.join(DATA, 'pubmed.fixture.json'),
        HOME: this.userData,
        // What agentixxx's runner gives a preview's command (packages/runner/src/github.ts).
        GIT_AUTHOR_NAME: 'agentixxx',
        GIT_AUTHOR_EMAIL: 'agentixxx@users.noreply.github.com',
        GIT_COMMITTER_NAME: 'agentixxx',
        GIT_COMMITTER_EMAIL: 'agentixxx@users.noreply.github.com',
      },
    });
    this.gateway = startGateway(5173, this.limits);
    await once(this.gateway, 'listening');
    await this.waitForBridge();
  }

  /** The preview's address for a viewer: through the gateway. */
  get url(): string {
    return `http://localhost:${(this.gateway?.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.gateway?.closeAllConnections();
    this.gateway?.close();
    if (this.process?.pid) {
      try {
        process.kill(-this.process.pid, 'SIGTERM');
      } catch {
        // It ended by itself.
      }
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }

  async waitForBridge(): Promise<void> {
    for (const deadline = Date.now() + 120_000; Date.now() < deadline; ) {
      try {
        const body = JSON.stringify({ channel: 'app:info', args: [] });
        const response = await fetch(`${VITE}/__bridge/invoke`, { method: 'POST', body });
        if (response.ok && (await response.json()).ok) return;
      } catch {
        // Not up yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`The preview did not start: see ${path.join(this.root, 'preview.log')}`);
  }

  /** Restarts the main process as `electron-vite --watch` does when a file of it changes. */
  async restartMain(): Promise<void> {
    const now = new Date();
    fs.utimesSync(path.join(REPO, 'electron-app/src/main/index.ts'), now, now);
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    await this.waitForBridge();
  }

  signInOnDisk({ login, name, token }: typeof ALICE): void {
    const user = { login, name, avatarUrl: '', email: `${login}@test.local` };
    const encryptedToken = Buffer.from(token).toString('base64');
    const accounts = [{ encryptedToken, user, authenticatedAt: new Date().toISOString() }];
    const store = { version: 2, activeLogin: login, accounts };
    fs.writeFileSync(path.join(this.userData, 'auth.json'), JSON.stringify(store));
    // As if this test's browser had signed in: the account is that browser's.
    const owner = crypto.createHash('sha256').update(this.viewer).digest('hex');
    fs.writeFileSync(path.join(this.userData, 'web-bridge-owners.json'), JSON.stringify({ [login]: owner }));
  }

  /** Makes a browser the one that signed in. Any other is a visitor. */
  async signIn(context: BrowserContext): Promise<void> {
    await context.addCookies([{ name: 'colrev_viewer', value: this.viewer, url: this.url }]);
  }

  project(login: string, id: string): string {
    return path.join(this.userData, 'projects', login, id);
  }

  git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
  }

  /** The backend's log: every traceback in it is a bug or an error nobody expected. */
  tracebacks(): string[] {
    const file = path.join(this.root, 'backend.log');
    const log = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
    return log.split('Traceback (most recent call last):').slice(1).map((t) => t.slice(0, 2_000));
  }

  backendPid(required = true): number {
    const own = execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf-8' }).split('\n');
    const line = own.find((l) => l.includes('-m colrev.ui_jsonrpc.server'));
    if (!line && !required) return 0;
    if (!line) throw new Error('No backend is running');
    return Number(line.trim().split(/\s+/)[0]);
  }
}

export const test = base.extend<{ app: Page }, { preview: Preview }>({
  preview: [
    async ({}, use) => {
      const preview = new Preview();
      try {
        await preview.start();
        await use(preview);
      } finally {
        await preview.stop();
      }
    },
    { scope: 'worker', timeout: 180_000 },
  ],
  /** The app in a browser, its backend running. */
  app: async ({ page, preview }, use) => {
    await preview.signIn(page.context());
    await preview.waitForBridge();
    await openApp(page, preview);
    await use(page);
  },
});
export { expect } from '@playwright/test';

export async function openApp(page: Page, preview: Preview): Promise<void> {
  await page.goto(`${preview.url}/`);
  await expectBackend(page, 'running');
}

export function backendStatus(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (window as AppWindow).__pinia__?._s.get('backend')?.status);
}

export async function expectBackend(page: Page, status: string, timeout = 60_000): Promise<void> {
  await page.waitForFunction(
    (s) => (window as AppWindow).__pinia__?._s.get('backend')?.status === s,
    status,
    { timeout },
  );
}

/** A backend call as the renderer makes it; rejects as the renderer sees it fail. */
export function rpc(page: Page, method: string, params: Record<string, unknown>): Promise<any> {
  return page.evaluate(
    ([m, p]) => (window as AppWindow).__pinia__._s.get('backend').callUntyped(m, p),
    [method, params] as const,
  );
}

/** A request of any channel, as anyone who holds the preview's link can send one. */
export function invoke(page: Page, channel: string, ...args: unknown[]): Promise<any> {
  return page.evaluate(
    async ([c, a]) => {
      const body = JSON.stringify({ channel: c, args: a });
      return (await fetch('/__bridge/invoke', { method: 'POST', body })).json();
    },
    [channel, args] as const,
  );
}

/** A new review through the app's own dialog, pushed to the fake GitHub. Returns its id. */
export async function createReview(page: Page, title: string): Promise<string> {
  const id = title.toLowerCase().replace(/ /g, '-');
  await page.getByTestId('new-review-trigger').click();
  await page.getByTestId('project-id-input').fill(title);
  await page.getByTestId('submit-create-project').click();
  await page.waitForURL(new RegExp(`/project/${id}`), { timeout: 60_000 });
  return id;
}

/**
 * A bug that is known: `wrong` says what is observed while it is there. Only that observation
 * is tolerated, unlike `test.fail`, which any failure satisfies (a browser that did not open,
 * a button that moved). Once the bug is fixed this throws: turn the call into an expectation.
 */
export async function knownBug(title: string, wrong: () => unknown): Promise<void> {
  if (!(await wrong())) {
    throw new Error(`"${title}" no longer happens: make this test expect that it does not`);
  }
  base.info().annotations.push({ type: 'known bug', description: title });
  console.log(`      known bug: ${title}`);
}
