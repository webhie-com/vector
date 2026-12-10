import { describe, expect, it } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyTimeoutRecheckResults,
  buildBaselineFromReport,
  collectTimeoutMutateSpecs,
  computeModuleScore,
  evaluateBaselineGate,
  evaluateChangedLinesGate,
  filterReportToFiles,
  formatMutateSpecs,
  formatSurvivor,
  type MutantRecord,
  type MutantStatus,
  type MutationBaseline,
  type MutationReport,
  mergeMutationReports,
  parseBaseline,
  parseChangedLineRanges,
  parseMutateSpecs,
  partitionModulesIntoShards,
  runCli,
} from '../../../scripts/check-mutation-gate';
import { tempDir } from '../../helpers/tmp';

function makeMutant(id: string, status: MutantStatus, overrides?: Partial<MutantRecord>): MutantRecord {
  return {
    id,
    mutatorName: overrides?.mutatorName ?? 'EqualityOperator',
    replacement: overrides?.replacement ?? '!==',
    status,
    location: overrides?.location ?? {
      start: { line: 10, column: 5 },
      end: { line: 10, column: 8 },
    },
    ...overrides,
  };
}

function makeMutantsWithScore(killed: number, survived: number, extra: MutantRecord[] = []): MutantRecord[] {
  const list: MutantRecord[] = [];
  for (let i = 0; i < killed; i += 1) {
    list.push(
      makeMutant(`k-${i}`, 'Killed', {
        location: { start: { line: i + 1, column: 1 }, end: { line: i + 1, column: 5 } },
      })
    );
  }
  for (let i = 0; i < survived; i += 1) {
    list.push(
      makeMutant(`s-${i}`, 'Survived', {
        mutatorName: 'ConditionalExpression',
        replacement: 'false',
        location: { start: { line: killed + i + 1, column: 3 }, end: { line: killed + i + 1, column: 12 } },
      })
    );
  }
  return [...list, ...extra];
}

