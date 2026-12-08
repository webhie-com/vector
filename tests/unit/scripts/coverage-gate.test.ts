import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  applyExclusions,
  type Coverage,
  evaluateLayer,
  findFunction,
  formatBaseline,
  type LayerBaseline,
  parseExclusions,
  parseGateConfig,
  parseLcov,
  resolveExclusions,
  runGate,
  TIERS,
  tierOf,
  unmatchedGlobs,
} from '../../../scripts/coverage-gate';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

/** One lcov record: `hits` lists the DA hit count of lines 1..n. */
function record(file: string, hits: number[], functions: [found: number, hit: number] = [1, 1]): string {
  const da = hits.map((count, i) => `DA:${i + 1},${count}`).join('\n');
  return `SF:${file}\nFNF:${functions[0]}\nFNH:${functions[1]}\n${da}\nend_of_record\n`;
}

const lcov = (...records: string[]): Coverage => parseLcov(`TN:\n${records.join('')}`, '/repo');

const config = parseGateConfig({
  critical: ['src/auth/**'],
  experimental: ['src/checkpoint/**'],
  build: ['src/cli/**'],
  layers: {
    unit: {
      critical: { mode: 'target', lines: 100, functions: 100 },
      runtime: { mode: 'ratchet', lines: 95, functions: 95 },
      build: { mode: 'off' },
    },
    integration: { runtime: { mode: 'ratchet', lines: 85 } },
    e2e: {},
  },
});

const noSource = (): string | undefined => undefined;

describe('parseLcov', () => {
  test('keeps src/** records, relativises absolute paths and ignores non-src files', () => {
    const coverage = parseLcov(
      `${record('/repo/src/a.ts', [1, 0], [2, 1])}${record('scripts/x.ts', [1])}${record('src/b.ts', [3])}`,
      '/repo'
    );
    expect([...coverage.keys()]).toEqual(['src/a.ts', 'src/b.ts']);
    expect(coverage.get('src/a.ts')).toEqual({
      lines: new Map([
        [1, 1],
        [2, 0],
      ]),
      functionsFound: 2,
      functionsHit: 1,
    });
  });
});

describe('gate config', () => {
  test('assigns tiers by precedence: critical, experimental, build, then runtime', () => {
    expect(tierOf('src/auth/protected.ts', config)).toBe('critical');
    expect(tierOf('src/checkpoint/artifacts/store.ts', config)).toBe('experimental');
    expect(tierOf('src/cli/main.ts', config)).toBe('build');
    expect(tierOf('src/core/router.ts', config)).toBe('runtime');
  });

  test('defaults a tier left out of a layer to off', () => {
    expect(config.layers.integration?.critical).toEqual({ mode: 'off' });
    expect(TIERS.map((tier) => config.layers.e2e?.[tier].mode)).toEqual(['off', 'off', 'off', 'off']);
  });

  test('rejects unknown tiers and modes, out-of-range targets and gated tiers without a target', () => {
    const layers = (gate: unknown) => ({ critical: [], layers: { unit: gate } });
    expect(() => parseGateConfig(layers({ fast: { mode: 'off' } }))).toThrow('unknown tier "fast"');
    expect(() => parseGateConfig(layers({ runtime: { mode: 'strict' } }))).toThrow('mode must be one of');
    expect(() => parseGateConfig(layers({ runtime: { mode: 'target', lines: 120 } }))).toThrow('between 0 and 100');
    expect(() => parseGateConfig(layers({ runtime: { mode: 'ratchet' } }))).toThrow('has no lines/functions target');
  });

  test('reports a tier glob that matches no source file', () => {
    expect(unmatchedGlobs(config, ['src/auth/protected.ts', 'src/checkpoint/gateway.ts'])).toEqual([
      'build: "src/cli/**" matches no file under src/',
    ]);
  });
});

