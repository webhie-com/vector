import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEFAULT_AOT_THRESHOLDS,
  evaluateAotHygiene,
  filterFrameworkMismatches,
  isVectorFrameworkPath,
  parseCliArgs,
  parseExplainJson,
  parseGuardsJson,
  parseGuardsTextSummary,
  parseTypeMismatchLogs,
} from '../../../scripts/check-aot';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

describe('scripts/check-aot.ts helpers (VEC-69)', () => {
  test('isVectorFrameworkPath distinguishes Vector framework bundles from app and third-party modules', () => {
    expect(isVectorFrameworkPath('node_modules/vector-framework/dist/static.aot.ts')).toBe(true);
    expect(isVectorFrameworkPath('/tmp/fixture/node_modules/vector-framework/dist/index.aot.ts')).toBe(true);
    expect(isVectorFrameworkPath('C:\\work\\node_modules\\vector-framework\\dist\\static.aot.ts')).toBe(true);
    expect(isVectorFrameworkPath('file:///tmp/fixture/node_modules/vector-framework/dist/static.aot.ts')).toBe(true);
    expect(isVectorFrameworkPath('file:///C:/work/node_modules/vector-framework/dist/static.aot.ts')).toBe(true);
    expect(isVectorFrameworkPath('dist/static.aot.ts')).toBe(true);

    expect(isVectorFrameworkPath('app.ts')).toBe(false);
    expect(isVectorFrameworkPath('src/routes/users.ts')).toBe(false);
    expect(isVectorFrameworkPath('file:///tmp/fixture/app.ts')).toBe(false);
    expect(isVectorFrameworkPath('node_modules/zod/v4/core/parse.js')).toBe(false);
    expect(isVectorFrameworkPath('node_modules/valibot/dist/index.mjs')).toBe(false);
    expect(isVectorFrameworkPath('')).toBe(false);
  });

  test('parseExplainJson parses summary and causes even when cause objects include numeric accesses/calls fields', () => {
    const ndjson = [
      '   [28ms]  bundle  79 modules',
      '{"accesses":{"byName":19,"tested":24,"free":7,"testedSlotOnly":0,"provenWithoutAnyTest":4,"needNoFix":22},"dependencyAccesses":{"byName":2704,"tested":710,"free":1408,"testedSlotOnly":12,"provenWithoutAnyTest":1132,"needNoFix":1511},"calls":{"unknown":7,"guarded":0,"proven":14},"causes":2}',
      '{"rank":1,"level":"note","runs":"in-loop","reason":"unknown-object","why":"changed-shape","file":"node_modules/vector-framework/dist/static.aot.ts","line":6438,"column":22,"inDependency":false,"message":"This can add, delete or redefine properties","accesses":1,"dependencyAccesses":3,"calls":0}',
      '{"rank":2,"level":"note","runs":"per-call","reason":"unknown-object","why":"exposed-object","file":"node_modules/vector-framework/dist/static.aot.ts","line":7234,"column":7,"inDependency":false,"message":"The compiler cannot tell what kind of object this is","accesses":2,"calls":1}',
      '{not valid json}',
    ].join('\n');

    const report = parseExplainJson(ndjson);
    expect(report.summary).not.toBeNull();
    expect(report.summary?.accesses.byName).toBe(19);
    expect(report.summary?.dependencyAccesses.free).toBe(1408);
    expect(report.summary?.calls.proven).toBe(14);
    expect(report.summary?.causes).toBe(2);

    expect(report.causes).toHaveLength(2);
    expect(report.causes[0]?.why).toBe('changed-shape');
    expect(report.causes[0]?.file).toBe('node_modules/vector-framework/dist/static.aot.ts');
    expect(report.causes[1]?.why).toBe('exposed-object');
    expect(report.causes[1]?.line).toBe(7234);
  });

  test('parseGuardsJson counts framework rejoins and leaves separately from app/third-party guards', () => {
    const ndjson = [
      '   [12ms]  bundle  10 modules',
      '{"aot":"type-check","file":"app.ts","line":10,"col":4,"function":"handler","failure":"leaves","copies":1,"type":""}',
      '{"aot":"type-check","file":"node_modules/vector-framework/dist/static.aot.ts","line":951,"col":45,"function":"isJsonContentType","failure":"rejoins","copies":1,"type":""}',
      '{"aot":"type-check","file":"node_modules/vector-framework/dist/static.aot.ts","line":1456,"col":29,"function":"handleRequest","failure":"leaves","copies":2,"type":"VectorContext"}',
      '{"aot":"type-check","file":"node_modules/zod/v4/core/parse.js","line":11,"col":60,"function":"parse","failure":"rejoins","copies":1,"type":""}',
      '{"other":"ignored"}',
    ].join('\n');

    const report = parseGuardsJson(ndjson);
    expect(report.guards).toHaveLength(4);
    expect(report.frameworkGuards).toHaveLength(2);
    expect(report.frameworkRejoins).toBe(1);
    expect(report.frameworkLeaves).toBe(1);
  });

  test('parseGuardsTextSummary handles zero, singular, and comma-formatted guard counts', () => {
    expect(parseGuardsTextSummary('No type guard can fail at run time. Nothing to fix.')).toEqual({
      totalGuards: 0,
      noGuardsMessage: true,
    });
    expect(parseGuardsTextSummary('1 type guard can fail at run time. A guard checks the type of a value.')).toEqual({
      totalGuards: 1,
      noGuardsMessage: false,
    });
    expect(
      parseGuardsTextSummary('1,311 type guards can fail at run time. A guard checks the type of a value.')
    ).toEqual({
      totalGuards: 1311,
      noGuardsMessage: false,
    });
    expect(parseGuardsTextSummary('unrelated output')).toEqual({
      totalGuards: 0,
      noGuardsMessage: false,
    });
  });

  test('parseTypeMismatchLogs and filterFrameworkMismatches isolate Vector framework frames from user frames', () => {
    const runtimeLogs = [
      'LISTENING:43210',
      '[aot] type-mismatch 2890618d9d59 argument app.ts:12:4 (greet): expected User, got untyped object; continued; count 1; from app.ts:20',
      '[aot] type-mismatch aabbccddeeff property node_modules/vector-framework/dist/static.aot.ts:1456:29 (handleRequest): expected VectorContext, got untyped object; continued; count 1; from app.ts:44',
      '[aot] type-mismatch custom format node_modules/vector-framework/dist/index.aot.ts:42:5 unexpected mismatch',
      'normal stderr warning',
    ].join('\n');

    const all = parseTypeMismatchLogs(runtimeLogs);
    expect(all).toHaveLength(3);
    expect(all[0]).toMatchObject({
      id: '2890618d9d59',
      kind: 'argument',
      file: 'app.ts',
      line: 12,
      column: 4,
      fn: 'greet',
      expected: 'User',
      actual: 'untyped object',
      fromFile: 'app.ts',
    });
    expect(all[1]).toMatchObject({
      id: 'aabbccddeeff',
      kind: 'property',
      file: 'node_modules/vector-framework/dist/static.aot.ts',
      line: 1456,
      column: 29,
      fn: 'handleRequest',
    });

    const frameworkOnly = filterFrameworkMismatches(all);
    expect(frameworkOnly).toHaveLength(2);
    expect(frameworkOnly.map((e) => e.file)).toEqual([
      'node_modules/vector-framework/dist/static.aot.ts',
      'node_modules/vector-framework/dist/index.aot.ts',
    ]);
  });

  test('parseTypeMismatchLogs handles generic types with commas, Windows drive-letter paths, and file:// URIs', () => {
    const runtimeLogs = [
      '[aot] type-mismatch 11223344 argument C:\\work\\node_modules\\vector-framework\\dist\\static.aot.ts:1456:29 (handle): expected Record<string, unknown>, got Map<string, string>; continued; count 1; from C:\\work\\app.ts:10:2',
      '[aot] type-mismatch 55667788 property file:///tmp/fixture/node_modules/vector-framework/dist/static.aot.ts:42:7 (run): expected [string, number], got undefined; continued; count 2; from file:///tmp/fixture/app.ts:5:1',
      '[aot] type-mismatch unformatted C:\\work\\node_modules\\vector-framework\\dist\\index.aot.ts:99:1 failed guard',
      '[aot] type-mismatch unformatted file:///tmp/fixture/app.ts:12:3 user mismatch',
    ].join('\n');

    const all = parseTypeMismatchLogs(runtimeLogs);
    expect(all).toHaveLength(4);
    expect(all[0]).toMatchObject({
      id: '11223344',
      kind: 'argument',
      file: 'C:\\work\\node_modules\\vector-framework\\dist\\static.aot.ts',
      line: 1456,
      column: 29,
      fn: 'handle',
      expected: 'Record<string, unknown>',
      actual: 'Map<string, string>',
      fromFile: 'C:\\work\\app.ts',
    });
    expect(all[1]).toMatchObject({
      id: '55667788',
      kind: 'property',
      file: 'file:///tmp/fixture/node_modules/vector-framework/dist/static.aot.ts',
      line: 42,
      column: 7,
      fn: 'run',
      expected: '[string, number]',
      actual: 'undefined',
      fromFile: 'file:///tmp/fixture/app.ts',
    });

    const frameworkOnly = filterFrameworkMismatches(all);
    expect(frameworkOnly).toHaveLength(3);
    expect(frameworkOnly.map((e) => e.file)).toEqual([
      'C:\\work\\node_modules\\vector-framework\\dist\\static.aot.ts',
      'file:///tmp/fixture/node_modules/vector-framework/dist/static.aot.ts',
      'C:\\work\\node_modules\\vector-framework\\dist\\index.aot.ts',
    ]);
  });

  test('evaluateAotHygiene fails clearly when --explain=json output is empty or unparseable', () => {
    const emptyExplain = evaluateAotHygiene({
      checkExitCode: 0,
      compileExitCode: 0,
      aotExportResolved: true,
      explainReport: { summary: null, causes: [] },
      guardsReport: {
        guards: [],
        frameworkGuards: [],
        frameworkRejoins: 0,
        frameworkLeaves: 0,
      },
      runtimeTypeMismatches: [],
    });

    expect(emptyExplain.ok).toBe(false);
    expect(emptyExplain.violations).toEqual([
      'bun check --aot --explain=json produced empty or unparseable JSON output',
    ]);
  });

  test('evaluateAotHygiene passes within thresholds and detects regressions across every gate', () => {
    const clean = evaluateAotHygiene({
      checkExitCode: 0,
      compileExitCode: 0,
      aotExportResolved: true,
      explainReport: {
        summary: null,
        causes: [
          {
            rank: 1,
            level: 'note',
            runs: 'in-loop',
            reason: 'unknown-object',
            why: 'changed-shape',
            file: 'node_modules/vector-framework/dist/static.aot.ts',
            line: 10,
            column: 1,
            inDependency: false,
            message: 'shape change',
          },
          {
            rank: 2,
            level: 'note',
            runs: 'in-loop',
            reason: 'unknown-object',
            why: 'exposed-object',
            file: 'node_modules/vector-framework/dist/static.aot.ts',
            line: 20,
            column: 1,
            inDependency: false,
            message: 'exposed',
          },
        ],
      },
      guardsReport: {
        guards: [],
        frameworkGuards: [],
        frameworkRejoins: 0,
        frameworkLeaves: 0,
      },
      runtimeTypeMismatches: [
        // User-code mismatch must not trip the Vector framework mismatch gate.
        { raw: '[aot] type-mismatch 1 arg app.ts:5:1: expected X, got Y', file: 'app.ts' },
      ],
    });

    expect(clean.ok).toBe(true);
    expect(clean.violations).toEqual([]);
    expect(clean.metrics.frameworkChangedShapeCauses).toBe(1);
    expect(clean.metrics.frameworkExposedObjectCauses).toBe(1);
    expect(clean.metrics.totalRuntimeTypeMismatches).toBe(1);
    expect(clean.metrics.frameworkRuntimeTypeMismatches).toBe(0);

    const regressed = evaluateAotHygiene({
      checkExitCode: 1,
      compileExitCode: 2,
      aotExportResolved: false,
      explainReport: {
        summary: null,
        causes: [
          {
            rank: 1,
            level: 'note',
            runs: 'in-loop',
            reason: 'mutation',
            why: 'mutation',
            file: 'node_modules/vector-framework/dist/static.aot.ts',
            line: 10,
            column: 1,
            inDependency: false,
            message: 'mutation',
          },
          {
            rank: 2,
            level: 'note',
            runs: 'in-loop',
            reason: 'passed-to-untyped-code',
            why: 'passed-to-untyped-code',
            file: 'node_modules/vector-framework/dist/static.aot.ts',
            line: 20,
            column: 1,
            inDependency: false,
            message: 'untyped',
          },
        ],
      },
      guardsReport: {
        guards: [],
        frameworkGuards: [],
        frameworkRejoins: 0,
        frameworkLeaves: 3,
      },
      runtimeTypeMismatches: [
        {
          raw: '[aot] type-mismatch 1 arg node_modules/vector-framework/dist/static.aot.ts:9:1: expected A, got B',
          file: 'node_modules/vector-framework/dist/static.aot.ts',
        },
      ],
      thresholds: {
        maxFrameworkChangedShapeCauses: 0,
        maxFrameworkExposedObjectCauses: 0,
        maxFrameworkLeavingGuards: 2,
        maxFrameworkTypeMismatches: 0,
      },
    });

    expect(regressed.ok).toBe(false);
    expect(regressed.violations).toHaveLength(7);
    expect(DEFAULT_AOT_THRESHOLDS.maxFrameworkTypeMismatches).toBe(0);
  });

  test('parseCliArgs parses all supported flags and rejects invalid arguments', () => {
    expect(parseCliArgs([])).toEqual({
      build: false,
      runAotTests: false,
      requireTypeMismatchLog: false,
    });

    expect(parseCliArgs(['--build', '--run-aot-tests', '--require-type-mismatch-log', '--report', 'out.json'])).toEqual(
      {
        build: true,
        runAotTests: true,
        requireTypeMismatchLog: true,
        reportPath: 'out.json',
      }
    );

    expect(parseCliArgs(['--report=reports/aot.json'])).toEqual({
      build: false,
      runAotTests: false,
      requireTypeMismatchLog: false,
      reportPath: 'reports/aot.json',
    });

    expect(() => parseCliArgs(['--report'])).toThrow('requires a file path');
    expect(() => parseCliArgs(['--report='])).toThrow('requires a non-empty file path');
    expect(() => parseCliArgs(['--unknown'])).toThrow('Unknown option: --unknown');
  });
});

