// Regression tests for VEC-104 (audit GQLS-7). Before the fix the Query Explorer kept its opt-in history
// and saved credentials under fixed `localStorage` keys (`vector-gql-history-v1`, ...), shared by every
// Explorer on the origin, so `/graphql` and `/admin/graphql` read and overwrote each other's history
// and tokens; and the history toggle said "auth headers never saved" without saying that variables are.
// Documented contract (docs/graphql.md, "Zero-CDN GraphQL Query Explorer"): every persisted Explorer
// key is scoped to its endpoint, and the history toggle says that queries and variables are saved.
import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { renderGraphQLExplorer } from '../../../src/graphql';
import { resetExplorerAssetCache } from '../../../src/graphql/explorer';
import { explorerStorageKey } from '../../../src/graphql/ui/lib';

const BOOT_SCRIPT = join(import.meta.dir, '../../fixtures/explorer-boot/boot.ts');

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

/** The settings the Explorer persists, and the unscoped keys earlier versions used for them. */
const NAMES = ['persist-creds', 'auth', 'headers', 'history-enabled', 'history'] as const;
const LEGACY_KEYS = NAMES.map((name) => `vector-gql-${name}-v1`);

const endpoint = fc.oneof(
  fc.constantFrom('/graphql', '/admin/graphql', '/graphql/', '/api/v1/graphql', 'https://api.example.com/graphql'),
  fc.webPath().map((path) => path || '/'),
  fc.string()
);

afterEach(() => {
  resetExplorerAssetCache();
});

/** Boots the Explorer client at `path` in its own process (tests/fixtures/explorer-boot/boot.ts). */
function bootExplorer(path: string, stored: [string, string][]): { read: string[]; stored: string[] } {
  const result = Bun.spawnSync([process.execPath, BOOT_SCRIPT, path, JSON.stringify(stored)], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(`Explorer boot failed (${result.exitCode}): ${result.stderr.toString()}`);
  }
  return JSON.parse(result.stdout.toString());
}

describe('VEC-104: Explorer storage is scoped to its endpoint', () => {
  // @behaviour GQL-EXPL-017
  test('original repro: /graphql and /admin/graphql never share a history, credentials or flags key', () => {
    for (const name of NAMES) {
      expect(explorerStorageKey(name, '/graphql')).not.toBe(explorerStorageKey(name, '/admin/graphql'));
    }
  });

  // @behaviour GQL-EXPL-017
  test('property: distinct endpoints get distinct keys, the same endpoint the same key, never a legacy key', () => {
    fc.assert(
      fc.property(fc.constantFrom(...NAMES), endpoint, endpoint, (name, a, b) => {
        expect(explorerStorageKey(name, a) === explorerStorageKey(name, b)).toBe(a === b);
        expect(LEGACY_KEYS).not.toContain(explorerStorageKey(name, a));
      }),
      { numRuns }
    );
  });

  // @behaviour GQL-EXPL-017
  test('property: two settings of one endpoint never collide', () => {
    fc.assert(
      fc.property(endpoint, (at) => {
        const keys = NAMES.map((name) => explorerStorageKey(name, at));
        expect(new Set(keys).size).toBe(NAMES.length);
      }),
      { numRuns }
    );
  });

  // @behaviour GQL-EXPL-017
  test('the Explorer at /admin/graphql reads only its own keys and drops the old origin-wide ones', async () => {
    const stored: [string, string][] = [];
    for (const name of NAMES) {
      const value = name.endsWith('history') ? '[]' : 'true';
      stored.push([`vector-gql-${name}-v1`, value]);
      stored.push([explorerStorageKey(name, '/graphql'), value]);
      stored.push([explorerStorageKey(name, '/admin/graphql'), value]);
    }

    const after = bootExplorer('/admin/graphql', stored);

    const settingsRead = after.read.filter((key) => key.startsWith('vector-gql-'));
    expect(new Set(settingsRead)).toEqual(new Set(NAMES.map((name) => explorerStorageKey(name, '/admin/graphql'))));
    for (const name of NAMES) {
      expect(after.stored).not.toContain(`vector-gql-${name}-v1`);
      expect(after.stored).toContain(explorerStorageKey(name, '/graphql'));
    }
  });

  // @behaviour GQL-EXPL-017 GQL-EXPL-015
  test('the history toggle says queries and variables are saved', () => {
    const html = renderGraphQLExplorer({ endpoint: '/graphql' });
    const label = /<input id="history-enabled-toggle"[^>]*\/>\s*<span>([^<]*)<\/span>/.exec(html)?.[1];

    expect(label).toBeDefined();
    expect(label).toContain('variables');
    expect(label).not.toContain('never saved');
  });
});