describe('evaluateLayer: target mode', () => {
  test('fails a tier below its target', () => {
    const result = evaluateLayer({
      layer: 'unit',
      config,
      coverage: lcov(record('src/auth/protected.ts', [1, 1, 0], [2, 1])),
      baseline: { tiers: {}, files: {} },
    });
    expect(result.failures).toEqual([
      '[target] critical tier lines 66.67% < target 100%',
      '[target] critical tier functions 50% < target 100%',
    ]);
  });

  test('passes a tier at its target', () => {
    const result = evaluateLayer({
      layer: 'unit',
      config,
      coverage: lcov(record('src/auth/protected.ts', [1, 1, 1], [2, 2])),
      baseline: { tiers: {}, files: {} },
    });
    expect(result.failures).toEqual([]);
  });
});

describe('evaluateLayer: ratchet mode', () => {
  const baseline: LayerBaseline = {
    tiers: { runtime: { lines: 75, functions: 100 } },
    files: { 'src/core/a.ts': { lines: 100, functions: 100 }, 'src/core/b.ts': { lines: 50, functions: 100 } },
  };

  test('fails on a per-file and tier decrease from the baseline', () => {
    const result = evaluateLayer({
      layer: 'unit',
      config,
      coverage: lcov(record('src/core/a.ts', [1, 0]), record('src/core/b.ts', [1, 0])),
      baseline,
    });
    expect(result.failures).toEqual([
      '[ratchet] runtime tier lines 50% < baseline 75%',
      '[ratchet] src/core/a.ts lines 50% < baseline 100%',
    ]);
  });

  test('passes when nothing decreased and notes the increases', () => {
    const result = evaluateLayer({
      layer: 'unit',
      config,
      coverage: lcov(record('src/core/a.ts', [1, 1]), record('src/core/b.ts', [1, 1])),
      baseline,
    });
    expect(result.failures).toEqual([]);
    expect(result.notes).toEqual(['runtime tier lines 75% -> 100%', 'src/core/b.ts lines 50% -> 100%']);
    expect(result.snapshot.tiers).toEqual({ runtime: { lines: 100, functions: 100 } });
  });

  test('fails when a baselined file disappears from the report', () => {
    const result = evaluateLayer({ layer: 'unit', config, coverage: lcov(record('src/core/a.ts', [1, 1])), baseline });
    expect(result.failures).toEqual([
      '[ratchet] src/core/b.ts is in the baseline but missing from the unit lcov report ' +
        '(if it was deleted or renamed, update the baseline)',
    ]);
  });

  test('fails without a baseline for the layer', () => {
    const result = evaluateLayer({ layer: 'unit', config, coverage: lcov(record('src/core/a.ts', [1])) });
    expect(result.failures).toEqual([
      'no baseline for layer "unit": run `bun run coverage:gate unit --update-baseline`',
    ]);
  });

  test('fails when a ratchet tier has no baseline entry', () => {
    const coverage = lcov(record('src/core/a.ts', [1]));
    const result = evaluateLayer({ layer: 'unit', config, coverage, baseline: { tiers: {}, files: {} } });
    expect(result.failures).toEqual([
      '[ratchet] no baseline for the runtime tier: run `bun run coverage:gate unit --update-baseline`',
    ]);
  });

  test('gates only the metrics a tier has a target for and never fails an off tier', () => {
    const result = evaluateLayer({
      layer: 'integration',
      config,
      coverage: lcov(record('src/core/a.ts', [1, 1], [4, 0]), record('src/cli/main.ts', [0, 0], [1, 0])),
      baseline: { tiers: { runtime: { lines: 100 } }, files: { 'src/core/a.ts': { lines: 100 } } },
    });
    expect(result.failures).toEqual([]);
    expect(result.snapshot).toEqual({ tiers: { runtime: { lines: 100 } }, files: { 'src/core/a.ts': { lines: 100 } } });
  });
});