describe('.github/workflows/aot.yml CI hardening (VEC-69)', () => {
  test('enforces SHA-pinned actions, minimal permissions, timeouts, frozen lockfile, and required path triggers', () => {
    const content = readFileSync(join(REPO_ROOT, '.github/workflows/aot.yml'), 'utf8');

    // Valid YAML structure
    const parsed = Bun.YAML.parse(content) as Record<string, unknown>;
    expect(parsed).toBeDefined();
    expect(parsed.name).toBe('AOT Hygiene');

    // Least-privilege permissions & concurrency
    expect(content).toContain('permissions:\n  contents: read');
    expect(content).toContain('persist-credentials: false');
    expect(content).toContain('bun install --frozen-lockfile');
    expect(content).toContain('bun-version-file: .bun-version');

    // Triggers
    expect(content).toContain('workflow_dispatch:');
    expect(content).toContain('schedule:');
    expect(content).toContain('pull_request:');
    for (const requiredPath of [
      '- "src/index.ts"',
      '- "src/static.ts"',
      '- "src/http.ts"',
      '- "src/core/**"',
      '- "src/types/**"',
      '- "src/auth/**"',
      '- "src/cache/**"',
      '- "src/middleware/**"',
      '- "src/errors/**"',
      '- "src/constants/**"',
      '- "src/utils/**"',
      '- "src/openapi/**"',
      '- "scripts/build-aot.ts"',
      '- "scripts/embedded-assets-plugin.ts"',
      '- "scripts/check-aot.ts"',
      '- "package.json"',
      '- "bun.lock"',
      '- ".bun-version"',
      '- ".github/workflows/aot.yml"',
    ]) {
      expect(content).toContain(requiredPath);
    }

    // Every `uses:` action must be pinned to a full 40-char lowercase commit SHA
    const usesLines = [...content.matchAll(/uses:\s*([^\s#]+)/g)].map((match) => match[1] ?? '');
    expect(usesLines.length).toBeGreaterThanOrEqual(4);
    for (const actionRef of usesLines) {
      expect(actionRef).toMatch(/^[^@]+@[0-9a-f]{40}$/);
    }

    // Explicit job timeout, build + check:aot + guarded temp-dir check + artifact upload
    expect(content).toMatch(/timeout-minutes:\s*\d+/);
    expect(content).toContain('bun run build:lib');
    expect(content).toContain('bun run check:aot');
    expect(content).toContain('id: snapshot-temp-dirs');
    expect(content).toContain("if: ${{ !cancelled() && steps.snapshot-temp-dirs.outcome == 'success' }}");
    expect(content).toContain('if: ${{ !cancelled() }}');
    expect(content).toContain('actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02');
  });
});
