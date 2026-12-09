import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  checkIntegrationImports,
  formatViolation,
  PUBLIC_ENTRIES,
  SCANNED_DIRS,
} from '../../../scripts/check-integration-imports';
import { tempDir } from '../../helpers/tmp';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

/** A fake repo with every public entry point and two internal modules, plus `files`. */
async function fakeRepo(files: Record<string, string>) {
  const repo = await tempDir('vec-integration-imports-');
  const all: Record<string, string> = {
    'src/core/router.ts': 'export class Router {}\n',
    'src/utils/logger.ts': 'export const logger = { warn() {} };\n',
    ...Object.fromEntries(Object.values(PUBLIC_ENTRIES).map((file) => [file, 'export const x = 1;\n'])),
    ...files,
  };
  for (const [file, source] of Object.entries(all)) {
    await mkdir(dirname(join(repo.path, file)), { recursive: true });
    await writeFile(join(repo.path, file), source);
  }
  return repo;
}

const messages = (root: string, pending: { file: string; ticket: string }[] = []) => {
  const result = checkIntegrationImports(root, pending);
  return { ...result, lines: result.violations.map(formatViolation) };
};

describe('check-integration-imports', () => {
  test('accepts every public entry point however it is spelled, and non-Vector modules', async () => {
    await using repo = await fakeRepo({
      'tests/integration/ok.test.ts': [
        "import { route } from '../../src/index';",
        "import { startVector } from '../../src/static.ts';",
        "import type { AuthKind } from '../../src/types';",
        "import { APIError } from '../../src/errors/index.js';",
        "import { createRedisCache } from '../../src/cache/redis';",
        "export { graphql } from '../../src/graphql';",
        "const checkpoint = await import('../../src/checkpoint');",
        "import { route as published } from 'vector-framework';",
        "import { z } from 'zod';",
        "import { test, mock, spyOn } from 'bun:test';",
        "mock.module('node:fs', () => ({}));",
        "spyOn(console, 'warn');",
      ].join('\n'),
      'tests/harness/app.test.ts': "import { startVector } from '../../src/static';\n",
    });

    expect(messages(repo.path)).toEqual({ checked: 2, violations: [], stale: [], lines: [] });
  });

  test('rejects internal src/ modules however they are imported, with file and line', async () => {
    await using repo = await fakeRepo({
      'tests/integration/bad.test.ts': [
        "import { Router } from '../../src/core/router';",
        "import type { Router as R } from '../../src/core/router.ts';",
        "export { logger } from '../../src/utils/logger';",
        "const lazy = await import('../../src/core/router');",
        "const required = require('../../src/utils/logger.js');",
        "import legacy = require('../../src/core/router');",
      ].join('\n'),
    });

    const { lines } = messages(repo.path);
    expect(lines).toEqual([
      'tests/integration/bad.test.ts:1: imports src/core/router.ts, which is not a public entry point (package.json "exports")',
      'tests/integration/bad.test.ts:2: imports src/core/router.ts, which is not a public entry point (package.json "exports")',
      'tests/integration/bad.test.ts:3: imports src/utils/logger.ts, which is not a public entry point (package.json "exports")',
      'tests/integration/bad.test.ts:4: imports src/core/router.ts, which is not a public entry point (package.json "exports")',
      'tests/integration/bad.test.ts:5: imports src/utils/logger.ts, which is not a public entry point (package.json "exports")',
      'tests/integration/bad.test.ts:6: imports src/core/router.ts, which is not a public entry point (package.json "exports")',
    ]);
  });

  test('follows imports through tests/ helpers, so a helper cannot launder an internal import', async () => {
    await using repo = await fakeRepo({
      'tests/helpers/inner.ts': "export { Router } from '../../src/core/router';\n",
      'tests/helpers/outer.ts': "export * from './inner';\n",
      'tests/integration/area/uses-helper.test.ts': "import { Router } from '../../helpers/outer';\n",
    });

    const { lines } = messages(repo.path);
    expect(lines).toEqual([
      'tests/helpers/inner.ts:1: imports src/core/router.ts, which is not a public entry point (package.json "exports"); ' +
        'reached from tests/integration/area/uses-helper.test.ts (via tests/helpers/outer.ts -> tests/helpers/inner.ts)',
    ]);
  });

  test('rejects mock.module() on any Vector module, public entry points included', async () => {
    await using repo = await fakeRepo({
      'tests/integration/mocks.test.ts': [
        "import { mock } from 'bun:test';",
        "mock.module('../../src/index', () => ({}));",
        "mock.module('../../src/utils/logger', () => ({}));",
        "mock.module('vector-framework/cache/redis', () => ({}));",
      ].join('\n'),
    });

    const { lines } = messages(repo.path);
    expect(lines).toEqual([
      'tests/integration/mocks.test.ts:2: mocks the Vector module src/index.ts with mock.module()',
      'tests/integration/mocks.test.ts:3: mocks the Vector module src/utils/logger.ts with mock.module()',
      'tests/integration/mocks.test.ts:4: mocks the Vector module vector-framework/cache/redis with mock.module()',
    ]);
  });

  test('rejects spyOn() on values imported from Vector modules, through casts and member access', async () => {
    await using repo = await fakeRepo({
      'tests/integration/spies.test.ts': [
        "import { spyOn } from 'bun:test';",
        "import * as vector from '../../src/index';",
        "import { x as entry } from '../../src/static';",
        "spyOn(vector, 'x');",
        "spyOn((entry as any).prototype, 'start');",
        'const local = { run() {} };',
        "spyOn(local, 'run');",
      ].join('\n'),
    });

    const { lines } = messages(repo.path);
    expect(lines).toEqual([
      'tests/integration/spies.test.ts:4: spies on `vector`, imported from the Vector module src/index.ts',
      'tests/integration/spies.test.ts:5: spies on `entry`, imported from the Vector module src/static.ts',
    ]);
  });

  test('skips PENDING test files, and fails on entries that now pass or no longer exist', async () => {
    await using repo = await fakeRepo({
      'tests/integration/legacy.test.ts': "import { Router } from '../../src/core/router';\n",
      'tests/integration/rewritten.test.ts': "import { x } from '../../src/index';\n",
    });
    const pending = [
      { file: 'tests/integration/legacy.test.ts', ticket: 'VEC-1' },
      { file: 'tests/integration/rewritten.test.ts', ticket: 'VEC-2' },
      { file: 'tests/integration/deleted.test.ts', ticket: 'VEC-3' },
    ];

    const result = messages(repo.path, pending);
    expect(result.violations).toEqual([]);
    expect(result.stale).toEqual([
      'tests/integration/rewritten.test.ts (VEC-2) now follows the rule; remove it from PENDING',
      'tests/integration/deleted.test.ts (VEC-3) is not a test file under tests/integration or tests/harness; remove it',
    ]);
  });

  test('PUBLIC_ENTRIES names a source file for every package.json export, and nothing else', async () => {
    const pkg = await Bun.file(join(REPO_ROOT, 'package.json')).json();
    const exported = Object.keys(pkg.exports).filter((subpath) => subpath !== './package.json');

    expect(Object.keys(PUBLIC_ENTRIES).sort()).toEqual(exported.sort());
    for (const file of Object.values(PUBLIC_ENTRIES)) {
      expect(await Bun.file(join(REPO_ROOT, file)).exists()).toBe(true);
    }
  });

  test('SCANNED_DIRS are the directories the integration coverage run measures', async () => {
    const pkg = await Bun.file(join(REPO_ROOT, 'package.json')).json();
    const dirs = (pkg.scripts['test:coverage:integration'] as string)
      .split(' ')
      .filter((arg) => arg.startsWith('./tests/'))
      .map((arg) => arg.slice(2));

    expect(dirs.sort()).toEqual([...SCANNED_DIRS].sort());
  });
});