describe('exclusions', () => {
  const coverage = lcov(record('src/auth/protected.ts', [1, 1, 0]));
  const parse = (entries: unknown[]) => parseExclusions({ exclusions: entries }, config);

  test('an excluded uncovered line passes a target the file would otherwise miss', () => {
    const { exclusions, errors } = parse([
      { file: 'src/auth/protected.ts', lines: [3], reason: 'defensive branch Bun never reaches' },
    ]);
    expect(errors).toEqual([]);
    const { resolved, stale } = resolveExclusions(exclusions, 'unit', coverage, noSource);
    expect(stale).toEqual([]);

    const baseline = { tiers: {}, files: {} };
    expect(evaluateLayer({ layer: 'unit', config, coverage, baseline }).failures).toHaveLength(1);
    const excluded = applyExclusions(coverage, resolved);
    expect(evaluateLayer({ layer: 'unit', config, coverage: excluded, baseline }).failures).toEqual([]);
  });

  test('an exclusion without a reason fails', () => {
    expect(parse([{ file: 'src/auth/protected.ts', lines: 3 }]).errors).toEqual([
      'exclusion #1 (src/auth/protected.ts): needs a non-empty `reason`',
    ]);
    expect(parse([{ file: 'src/auth/protected.ts', lines: 3, reason: '   ' }]).errors).toHaveLength(1);
  });

  test('an exclusion needs a file and exactly one of lines or function', () => {
    expect(parse([{ lines: 3, reason: 'r' }]).errors).toEqual(['exclusion #1 (<no file>): needs a `file`']);
    expect(parse([{ file: 'src/a.ts', reason: 'r' }]).errors[0]).toContain('exactly one of `lines` or `function`');
    expect(parse([{ file: 'src/a.ts', lines: 1, function: 'f', reason: 'r' }]).errors[0]).toContain('exactly one');
    expect(parse([{ file: 'src/a.ts', lines: '9-3', reason: 'r' }]).errors[0]).toContain('"start-end" ranges');
    expect(parse([{ file: 'src/a.ts', lines: 1, reason: 'r', layers: ['smoke'] }]).errors[0]).toContain('`layers`');
  });

  test('accepts line numbers and ranges, and defaults layers to the gated layers', () => {
    const { exclusions } = parse([{ file: 'src/a.ts', lines: [2, '5-7'], reason: 'r' }]);
    expect(exclusions[0]?.lines).toEqual([2, 5, 6, 7]);
    expect(exclusions[0]?.layers).toEqual(['unit', 'integration']);
  });

  test('a stale exclusion fails: covered line, uninstrumented line, or file missing from the report', () => {
    const { exclusions } = parse([
      { file: 'src/auth/protected.ts', lines: [2, 3], reason: 'line 2 is now covered' },
      { file: 'src/auth/protected.ts', lines: '3-4', reason: 'line 4 does not exist' },
      { file: 'src/auth/gone.ts', lines: 1, reason: 'file was deleted' },
    ]);
    const { resolved, stale } = resolveExclusions(exclusions, 'unit', coverage, noSource);
    expect(resolved).toEqual([]);
    expect(stale).toEqual([
      'exclusion #1 (src/auth/protected.ts) [unit]: is now covered (line 2 hit); remove it',
      'exclusion #2 (src/auth/protected.ts) [unit]: points at no instrumented line (4)',
      'exclusion #3 (src/auth/gone.ts) [unit]: src/auth/gone.ts is not in the unit lcov report',
    ]);
  });

  test('only checks an exclusion against the layers it lists', () => {
    const { exclusions } = parse([{ file: 'src/auth/gone.ts', lines: 1, reason: 'unit only', layers: ['unit'] }]);
    expect(resolveExclusions(exclusions, 'integration', coverage, noSource)).toEqual({ resolved: [], stale: [] });
  });
});

