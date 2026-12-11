// @ts-check
import { readdirSync, readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Read the `critical:` globs from `tests/critical-modules.yaml` using only Node built-ins
 * (Stryker runs on Node.js, not Bun), keeping `tests/critical-modules.yaml` the single source of truth.
 *
 * @returns {string[]}
 */
export function loadCriticalModuleGlobs() {
  const raw = readFileSync(resolve(ROOT_DIR, 'tests/critical-modules.yaml'), 'utf8');
  /** @type {string[]} */
  const globs = [];
  let inCritical = false;

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.replace(/#.*$/, '');
    if (line.trim() === '') {
      continue;
    }

    if (!inCritical) {
      if (/^critical\s*:\s*$/.test(line.trim())) {
        inCritical = true;
      }
      continue;
    }

    if (/^\S/.test(line)) {
      break;
    }

    const match = /^\s*-\s+(.+?)\s*$/.exec(line);
    if (match?.[1]) {
      const value = match[1].replace(/^['"]|['"]$/g, '').trim();
      if (value.length > 0) {
        globs.push(value);
      }
    }
  }

  if (globs.length === 0) {
    throw new Error('stryker.conf.mjs: no critical globs found in tests/critical-modules.yaml');
  }

  // Expand directory globs (e.g. `src/auth/**`) and exclude `.d.ts` files for exact parity with
  // `loadCriticalModules()` in `scripts/check-mutation-gate.ts`.
  /** @type {Set<string>} */
  const expanded = new Set();
  for (const glob of globs) {
    if (glob.endsWith('/**')) {
      const baseDir = glob.slice(0, -3);
      const absBase = resolve(ROOT_DIR, baseDir);
      for (const entry of readdirSync(absBase, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const parentRel = entry.parentPath
          ? posix.normalize(entry.parentPath.slice(absBase.length).replace(/\\/g, '/').replace(/^\/+/, ''))
          : '';
        const rel =
          parentRel && parentRel !== '.' ? `${baseDir}/${parentRel}/${entry.name}` : `${baseDir}/${entry.name}`;
        if (rel.endsWith('.ts') && !rel.endsWith('.d.ts')) {
          expanded.add(rel);
        }
      }
    } else if (glob.endsWith('.ts') && !glob.endsWith('.d.ts')) {
      expanded.add(glob);
    } else {
      expanded.add(glob);
    }
  }

  return [...expanded].sort((a, b) => a.localeCompare(b));
}

/**
 * Choose a safe worker concurrency that respects `STRYKER_CONCURRENCY` and avoids CPU oversubscription.
 *
 * @returns {number}
 */
function resolveConcurrency() {
  const fromEnv = process.env.STRYKER_CONCURRENCY;
  if (fromEnv) {
    const parsed = Number.parseInt(fromEnv, 10);
    if (Number.isInteger(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  const available = Math.max(1, cpus().length - 1);
  return Math.min(process.env.CI ? 4 : 6, available);
}

const incrementalEnabled = process.env.STRYKER_INCREMENTAL !== 'false';
const reporters = process.env.STRYKER_REPORTERS
  ? process.env.STRYKER_REPORTERS.split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
  : ['progress', 'clear-text', 'html', 'json'];

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  appendPlugins: ['@hughescr/stryker-bun-runner'],
  testRunner: 'bun',
  coverageAnalysis: 'perTest',
  checkers: ['typescript'],
  tsconfigFile: 'tsconfig.json',
  mutate: loadCriticalModuleGlobs(),
  concurrency: resolveConcurrency(),
  timeoutMS: 10_000,
  timeoutFactor: 2.5,
  cleanTempDir: 'always',
  incremental: incrementalEnabled,
  incrementalFile: process.env.STRYKER_INCREMENTAL_FILE ?? 'reports/mutation/stryker-incremental.json',
  reporters,
  clearTextReporter: {
    reportTests: false,
  },
  htmlReporter: {
    fileName: process.env.STRYKER_HTML_REPORT ?? 'reports/mutation/mutation.html',
  },
  jsonReporter: {
    fileName: process.env.STRYKER_JSON_REPORT ?? 'reports/mutation/mutation.json',
  },
  ignorePatterns: [
    'dist',
    'coverage',
    'reports',
    '.stryker-tmp',
    'benchmark-results',
    'test-results',
    '.claude',
    '.build-dts',
    '.build-aot',
    'stryker.log',
  ],
  bun: {
    bunPath: 'bun',
    timeout: 120_000,
    inspectorTimeout: 15_000,
    testFiles: ['tests/unit', 'tests/property'],
    env: {
      VECTOR_MUTATION_RUN: '1',
    },
  },
};