describe('check-mutation-gate', () => {
  describe('computeModuleScore and formatSurvivor', () => {
    it('computes score excluding CompileError, RuntimeError, and Ignored mutants and lists survivors', () => {
      const summary = computeModuleScore('src/auth/protected.ts', {
        mutants: [
          makeMutant('1', 'Killed'),
          makeMutant('2', 'Timeout'),
          makeMutant('3', 'Survived', {
            mutatorName: 'BlockStatement',
            replacement: '{}',
            location: { start: { line: 42, column: 10 }, end: { line: 44, column: 4 } },
          }),
          makeMutant('4', 'NoCoverage', {
            mutatorName: 'StringLiteral',
            replacement: '""',
            location: { start: { line: 18, column: 2 }, end: { line: 18, column: 9 } },
          }),
          makeMutant('5', 'CompileError'),
          makeMutant('6', 'RuntimeError'),
          makeMutant('7', 'Ignored'),
        ],
      });

      expect(summary.detected).toBe(2);
      expect(summary.undetected).toBe(2);
      expect(summary.totalValid).toBe(4);
      expect(summary.score).toBe(50);
      expect(summary.compileError).toBe(1);
      expect(summary.runtimeError).toBe(1);
      expect(summary.ignored).toBe(1);

      expect(summary.survivors).toHaveLength(2);
      expect(formatSurvivor(summary.survivors[0]!)).toBe('src/auth/protected.ts:18 [NoCoverage] StringLiteral -> ""');
      expect(formatSurvivor(summary.survivors[1]!)).toBe('src/auth/protected.ts:42 [Survived] BlockStatement -> {}');
    });

    it('escapes multiline replacements when formatting survivors', () => {
      const formatted = formatSurvivor({
        file: 'src/utils/cors.ts',
        line: 25,
        column: 4,
        mutatorName: 'BlockStatement',
        replacement: '{\n  return;\n}',
        status: 'Survived',
      });
      expect(formatted).toBe('src/utils/cors.ts:25 [Survived] BlockStatement -> {\\n  return;\\n}');
    });

    it('returns 100% when there are zero valid mutants', () => {
      const summary = computeModuleScore('src/empty.ts', {
        mutants: [makeMutant('1', 'CompileError'), makeMutant('2', 'Ignored')],
      });
      expect(summary.totalValid).toBe(0);
      expect(summary.score).toBe(100);
    });
  });

  describe('evaluateBaselineGate', () => {
    const critical = ['src/auth/protected.ts', 'src/utils/thrown-value.ts'];

    it('passes when all modules are at baseline', () => {
      const report: MutationReport = {
        files: {
          'src/auth/protected.ts': { mutants: makeMutantsWithScore(85, 15) },
          'src/utils/thrown-value.ts': { mutants: makeMutantsWithScore(95, 5) },
        },
      };
      const baseline: MutationBaseline = {
        tolerance: 1.0,
        modules: {
          'src/auth/protected.ts': { score: 85.0 },
          'src/utils/thrown-value.ts': { score: 95.0 },
        },
      };

      const result = evaluateBaselineGate(report, baseline, critical);
      expect(result.passed).toBe(true);
      expect(result.failures).toEqual([]);
      expect(result.failingModules.size).toBe(0);
    });

    it('passes when a module drops by 0.99 or exactly 1.00 points', () => {
      const report: MutationReport = {
        files: {
          // 84/100 = 84.00% vs baseline 85.00% (-1.00 exact)
          'src/auth/protected.ts': { mutants: makeMutantsWithScore(84, 16) },
          // 94/100 = 94.00% vs baseline 94.99% (-0.99)
          'src/utils/thrown-value.ts': { mutants: makeMutantsWithScore(94, 6) },
        },
      };
      const baseline: MutationBaseline = {
        tolerance: 1.0,
        modules: {
          'src/auth/protected.ts': { score: 85.0 },
          'src/utils/thrown-value.ts': { score: 94.99 },
        },
      };

      const result = evaluateBaselineGate(report, baseline, critical);
      expect(result.passed).toBe(true);
      expect(result.failures).toEqual([]);
    });

    it('fails when a module drops more than 1.0 point below baseline and collects its survivors', () => {
      const report: MutationReport = {
        files: {
          // 83/100 = 83.00% vs baseline 84.01% (-1.01 > 1.0)
          'src/auth/protected.ts': { mutants: makeMutantsWithScore(83, 17) },
          'src/utils/thrown-value.ts': { mutants: makeMutantsWithScore(95, 5) },
        },
      };
      const baseline: MutationBaseline = {
        tolerance: 1.0,
        modules: {
          'src/auth/protected.ts': { score: 84.01 },
          'src/utils/thrown-value.ts': { score: 95.0 },
        },
      };

      const result = evaluateBaselineGate(report, baseline, critical);
      expect(result.passed).toBe(false);
      expect(result.failingModules.has('src/auth/protected.ts')).toBe(true);
      expect(result.failingModules.has('src/utils/thrown-value.ts')).toBe(false);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toContain('src/auth/protected.ts');
      expect(result.failures[0]).toContain('dropped 1.01 pts');

      const failingSummary = result.summaries.find((s) => s.file === 'src/auth/protected.ts');
      expect(failingSummary?.survivors).toHaveLength(17);
      expect(formatSurvivor(failingSummary!.survivors[0]!)).toMatch(
        /^src\/auth\/protected\.ts:\d+ \[Survived\] ConditionalExpression -> false$/
      );
    });

    it('fails when a module with a raised 85% target floor falls below 85% even within 1.0 point of score', () => {
      const report: MutationReport = {
        files: {
          'src/auth/protected.ts': { mutants: makeMutantsWithScore(84, 16) },
          'src/utils/thrown-value.ts': { mutants: makeMutantsWithScore(95, 5) },
        },
      };
      const baseline: MutationBaseline = {
        tolerance: 1.0,
        modules: {
          'src/auth/protected.ts': { score: 85.0, target: 85 },
          'src/utils/thrown-value.ts': { score: 95.0 },
        },
      };

      const result = evaluateBaselineGate(report, baseline, critical);
      expect(result.passed).toBe(false);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toContain('below raised target floor 85.00%');
    });

    it('fails on missing report module, missing baseline module, and stale baseline entry', () => {
      const report: MutationReport = {
        files: {
          'src/auth/protected.ts': { mutants: makeMutantsWithScore(90, 10) },
        },
      };
      const baseline: MutationBaseline = {
        modules: {
          'src/utils/deleted.ts': { score: 80.0 },
        },
      };

      const result = evaluateBaselineGate(report, baseline, critical);
      expect(result.passed).toBe(false);
      expect(result.failures).toEqual([
        'src/auth/protected.ts: missing from tests/mutation-baseline.json (current score 90.00%)',
        'src/utils/thrown-value.ts: missing from mutation report',
        'src/utils/deleted.ts: stale entry in tests/mutation-baseline.json (not in tests/critical-modules.yaml)',
      ]);
    });

    it('fails when any Pending mutant is present (incomplete or truncated report)', () => {
      const report: MutationReport = {
        files: {
          'src/auth/protected.ts': {
            mutants: makeMutantsWithScore(90, 10, [makeMutant('p-1', 'Pending')]),
          },
          'src/utils/thrown-value.ts': { mutants: makeMutantsWithScore(95, 5) },
        },
      };
      const baseline: MutationBaseline = {
        tolerance: 1.0,
        modules: {
          'src/auth/protected.ts': { score: 85.0 },
          'src/utils/thrown-value.ts': { score: 95.0 },
        },
      };

      const result = evaluateBaselineGate(report, baseline, critical);
      expect(result.passed).toBe(false);
      expect(result.failingModules.has('src/auth/protected.ts')).toBe(true);
      expect(result.failures).toEqual([
        'src/auth/protected.ts: 1 Pending mutant(s) found (incomplete or truncated mutation report)',
      ]);
    });
  });

  describe('evaluateChangedLinesGate', () => {
    it('fails on any unsuppressed survivor in changed lines and ignores untouched cached survivors', () => {
      const report: MutationReport = {
        files: {
          'src/utils/thrown-value.ts': {
            mutants: [
              // Untouched line 8 survivor carried over from incremental cache — must be ignored!
              makeMutant('old', 'Survived', {
                mutatorName: 'BlockStatement',
                replacement: '{}',
                location: { start: { line: 8, column: 34 }, end: { line: 10, column: 4 } },
              }),
              // Inside changed range 12-15: killed
              makeMutant('k1', 'Killed', {
                location: { start: { line: 12, column: 9 }, end: { line: 12, column: 23 } },
              }),
              // Inside changed range 12-15: suppressed (Ignored) — allowed
              makeMutant('i1', 'Ignored', {
                location: { start: { line: 13, column: 14 }, end: { line: 13, column: 40 } },
              }),
              // Inside changed range 12-15: new survivor — must fail!
              makeMutant('s1', 'Survived', {
                mutatorName: 'EqualityOperator',
                replacement: 'value === null',
                location: { start: { line: 14, column: 9 }, end: { line: 14, column: 23 } },
              }),
            ],
          },
        },
      };

      const changedRanges = parseMutateSpecs(['src/utils/thrown-value.ts:12-15']);
      const result = evaluateChangedLinesGate(report, { changedRanges });
      expect(result.passed).toBe(false);
      expect(result.survivors).toHaveLength(1);
      expect(result.failures).toEqual(['src/utils/thrown-value.ts:14 [Survived] EqualityOperator -> value === null']);
    });

    it('passes when all mutants in changed lines are killed, ignored, or compile errors', () => {
      const report: MutationReport = {
        files: {
          'src/utils/thrown-value.ts': {
            mutants: [
              makeMutant('old', 'Survived', {
                location: { start: { line: 8, column: 34 }, end: { line: 10, column: 4 } },
              }),
              makeMutant('k1', 'Killed', {
                location: { start: { line: 12, column: 9 }, end: { line: 12, column: 23 } },
              }),
              makeMutant('c1', 'CompileError', {
                location: { start: { line: 12, column: 27 }, end: { line: 12, column: 52 } },
              }),
              makeMutant('i1', 'Ignored', {
                location: { start: { line: 13, column: 14 }, end: { line: 13, column: 40 } },
              }),
            ],
          },
        },
      };

      const changedRanges = parseMutateSpecs(['src/utils/thrown-value.ts:12-15']);
      const result = evaluateChangedLinesGate(report, { changedRanges });
      expect(result.passed).toBe(true);
      expect(result.failures).toEqual([]);
    });

    it('fails when a Pending mutant appears in changed lines', () => {
      const report: MutationReport = {
        files: {
          'src/utils/thrown-value.ts': {
            mutants: [
              makeMutant('p1', 'Pending', {
                location: { start: { line: 12, column: 9 }, end: { line: 12, column: 23 } },
              }),
            ],
          },
        },
      };

      const changedRanges = parseMutateSpecs(['src/utils/thrown-value.ts:12-15']);
      const result = evaluateChangedLinesGate(report, { changedRanges });
      expect(result.passed).toBe(false);
      expect(result.failures).toEqual([
        'src/utils/thrown-value.ts: 1 Pending mutant(s) found in changed lines (incomplete or truncated mutation report)',
      ]);
    });
  });

  describe('parseChangedLineRanges and mutate specs', () => {
    it('extracts multi-hunk ranges on critical files, ignores deletions-only and non-critical files', () => {
      const diff = [
        'diff --git a/src/core/router.ts b/src/core/router.ts',
        '--- a/src/core/router.ts',
        '+++ b/src/core/router.ts',
        '@@ -10,0 +11,5 @@',
        '+const ignored = 1;',
        'diff --git a/src/auth/protected.ts b/src/auth/protected.ts',
        '--- a/src/auth/protected.ts',
        '+++ b/src/auth/protected.ts',
        '@@ -10,2 +10,0 @@',
        '-deleted line 1',
        '-deleted line 2',
        '@@ -25 +23 @@',
        '-old',
        '+new',
        '@@ -26,2 +24,3 @@',
        '+adjacent',
        '@@ -80,1 +82,4 @@',
        '+second hunk',
        'diff --git a/src/cache/new-critical.ts b/src/cache/new-critical.ts',
        '--- /dev/null',
        '+++ b/src/cache/new-critical.ts',
        '@@ -0,0 +1,20 @@',
        '+export const x = 1;',
        'diff --git a/src/utils/cors.ts b/src/utils/cors.ts',
        '--- a/src/utils/cors.ts',
        '+++ /dev/null',
        '@@ -1,10 +0,0 @@',
        '-removed file',
      ].join('\n');

      const critical = new Set(['src/auth/protected.ts', 'src/cache/new-critical.ts', 'src/utils/cors.ts']);
      const ranges = parseChangedLineRanges(diff, critical);
      const specs = formatMutateSpecs(ranges);

      // Lines 23-23 and 24-26 coalesce to 23-26.
      expect(specs).toEqual([
        'src/auth/protected.ts:23-26',
        'src/auth/protected.ts:82-85',
        'src/cache/new-critical.ts:1-20',
      ]);
      expect(formatMutateSpecs(parseMutateSpecs(specs))).toEqual(specs);
    });

    it('does not misparse added lines starting with "++ " (emitted as "+++ ") inside a hunk as a new file header', () => {
      const diff = [
        'diff --git a/src/auth/protected.ts b/src/auth/protected.ts',
        '--- a/src/auth/protected.ts',
        '+++ b/src/auth/protected.ts',
        '@@ -10,0 +11,2 @@',
        '+++ counter;',
        '+return counter;',
        '@@ -40,1 +42,3 @@',
        '--- decrement;',
        '+const next = counter + 1;',
        '+return next;',
      ].join('\n');

      const critical = new Set(['src/auth/protected.ts']);
      const ranges = parseChangedLineRanges(diff, critical);
      expect(formatMutateSpecs(ranges)).toEqual(['src/auth/protected.ts:11-12', 'src/auth/protected.ts:42-44']);
    });
  });

  describe('mergeMutationReports and filterReportToFiles', () => {
    it('merges sharded reports and remaps test IDs consistently across shards', () => {
      const shard1: MutationReport = {
        schemaVersion: '1.0',
        files: {
          'src/auth/protected.ts': {
            mutants: [makeMutant('0', 'Killed', { coveredBy: ['0'], killedBy: ['0'] })],
          },
        },
        testFiles: {
          'tests/unit/auth.test.ts': {
            tests: [{ id: '0', name: 'auth test A' }],
          },
        },
      };
      const shard2: MutationReport = {
        schemaVersion: '1.0',
        files: {
          'src/utils/cors.ts': {
            mutants: [makeMutant('0', 'Killed', { coveredBy: ['0', '1'], killedBy: ['1'] })],
          },
        },
        testFiles: {
          // Intentionally inverted order compared to shard1 so numeric IDs differ.
          'tests/unit/cors.test.ts': {
            tests: [{ id: '0', name: 'cors test B' }],
          },
          'tests/unit/auth.test.ts': {
            tests: [{ id: '1', name: 'auth test A' }],
          },
        },
      };

      const merged = mergeMutationReports([shard1, shard2]);
      expect(Object.keys(merged.files)).toEqual(['src/auth/protected.ts', 'src/utils/cors.ts']);

      const authTestId = merged.testFiles?.['tests/unit/auth.test.ts']?.tests[0]?.id;
      const corsTestId = merged.testFiles?.['tests/unit/cors.test.ts']?.tests[0]?.id;
      expect(authTestId).toBeDefined();
      expect(corsTestId).toBeDefined();
      expect(authTestId).not.toBe(corsTestId);

      // Both mutants' killedBy refer to authTestId despite shard2 originally numbering it '1'
      expect(merged.files['src/auth/protected.ts']?.mutants[0]?.killedBy).toEqual([authTestId!]);
      expect(merged.files['src/utils/cors.ts']?.mutants[0]?.killedBy).toEqual([authTestId!]);
      expect(merged.files['src/utils/cors.ts']?.mutants[0]?.coveredBy).toEqual([corsTestId!, authTestId!]);

      // Mutant IDs are unique across files
      expect(merged.files['src/auth/protected.ts']?.mutants[0]?.id).not.toBe(
        merged.files['src/utils/cors.ts']?.mutants[0]?.id
      );

      const filtered = filterReportToFiles(merged, new Set(['src/utils/cors.ts']));
      expect(Object.keys(filtered.files)).toEqual(['src/utils/cors.ts']);
      expect(filtered.testFiles).toBeDefined();
    });
  });

  describe('timeout recheck helpers', () => {
    it('collects only Timeout ranges and applies rechecked statuses back into base report', () => {
      const base: MutationReport = {
        files: {
          'src/cache/redis.ts': {
            mutants: [
              makeMutant('0', 'Timeout', {
                mutatorName: 'EqualityOperator',
                replacement: '<=',
                location: { start: { line: 20, column: 5 }, end: { line: 20, column: 10 } },
              }),
              makeMutant('1', 'Timeout', {
                mutatorName: 'ConditionalExpression',
                replacement: 'true',
                location: { start: { line: 50, column: 5 }, end: { line: 50, column: 15 } },
              }),
              makeMutant('hit', 'Timeout', {
                mutatorName: 'ConditionalExpression',
                replacement: 'true',
                statusReason: 'Hit limit reached (101/100)',
                location: { start: { line: 70, column: 5 }, end: { line: 70, column: 15 } },
              }),
              makeMutant('2', 'Survived', {
                mutatorName: 'BlockStatement',
                replacement: '{}',
                location: { start: { line: 20, column: 12 }, end: { line: 22, column: 3 } },
              }),
            ],
          },
        },
        testFiles: {
          'tests/unit/cache/redis.test.ts': { tests: [{ id: '10', name: 'redis retry' }] },
        },
      };

      // Default skips deterministic Hit-limit infinite loops
      const specs = collectTimeoutMutateSpecs(base);
      expect(specs).toEqual(['src/cache/redis.ts:20-20', 'src/cache/redis.ts:50-50']);
      expect(collectTimeoutMutateSpecs(base, undefined, { includeHitLimit: true })).toEqual([
        'src/cache/redis.ts:20-20',
        'src/cache/redis.ts:50-50',
        'src/cache/redis.ts:70-70',
      ]);

      const recheck: MutationReport = {
        files: {
          'src/cache/redis.ts': {
            mutants: [
              makeMutant('99', 'Killed', {
                mutatorName: 'EqualityOperator',
                replacement: '<=',
                killedBy: ['0'],
                location: { start: { line: 20, column: 5 }, end: { line: 20, column: 10 } },
              }),
              makeMutant('100', 'Survived', {
                mutatorName: 'ConditionalExpression',
                replacement: 'true',
                location: { start: { line: 50, column: 5 }, end: { line: 50, column: 15 } },
              }),
            ],
          },
        },
        testFiles: {
          'tests/unit/cache/redis.test.ts': { tests: [{ id: '0', name: 'redis retry' }] },
        },
      };

      const stats = applyTimeoutRecheckResults(base, recheck);
      expect(stats).toEqual({
        checked: 2,
        updated: 2,
        confirmedTimeouts: 0,
        becameKilled: 1,
        becameSurvived: 1,
        other: 0,
      });

      const updatedMutants = base.files['src/cache/redis.ts']!.mutants;
      expect(updatedMutants[0]?.status).toBe('Killed');
      expect(updatedMutants[0]?.killedBy).toEqual(['10']);
      expect(updatedMutants[1]?.status).toBe('Survived');
      // Hit-limit timeout mutant remains Timeout
      expect(updatedMutants[2]?.status).toBe('Timeout');
      // Non-timeout mutant remains untouched
      expect(updatedMutants[3]?.status).toBe('Survived');
    });
  });

  describe('partitionModulesIntoShards and buildBaselineFromReport', () => {
    it('balances weighted files across shards deterministically', () => {
      const shards = partitionModulesIntoShards(
        [
          { file: 'src/a.ts', weight: 400 },
          { file: 'src/b.ts', weight: 300 },
          { file: 'src/c.ts', weight: 200 },
          { file: 'src/d.ts', weight: 150 },
          { file: 'src/e.ts', weight: 100 },
        ],
        2
      );
      expect(shards).toHaveLength(2);
      expect([...shards[0]!, ...shards[1]!].sort()).toEqual([
        'src/a.ts',
        'src/b.ts',
        'src/c.ts',
        'src/d.ts',
        'src/e.ts',
      ]);
      // Greedy LPT: shard0 gets 400 + 150 = 550, shard1 gets 300 + 200 + 100 = 600
      expect(shards[0]).toEqual(['src/a.ts', 'src/d.ts']);
      expect(shards[1]).toEqual(['src/b.ts', 'src/c.ts', 'src/e.ts']);
    });

    it('preserves existing target floors when rebuilding baseline', () => {
      const report: MutationReport = {
        files: {
          'src/auth/protected.ts': { mutants: makeMutantsWithScore(90, 10) },
          'src/utils/cors.ts': { mutants: makeMutantsWithScore(80, 20) },
        },
      };
      const existing = parseBaseline({
        tolerance: 1.0,
        modules: {
          'src/auth/protected.ts': { score: 88, target: 85 },
          'src/utils/cors.ts': { score: 75 },
        },
      });
      const updated = buildBaselineFromReport(report, ['src/auth/protected.ts', 'src/utils/cors.ts'], existing);
      expect(updated).toEqual({
        tolerance: 1.0,
        modules: {
          'src/auth/protected.ts': { score: 90, target: 85 },
          'src/utils/cors.ts': { score: 80 },
        },
      });
    });
  });

  describe('CLI end-to-end (runCli)', () => {
    it('passes at baseline, fails on >1.0 pt drop, and enforces --changed-lines', async () => {
      await using dir = await tempDir('vec-mutation-gate-');
      mkdirSync(join(dir.path, 'tests'), { recursive: true });
      mkdirSync(join(dir.path, 'src/utils'), { recursive: true });
      mkdirSync(join(dir.path, 'reports/mutation'), { recursive: true });

      writeFileSync(join(dir.path, 'src/utils/sample.ts'), 'export const a = 1;\n', 'utf8');
      writeFileSync(join(dir.path, 'tests/critical-modules.yaml'), 'critical:\n  - src/utils/sample.ts\n', 'utf8');
      writeFileSync(
        join(dir.path, 'tests/mutation-baseline.json'),
        JSON.stringify({ tolerance: 1.0, modules: { 'src/utils/sample.ts': { score: 85.0 } } }),
        'utf8'
      );

      // 1. Pass at baseline (85%)
      const reportPath = join(dir.path, 'reports/mutation/mutation.json');
      writeFileSync(
        reportPath,
        JSON.stringify({ files: { 'src/utils/sample.ts': { mutants: makeMutantsWithScore(85, 15) } } }),
        'utf8'
      );
      expect(runCli([], dir.path)).toBe(0);

      // 2. Fail on >1.0 pt drop (83% vs 85%)
      writeFileSync(
        reportPath,
        JSON.stringify({ files: { 'src/utils/sample.ts': { mutants: makeMutantsWithScore(83, 17) } } }),
        'utf8'
      );
      expect(runCli([], dir.path)).toBe(1);

      // 3. Changed-lines mode fails on survivor in range and passes when range is all killed
      expect(runCli(['--changed-lines', '--ranges', 'src/utils/sample.ts:84-90'], dir.path)).toBe(1);
      expect(runCli(['--changed-lines', '--ranges', 'src/utils/sample.ts:1-10'], dir.path)).toBe(0);
    });
  });
});