describe('function exclusions', () => {
  const source = [
    'export function used() {', // 1
    '  return 1;', // 2
    '}', // 3
    'export function unused() {', // 4
    '  const inner = () => 2;', // 5
    '  return inner();', // 6
    '}', // 7
    'export const lazy = async () => {', // 8: runs at module load
    '  return 3;', // 9
    '};', // 10
    'export class Store {', // 11
    '  get size() {', // 12
    '    return 0;', // 13
    '  }', // 14
    '  used() {', // 15
    '    return 4;', // 16
    '  }', // 17
    '}', // 18
  ].join('\n');
  const file = 'src/core/store.ts';
  // DA records as Bun writes them: no record for closing braces.
  const hits: Record<number, number> = { 1: 1, 2: 1, 4: 0, 5: 0, 6: 0, 8: 1, 9: 0, 11: 1, 12: 0, 13: 0, 15: 1, 16: 1 };
  const da = Object.entries(hits).map(([line, count]) => `DA:${line},${count}`);
  const coverage = parseLcov(`SF:${file}\nFNF:5\nFNH:2\n${da.join('\n')}\nend_of_record\n`, '/repo');
  const resolveOne = (fn: string) => {
    const { exclusions, errors } = parseExclusions({ exclusions: [{ file, function: fn, reason: 'r' }] }, config);
    expect(errors).toEqual([]);
    return resolveExclusions(exclusions, 'unit', coverage, () => source);
  };

  test('removes an uncalled function, its nested functions and its lines', () => {
    const { resolved, stale } = resolveOne('unused');
    expect(stale).toEqual([]);
    expect(resolved[0]).toMatchObject({ lines: [4, 5, 6], functions: 2 });
    const after = applyExclusions(coverage, resolved).get(file);
    expect(after?.functionsFound).toBe(3);
    expect([...(after?.lines.keys() ?? [])]).not.toContain(5);
  });

  test('accepts a function-valued const whose declaration line ran at module load', () => {
    expect(resolveOne('lazy').stale).toEqual([]);
  });

  test('resolves accessors and Class.method names', () => {
    expect(findFunction(source, 'Store.size')).toEqual({ start: 12, end: 14, functions: 1 });
    expect(findFunction(source, 'used')).toEqual({ error: 'is ambiguous; use `Class.method`' });
  });

  test('a stale function exclusion fails: function now called, or no such function', () => {
    expect(resolveOne('Store.used').stale).toEqual([
      'exclusion #1 (src/core/store.ts) [unit]: is now covered (line 16 hit); remove it',
    ]);
    expect(resolveOne('removed').stale).toEqual([
      'exclusion #1 (src/core/store.ts) [unit]: function `removed` matches no function',
    ]);
  });
});

