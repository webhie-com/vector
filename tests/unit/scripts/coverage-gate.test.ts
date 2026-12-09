import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    // `lines: .nan` in the YAML parses to NaN, which every < and > comparison lets through.
    const nanTarget = Bun.YAML.parse('critical: []\nlayers:\n  unit:\n    runtime: { mode: target, lines: .nan }\n');
    expect(() => parseGateConfig(nanTarget)).toThrow('runtime.lines must be a percentage between 0 and 100');
    expect(() => parseGateConfig(layers({ runtime: { mode: 'ratchet', functions: Number.NaN } }))).toThrow(
      'runtime.functions must be a percentage between 0 and 100'
    );
    expect(() => parseGateConfig(layers({ runtime: { mode: 'ratchet' } }))).toThrow('has no lines/functions target');
  });

  test('accepts `pending` globs on a target tier only', () => {
    const layers = (gate: unknown) => ({ critical: [], layers: { unit: { runtime: gate } } });
    expect(
      parseGateConfig(layers({ mode: 'target', lines: 95, pending: ['src/graphql/**'] })).layers.unit?.runtime
    ).toEqual({ mode: 'target', lines: 95, pending: ['src/graphql/**'] });
    expect(() => parseGateConfig(layers({ mode: 'ratchet', lines: 95, pending: ['src/x/**'] }))).toThrow(
      'pending only applies to target mode'
    );
    expect(() => parseGateConfig(layers({ mode: 'off', pending: ['src/x/**'] }))).toThrow(
      'pending only applies to target mode'
    );
    expect(() => parseGateConfig(layers({ mode: 'target', lines: 95, pending: 'src/x/**' }))).toThrow(
      'must be a list of non-empty strings'
    );
    expect(() => parseGateConfig(layers({ mode: 'target', lines: 95, pending: [''] }))).toThrow(
      'must be a list of non-empty strings'
    );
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

  test('fails a tier less than one point below its target (no tolerance)', () => {
    const hits = [...Array<number>(199).fill(1), 0];
    const result = evaluateLayer({
      layer: 'unit',
      config,
      coverage: lcov(record('src/auth/protected.ts', hits)),
      baseline: { tiers: {}, files: {} },
    });
    expect(result.failures).toEqual(['[target] critical tier lines 99.5% < target 100%']);
  });

  test('keeps the per-file ratchet, so a file cannot regress while its tier meets the target', () => {
    const targetConfig = parseGateConfig({
      critical: ['src/auth/**'],
      layers: { unit: { critical: { mode: 'target', lines: 50 } } },
    });
    const result = evaluateLayer({
      layer: 'unit',
      config: targetConfig,
      coverage: lcov(record('src/auth/a.ts', [1, 0]), record('src/auth/b.ts', [1, 1, 1, 1])),
      baseline: { tiers: {}, files: { 'src/auth/a.ts': { lines: 100 } } },
    });
    expect(result.tiers[0]?.current.lines).toBe(83.33);
    expect(result.failures).toEqual(['[ratchet] src/auth/a.ts lines 50% < baseline 100%']);
    expect(result.snapshot).toEqual({
      tiers: {},
      files: { 'src/auth/a.ts': { lines: 50 }, 'src/auth/b.ts': { lines: 100 } },
    });
  });

  describe('pending files', () => {
    const pendingConfig = parseGateConfig({
      critical: ['src/auth/**', 'src/checkpoint/gateway.ts'],
      layers: {
        unit: { critical: { mode: 'target', lines: 100, functions: 100, pending: ['src/checkpoint/**'] } },
      },
    });
    const coverage = lcov(
      record('src/auth/protected.ts', [1, 1], [1, 1]),
      record('src/checkpoint/gateway.ts', [1, 0, 0, 0], [2, 1])
    );

    test('leave the target, so the tier passes on its other files', () => {
      const result = evaluateLayer({
        layer: 'unit',
        config: pendingConfig,
        coverage,
        baseline: { tiers: {}, files: { 'src/checkpoint/gateway.ts': { lines: 25, functions: 50 } } },
      });
      expect(result.failures).toEqual([]);
      expect(result.tiers[0]).toMatchObject({ files: 1, pending: 1, current: { lines: 100, functions: 100 } });
    });

    test('keep the per-file ratchet', () => {
      const result = evaluateLayer({
        layer: 'unit',
        config: pendingConfig,
        coverage,
        baseline: { tiers: {}, files: { 'src/checkpoint/gateway.ts': { lines: 50, functions: 50 } } },
      });
      expect(result.failures).toEqual(['[ratchet] src/checkpoint/gateway.ts lines 25% < baseline 50%']);
      expect(result.snapshot.files['src/checkpoint/gateway.ts']).toEqual({ lines: 25, functions: 50 });
    });

    test('do not hide a gap in a file that is not pending', () => {
      const result = evaluateLayer({
        layer: 'unit',
        config: pendingConfig,
        coverage: lcov(record('src/auth/protected.ts', [1, 0]), record('src/checkpoint/gateway.ts', [1])),
        baseline: { tiers: {}, files: { 'src/checkpoint/gateway.ts': { lines: 100 } } },
      });
      expect(result.failures).toEqual(['[target] critical tier lines 50% < target 100%']);
    });

    test('a pending file without a baseline floor fails, so a new file cannot join a pending glob untested', () => {
      const result = evaluateLayer({
        layer: 'unit',
        config: pendingConfig,
        coverage: lcov(record('src/auth/protected.ts', [1]), record('src/checkpoint/gateway.ts', [0, 0], [1, 0])),
        baseline: { tiers: {}, files: {} },
      });
      expect(result.failures).toEqual([
        '[ratchet] src/checkpoint/gateway.ts is pending in the critical tier but has no baseline floor: ' +
          'run `bun run coverage:gate unit --update-baseline --runs=10`',
      ]);
      // Updating the baseline (no baseline passed) records its floor instead of failing.
      const update = evaluateLayer({
        layer: 'unit',
        config: pendingConfig,
        coverage: lcov(record('src/auth/protected.ts', [1]), record('src/checkpoint/gateway.ts', [0, 0], [1, 0])),
      });
      expect(update.snapshot.files['src/checkpoint/gateway.ts']).toEqual({ lines: 0, functions: 0 });
    });

    test('a pending glob that matches no file of the tier fails, so a finished one is removed', () => {
      const stale = parseGateConfig({
        critical: ['src/auth/**'],
        layers: { unit: { critical: { mode: 'target', lines: 100, pending: ['src/auth/**', 'src/graphql/**'] } } },
      });
      const result = evaluateLayer({
        layer: 'unit',
        config: stale,
        coverage: lcov(record('src/auth/protected.ts', [1]), record('src/graphql/handler.ts', [1])),
        baseline: { tiers: {}, files: { 'src/auth/protected.ts': { lines: 100 } } },
      });
      expect(result.failures).toEqual([
        '[config] critical tier: pending "src/graphql/**" matches no critical file; remove it',
      ]);
    });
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

  test('fails a decrease of less than one point (no tolerance)', () => {
    const hits = [...Array<number>(199).fill(1), 0];
    const result = evaluateLayer({
      layer: 'unit',
      config,
      coverage: lcov(record('src/core/a.ts', hits)),
      baseline: { tiers: { runtime: { lines: 99.5 } }, files: { 'src/core/a.ts': { lines: 100 } } },
    });
    expect(result.failures).toEqual(['[ratchet] src/core/a.ts lines 99.5% < baseline 100%']);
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
        '(if it was deleted, renamed or excluded with `lines: all`, update the baseline)',
    ]);
  });

  test('fails without a baseline for the layer', () => {
    const result = evaluateLayer({ layer: 'unit', config, coverage: lcov(record('src/core/a.ts', [1])) });
    expect(result.failures).toEqual([
      'no baseline for layer "unit": run `bun run coverage:gate unit --update-baseline --runs=10`',
    ]);
  });

  test('fails when a ratchet tier has no baseline entry', () => {
    const coverage = lcov(record('src/core/a.ts', [1]));
    const result = evaluateLayer({ layer: 'unit', config, coverage, baseline: { tiers: {}, files: {} } });
    expect(result.failures).toEqual([
      '[ratchet] no baseline for the runtime tier: run `bun run coverage:gate unit --update-baseline --runs=10`',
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

  test('accepts only a mapping with an exclusions list', () => {
    const shapeError = 'tests/coverage-exclusions.yaml must be a mapping with an `exclusions:` list';
    for (const raw of [[], undefined, { exclusions: null }]) {
      expect(parseExclusions(raw, config)).toEqual({ exclusions: [], errors: [shapeError] });
    }
    expect(parseExclusions({ exclusions: [] }, config)).toEqual({ exclusions: [], errors: [] });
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

  test('`lines: all` takes the whole file out of the layer, hit module-level lines included', () => {
    const twoFiles = lcov(record('src/auth/protected.ts', [1, 1, 0]), record('src/auth/browser.ts', [1, 0, 0, 0]));
    const { exclusions, errors } = parse([{ file: 'src/auth/browser.ts', lines: 'all', reason: 'browser code' }]);
    expect(errors).toEqual([]);
    const { resolved, stale } = resolveExclusions(exclusions, 'unit', twoFiles, noSource);
    expect(stale).toEqual([]);
    const excluded = applyExclusions(twoFiles, resolved);
    expect([...excluded.keys()]).toEqual(['src/auth/protected.ts']);
    expect(excluded.get('src/auth/protected.ts')?.lines.size).toBe(3);
  });

  test('a whole-file exclusion goes stale only when the file leaves the report', () => {
    const { exclusions } = parse([{ file: 'src/auth/gone.ts', lines: 'all', reason: 'file was deleted' }]);
    expect(resolveExclusions(exclusions, 'unit', coverage, noSource).stale).toEqual([
      'exclusion #1 (src/auth/gone.ts) [unit]: src/auth/gone.ts is not in the unit lcov report',
    ]);
    expect(parse([{ file: 'src/a.ts', lines: 'every', reason: 'r' }]).errors[0]).toContain('or `all`');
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

  test('--update-baseline in target mode still fails a tier below its target and writes nothing', () => {
    withRepo(
      {
        'src/auth/protected.ts': 'export const a = 1;\n',
        'tests/critical-modules.yaml':
          'critical: [src/auth/**]\nlayers:\n  unit:\n    critical: { mode: target, lines: 100 }\n',
        'tests/coverage-exclusions.yaml': 'exclusions: []\n',
        'coverage/unit/lcov.info': record('src/auth/protected.ts', [1, 0]),
      },
      (root, logs) => {
        expect(runGate(['unit', '--update-baseline'], root, (line) => logs.push(line))).toBe(1);
        expect(logs.join('\n')).toContain('[target] critical tier lines 50% < target 100%');
        expect(existsSync(join(root, 'tests/coverage-baseline.json'))).toBe(false);
      }
    );
  });

  test('--update-baseline still fails on a stale exclusion and writes nothing', () => {
    withRepo(
      {
        'src/auth/protected.ts': 'export const a = 1;\n',
        'tests/critical-modules.yaml': gateConfig,
        'tests/coverage-exclusions.yaml':
          'exclusions:\n  - file: src/auth/protected.ts\n    lines: 1\n    reason: once unreachable\n',
        'coverage/unit/lcov.info': record('src/auth/protected.ts', [1, 0]),
      },
      (root, logs) => {
        expect(runGate(['unit', '--update-baseline'], root, (line) => logs.push(line))).toBe(1);
        expect(logs.join('\n')).toContain(
          '[stale exclusion] exclusion #1 (src/auth/protected.ts) [unit]: is now covered (line 1 hit); remove it'
        );
        expect(existsSync(join(root, 'tests/coverage-baseline.json'))).toBe(false);
      }
    );
  });

  test('--runs=1 runs the layer tests once; without --runs the existing lcov is read', () => {
    withRepo(
      {
        'src/auth/protected.ts': 'export const a = 1;\n',
        'tests/critical-modules.yaml': gateConfig,
        'tests/coverage-exclusions.yaml': 'exclusions: []\n',
        'coverage/unit/lcov.info': record('src/auth/protected.ts', [1, 1]),
      },
      (root, logs) => {
        let calls = 0;
        const runTests = (): boolean => {
          calls += 1;
          return true;
        };
        const log = (line: string) => logs.push(line);
        expect(runGate(['unit', '--update-baseline'], root, log, runTests)).toBe(0);
        expect(calls).toBe(0);
        expect(runGate(['unit', '--runs=1'], root, log, runTests)).toBe(0);
        expect(calls).toBe(1);
        expect(logs.join('\n')).toContain('[coverage-gate] unit run 1/1: coverage/unit/lcov.info');
      }
    );
  });

  test('--runs=N re-runs the layer and the baseline keeps the lowest value seen per file and tier', () => {
    withRepo(
      {
        'src/auth/a.ts': 'export const a = 1;\n',
        'src/auth/b.ts': 'export const b = 1;\n',
        'tests/critical-modules.yaml': gateConfig,
        'tests/coverage-exclusions.yaml': 'exclusions: []\n',
      },
      (root, logs) => {
        // Each run covers a different line of a.ts or b.ts, like a race-dependent branch.
        const runs = [
          record('src/auth/a.ts', [1, 1]) + record('src/auth/b.ts', [1, 0]),
          record('src/auth/a.ts', [1, 0]) + record('src/auth/b.ts', [1, 1]),
          record('src/auth/a.ts', [1, 1]) + record('src/auth/b.ts', [1, 1]),
        ];
        let calls = 0;
        const runTests = (layer: string, cwd: string): boolean => {
          mkdirSync(join(cwd, 'coverage', layer), { recursive: true });
          writeFileSync(join(cwd, 'coverage', layer, 'lcov.info'), runs[calls++ % runs.length] as string);
          return true;
        };
        const log = (line: string) => logs.push(line);

        expect(runGate(['unit', '--update-baseline', '--runs=3'], root, log, runTests)).toBe(0);
        expect(calls).toBe(3);
        const baseline = JSON.parse(readFileSync(join(root, 'tests/coverage-baseline.json'), 'utf8'));
        expect(baseline.unit).toEqual({
          tiers: { critical: { lines: 75, functions: 100 } },
          files: { 'src/auth/a.ts': { lines: 50, functions: 100 }, 'src/auth/b.ts': { lines: 50, functions: 100 } },
        });

        // Every later run passes the min floor; a rise seen in only some runs is not reported.
        logs.length = 0;
        expect(runGate(['unit', '--runs=3'], root, log, runTests)).toBe(0);
        expect(logs.join('\n')).toContain('[coverage-gate] unit: OK (3 runs)');
        expect(logs.join('\n')).not.toContain('above the baseline');
        expect(runGate(['unit', '--runs=3'], root, log, () => false)).toBe(1);
        expect(logs.at(-1)).toContain('unit run 1/3: `bun run test:coverage:unit` failed');

        // When updating, a failed test run is skipped rather than recorded or aborting the rest.
        logs.length = 0;
        let attempt = 0;
        const flaky = (layer: string, cwd: string): boolean => {
          attempt += 1;
          if (attempt === 2) return false;
          mkdirSync(join(cwd, 'coverage', layer), { recursive: true });
          writeFileSync(join(cwd, 'coverage', layer, 'lcov.info'), runs[2] as string);
          return true;
        };
        expect(runGate(['unit', '--update-baseline', '--runs=3'], root, log, flaky)).toBe(0);
        expect(logs.join('\n')).toContain('unit run 2/3: `bun run test:coverage:unit` failed; skipping this run');
        expect(logs.join('\n')).toContain('lowest of 2 of 3 run(s)');
        expect(JSON.parse(readFileSync(join(root, 'tests/coverage-baseline.json'), 'utf8')).unit.tiers).toEqual({
          critical: { lines: 100, functions: 100 },
        });
        expect(runGate(['unit', '--update-baseline', '--runs=2'], root, log, () => false)).toBe(1);
        expect(logs.at(-1)).toContain('unit: every run failed; nothing to gate');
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
        expect(runGate(['unit', '--runs=0'], root, log)).toBe(1);
        expect(logs.at(-1)).toContain('usage: coverage-gate <unit>');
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
      // VEC-122: the thrown-value helpers moved out of the critical src/graphql/errors.ts and
      // src/auth/** depends on them.
      'src/utils/thrown-value.ts',
      'src/cache/**',
      'src/graphql/handler.ts',
      'src/graphql/rules.ts',
      'src/graphql/errors.ts',
      'src/graphql/loaders.ts',
      'src/openapi/serve.ts',
      'src/checkpoint/forwarder.ts',
      'src/checkpoint/resolver.ts',
      'src/checkpoint/gateway.ts',
    ]);
    const src = [...new Bun.Glob('src/**/*.ts').scanSync({ cwd: REPO_ROOT })];
    expect(unmatchedGlobs(repoConfig, src)).toEqual([]);
  });

  test('critical modules inside an experimental or build directory stay critical', () => {
    expect(tierOf('src/checkpoint/gateway.ts', repoConfig)).toBe('critical');
    expect(tierOf('src/checkpoint/manager.ts', repoConfig)).toBe('experimental');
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
});
