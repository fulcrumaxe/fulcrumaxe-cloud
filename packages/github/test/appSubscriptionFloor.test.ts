import { generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideRunner, ROLE_PERMISSIONS } from '@fx/gh-policy';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS module, no declarations
import { APP_SUBSCRIPTIONS } from '../src/appSubscription.js';
import {
  getInstallationToken,
  InstallationTokenCache,
  InstallationTokenError,
  MINT_PURPOSES,
  RETRACTION_PERMISSIONS,
  REVERT_PR_PERMISSIONS,
  type MintPurpose,
} from '../src/installationToken.js';
import { InstallationNotWritableError } from '../src/writeInstallation.js';

/**
 * The least each App kind's table must expect, taken from what tokens of that kind ask GitHub for. GitHub refuses a
 * mint that asks for more than the App holds, so a table below this would call a broken App complete.
 */
const KINDS = ['team', 'team_readonly', 'sitekit'] as const;
type Kind = (typeof KINDS)[number];
type Permissions = Readonly<Record<string, string>>;
const RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

/** What the real mint would send to GitHub for this request, or null when the mint refuses the purpose for this kind. */
async function requested(kind: Kind, purpose: MintPurpose, permissions: Permissions, wide = false): Promise<Permissions | null> {
  let sent: Permissions | null = null;
  try {
    await getInstallationToken({
      installationId: 1,
      appKind: kind,
      purpose,
      role: purpose === 'revert_pr' ? 'revert_pr' : 'probe',
      scope: (wide ? { installationWide: true, permissions } : { repositories: ['repo'], permissions }) as never,
      appCredentials: () => ({ appId: '1', privateKeyPem: privateKey, webhookSecret: '' }),
      requester: async (params) => {
        sent = { ...params.permissions };
        throw new Error('captured');
      },
      cache: new InstallationTokenCache(),
    });
  } catch (err) {
    if (sent) return sent;
    if (err instanceof InstallationNotWritableError) return null;
    if (err instanceof InstallationTokenError && err.reason === 'purpose_not_allowed') return null;
    throw err;
  }
  throw new Error('the mint did not reach GitHub');
}

/** The sets a caller chooses; every other purpose has a fixed set that the mint puts in itself. */
function callerSets(purpose: MintPurpose): Permissions[] {
  if (purpose === 'run') return Object.values(ROLE_PERMISSIONS) as Permissions[];
  if (purpose === 'retraction') return Object.values(RETRACTION_PERMISSIONS);
  if (purpose === 'revert_pr') return [REVERT_PR_PERMISSIONS];
  if (purpose === 'runner_git') {
    const installation = { owner: 'o', repo: 'repo' };
    const scopes = (['git-upload-pack', 'git-receive-pack'] as const).map((service) => {
      const decision = decideRunner({
        method: 'GET',
        path: '/o/repo.git/info/refs',
        query: { service },
        role: 'executor',
        product: 'team',
        installation,
        ticketRef: 'fx/issue-1',
      });
      expect(decision.allow, service).toBe(true);
      return decision.tokenScope!.permissions as Permissions;
    });
    return scopes;
  }
  return [{}];
}

async function floors(): Promise<Record<Kind, Record<string, string>>> {
  const out: Record<Kind, Record<string, string>> = { team: {}, team_readonly: {}, sitekit: {} };
  for (const kind of KINDS) {
    for (const purpose of MINT_PURPOSES) {
      const sent: Permissions[] = [];
      for (const set of callerSets(purpose)) {
        const one = await requested(kind, purpose, set);
        if (one) sent.push(one);
      }
      const wide = await requested(kind, purpose, { metadata: 'read' }, true);
      if (wide) sent.push(wide);
      for (const set of sent) {
        // A purpose that takes the caller's set and is not listed in callerSets would arrive here empty.
        expect(Object.keys(set).length, `${kind} ${purpose}: add the sets its callers pass to callerSets`).toBeGreaterThan(0);
        for (const [name, level] of Object.entries(set)) {
          if ((RANK[level] ?? 0) > (RANK[out[kind][name] ?? ''] ?? 0)) out[kind][name] = level;
        }
      }
    }
  }
  return out;
}

/** The entries of `need` that `table` does not reach. */
function below(table: Permissions, need: Permissions): string[] {
  return Object.entries(need)
    .filter(([name, level]) => (RANK[table[name] ?? ''] ?? 0) < RANK[level]!)
    .map(([name, level]) => `${name}: ${level} requested, ${table[name] ?? 'nothing'} expected`);
}

describe('APP_SUBSCRIPTIONS permissions against what tokens request', () => {
  it.each(KINDS)('%s: the table expects at least every permission its tokens ask for', async (kind) => {
    const floor = (await floors())[kind];
    expect(Object.keys(floor).length).toBeGreaterThan(1);
    expect(below(APP_SUBSCRIPTIONS[kind].permissions, floor)).toEqual([]);  });

  /**
   * Callers also write sets inline (`{ metadata: "read", issues: "read" }`) and pass them as a `run` scope. Every such
   * literal in the product source is read here. Only the team App can write, and it must cover all of them.
   */
  it('the team table covers every permission set written in the product source', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const known = ['metadata', 'contents', 'pull_requests', 'issues', 'discussions', 'checks', 'statuses', 'administration', 'workflows', 'actions', 'members', 'secrets', 'environments', 'deployments'];
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        if (['node_modules', 'test', 'tests', 'e2e', '.next', 'dist'].includes(e.name)) return [];
        const full = path.join(dir, e.name);
        if (e.isDirectory()) return sources(full);
        return /\.(ts|tsx|js|mjs)$/.test(e.name) && !/\.test\./.test(e.name) ? [full] : [];
      });
    const files = [...sources(path.join(root, 'packages')), ...sources(path.join(root, 'apps'))];
    const found: string[] = [];
    let sets = 0;
    for (const file of files) {
      const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '');
      for (const [literal] of code.matchAll(/\{[^{}]*\}/g)) {
        const entries = literal.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean);
        const pairs = entries.map((s) => /^["']?([a-z_]+)["']?\s*:\s*["'](read|write|admin)["'](?:\s+as const)?$/.exec(s));
        if (pairs.length === 0 || pairs.some((p) => !p) || !pairs.some((p) => known.includes(p![1]!))) continue;
        sets++;
        for (const miss of below(APP_SUBSCRIPTIONS.team.permissions, Object.fromEntries(pairs.map((p) => [p![1]!, p![2]!])))) {
          found.push(`${path.relative(root, file)}: ${miss}`);
        }
      }
    }
    expect(sets).toBeGreaterThan(30);
    expect(found).toEqual([]);
  });
});
