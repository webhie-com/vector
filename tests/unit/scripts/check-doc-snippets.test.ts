import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { checkDocSnippets, extractSnippets } from '../../../scripts/check-doc-snippets';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

const FIXTURE = [
  '# Fixture',
  '',
  '```ts',
  'const ok: number = 1;',
  '```',
  '',
  '```ts',
  "const x: number = 'str';",
  '```',
  '',
  '```ts',
  '// @doc-skip',
  "const y: number = 'str';",
  '```',
  '',
].join('\n');

describe('extractSnippets', () => {
  test('finds ts blocks with opening-fence line numbers and skips @doc-skip', () => {
    const snippets = extractSnippets(FIXTURE, 'fixture.md');
    expect(snippets.length).toBe(3);
    expect(snippets[0]?.line).toBe(3);
    expect(snippets[0]?.skipped).toBe(false);
    expect(snippets[1]?.line).toBe(7);
    expect(snippets[1]?.skipped).toBe(false);
    expect(snippets[2]?.line).toBe(11);
    expect(snippets[2]?.skipped).toBe(true);
  });
});

describe('checkDocSnippets', () => {
  // `checkDocSnippets` runs `tsc` in a child process, which can take well over Bun's default 5 s
  // test timeout while other test files load the machine.
  test('reports exactly one file.md:line error for the invalid block', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vector-docs-check-test-'));
    try {
      writeFileSync(join(dir, 'fixture.md'), FIXTURE, 'utf8');
      const result = checkDocSnippets({
        repoRoot: REPO_ROOT,
        files: ['fixture.md'],
        baseDir: dir,
        tmpDir: join(dir, 'tsc'),
      });

      expect(result.checked).toBe(2);
      expect(result.skipped).toBe(1);
      expect(result.errors.length).toBe(1);
      expect(result.errors[0]).toMatch(/^fixture\.md:7: error TS\d+:/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