describe('runGate (CLI)', () => {
  const gateConfig = `
critical: [src/auth/**]
layers:
  unit:
    critical: { mode: ratchet, lines: 100, functions: 100 }
`;

  function withRepo(files: Record<string, string>, fn: (root: string, logs: string[]) => void): void {
    const root = mkdtempSync(join(tmpdir(), 'vector-coverage-gate-'));
    try {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
      }
      fn(root, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test('writes a baseline with --update-baseline, then fails a decrease against it', () => {
    withRepo(
      {
        'src/auth/protected.ts': 'export const a = 1;\n',
        'tests/critical-modules.yaml': gateConfig,
        'tests/coverage-exclusions.yaml': 'exclusions: []\n',
        'coverage/unit/lcov.info': record('src/auth/protected.ts', [1, 1, 0, 0]),
      },
      (root, logs) => {
        const log = (line: string) => logs.push(line);
        expect(runGate(['unit'], root, log)).toBe(1);
        expect(logs.join('\n')).toContain('no baseline for layer "unit"');

        expect(runGate(['unit', '--update-baseline'], root, log)).toBe(0);
        const baseline = JSON.parse(readFileSync(join(root, 'tests/coverage-baseline.json'), 'utf8'));
        expect(baseline.unit.files).toEqual({ 'src/auth/protected.ts': { lines: 50, functions: 100 } });
        expect(runGate(['unit'], root, log)).toBe(0);

        writeFileSync(join(root, 'coverage/unit/lcov.info'), record('src/auth/protected.ts', [1, 0, 0, 0]));
        logs.length = 0;
        expect(runGate(['unit'], root, log)).toBe(1);
        expect(logs.join('\n')).toContain('[ratchet] src/auth/protected.ts lines 25% < baseline 50%');
      }
    );
  });

  test('fails on an invalid exclusion, an unknown layer and a missing report', () => {
    withRepo(
      {
        'src/auth/protected.ts': 'export const a = 1;\n',
        'tests/critical-modules.yaml': gateConfig,
        'tests/coverage-exclusions.yaml': 'exclusions:\n  - file: src/auth/protected.ts\n    lines: 3\n',
        'coverage/unit/lcov.info': record('src/auth/protected.ts', [1, 1, 0]),
      },
      (root, logs) => {
        const log = (line: string) => logs.push(line);
        expect(runGate(['unit', '--update-baseline'], root, log)).toBe(1);
        expect(logs.join('\n')).toContain('[exclusion] exclusion #1 (src/auth/protected.ts): needs a non-empty');
        expect(runGate(['smoke'], root, log)).toBe(1);
        expect(logs.join('\n')).toContain('usage: coverage-gate <unit>');
        rmSync(join(root, 'coverage'), { recursive: true });
        expect(runGate(['unit'], root, log)).toBe(1);
        expect(logs.join('\n')).toContain('missing coverage/unit/lcov.info');
      }
    );
  });
});

describe('repository coverage-gate wiring (VEC-113)', () => {
  const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');
  const repoConfig = parseGateConfig(Bun.YAML.parse(read('tests/critical-modules.yaml')));

  test('tests/critical-modules.yaml lists exactly the critical modules named in VEC-109', () => {
    expect(repoConfig.globs.critical).toEqual([
      'src/auth/**',
      'src/core/route-cache.ts',
      'src/core/cors-runtime.ts',
      'src/core/config-loader.ts',
      'src/utils/request-input.ts',
      'src/utils/cors.ts',
      'src/cache/**',
      'src/graphql/{handler,rules,errors,loaders}.ts',
      'src/openapi/serve.ts',
      'src/checkpoint/{forwarder,resolver,gateway}.ts',
    ]);
    const src = [...new Bun.Glob('src/**/*.ts').scanSync({ cwd: REPO_ROOT })];
    expect(unmatchedGlobs(repoConfig, src)).toEqual([]);
  });

  test('every ratchet tier of the unit and integration layers has a checked-in baseline', () => {
    const baseline = JSON.parse(read('tests/coverage-baseline.json'));
    for (const layer of ['unit', 'integration']) {
      for (const tier of TIERS.filter((t) => repoConfig.layers[layer]?.[t].mode === 'ratchet')) {
        expect(baseline[layer]?.tiers?.[tier]).toBeDefined();
      }
    }
    expect(formatBaseline(baseline)).toBe(read('tests/coverage-baseline.json'));
  });

  test('tests/coverage-exclusions.yaml is valid', () => {
    expect(parseExclusions(Bun.YAML.parse(read('tests/coverage-exclusions.yaml')), repoConfig).errors).toEqual([]);
  });

  test('CI runs the unit and integration gates and the live Redis tests against redis:7', () => {
    const ci = read('.github/workflows/ci.yml');
    const wiring = {
      unitGate: ci.includes('run: bun run coverage:gate unit'),
      integrationGate: ci.includes('run: bun run coverage:gate integration'),
      redisImage: /image: redis:7@sha256:[0-9a-f]{64}/.test(ci),
      redisUrl: ci.includes('REDIS_URL: redis://localhost:6379'),
      redisTests: ci.includes('run: bun test ./tests/integration/cache'),
    };
    expect(wiring).toEqual({
      unitGate: true,
      integrationGate: true,
      redisImage: true,
      redisUrl: true,
      redisTests: true,
    });
  });
});
