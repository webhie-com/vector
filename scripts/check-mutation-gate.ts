import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Mutation testing gate (VEC-127).
 *
 *   bun run scripts/check-mutation-gate.ts [--report <path>] [--baseline <path>] [--tolerance <n>] [--list-all-survivors]
 *   bun run scripts/check-mutation-gate.ts --changed-lines [--report <path>] [--ranges <spec,...>]
 *
 * Modes:
 * - Default (baseline ratchet / nightly): compares every critical module from
 *   `tests/critical-modules.yaml` against `tests/mutation-baseline.json`, failing if any module
 *   drops more than `tolerance` (default 1.0) percentage points below its baseline or below its
 *   raised `target` floor (e.g. 85%). Lists survivors as `file:line`, mutator, and replacement.
 * - `--changed-lines` (PR check): fails if ANY unsuppressed `Survived` or `NoCoverage` mutant
 *   appears in the mutated changed lines, listing each as `file:line`, mutator, and replacement.
 */

export const DEFAULT_REPORT_PATH = 'reports/mutation/mutation.json';
export const DEFAULT_BASELINE_PATH = 'tests/mutation-baseline.json';
export const DEFAULT_TOLERANCE = 1.0;

export type MutantStatus =
  | 'Killed'
  | 'Survived'
  | 'NoCoverage'
  | 'Timeout'
  | 'CompileError'
  | 'RuntimeError'
  | 'Ignored'
  | 'Pending';

export interface Position {
  line: number;
  column: number;
}

export interface MutantLocation {
  start: Position;
  end: Position;
}

export interface MutantRecord {
  id: string;
  mutatorName: string;
  replacement?: string;
  status: MutantStatus;
  statusReason?: string;
  static?: boolean;
  coveredBy?: string[];
  killedBy?: string[];
  testsCompleted?: number;
  location: MutantLocation;
}

export interface FileReport {
  language?: string;
  source?: string;
  mutants: MutantRecord[];
}

export interface TestEntry {
  id: string;
  name: string;
  location?: { start?: Position; end?: Position };
}

export interface TestFileReport {
  tests: TestEntry[];
  source?: string;
}

export interface MutationReport {
  schemaVersion?: string;
  thresholds?: Record<string, unknown>;
  files: Record<string, FileReport>;
  testFiles?: Record<string, TestFileReport>;
  projectRoot?: string;
  config?: Record<string, unknown>;
  framework?: Record<string, unknown>;
}

export interface BaselineModuleEntry {
  score: number;
  target?: number;
}

export interface MutationBaseline {
  tolerance?: number;
  modules: Record<string, BaselineModuleEntry>;
}

export interface LineRange {
  /** 1-indexed inclusive start line */
  start: number;
  /** 1-indexed inclusive end line */
  end: number;
}

export interface SurvivorInfo {
  file: string;
  line: number;
  column: number;
  mutatorName: string;
  replacement: string;
  status: 'Survived' | 'NoCoverage';
}

export interface ModuleScoreSummary {
  file: string;
  score: number;
  killed: number;
  timeout: number;
  survived: number;
  noCoverage: number;
  compileError: number;
  runtimeError: number;
  ignored: number;
  pending: number;
  detected: number;
  undetected: number;
  totalValid: number;
  survivors: SurvivorInfo[];
}

export interface BaselineGateResult {
  passed: boolean;
  tolerance: number;
  failures: string[];
  notes: string[];
  failingModules: Set<string>;
  summaries: ModuleScoreSummary[];
}

export interface ChangedLinesGateResult {
  passed: boolean;
  failures: string[];
  summaries: ModuleScoreSummary[];
  survivors: SurvivorInfo[];
}

export interface TimeoutRecheckStats {
  checked: number;
  updated: number;
  confirmedTimeouts: number;
  becameKilled: number;
  becameSurvived: number;
  other: number;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Returns a shallow copy of a mutation/incremental report keeping only `allowedFiles` in `files`
 * (while preserving `testFiles` and metadata).
 */
export function filterReportToFiles(report: MutationReport, allowedFiles: Set<string>): MutationReport {
  const normalizedAllowed = new Set([...allowedFiles].map(normalizeRepoPath));
  const files: Record<string, FileReport> = {};
  for (const [rawFile, data] of Object.entries(report.files)) {
    const file = normalizeRepoPath(rawFile);
    if (normalizedAllowed.has(file)) {
      files[file] = data;
    }
  }
  return {
    ...report,
    files,
  };
}

/**
 * Loads and expands the `critical:` globs from `tests/critical-modules.yaml`.
 */
export function loadCriticalModules(rootDir: string = process.cwd()): string[] {
  const yamlPath = resolve(rootDir, 'tests/critical-modules.yaml');
  const parsed = Bun.YAML.parse(readFileSync(yamlPath, 'utf8'));
  if (!isRecord(parsed) || !Array.isArray(parsed.critical)) {
    throw new Error('tests/critical-modules.yaml must define a `critical` list');
  }

  const files = new Set<string>();
  for (const entry of parsed.critical) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error('tests/critical-modules.yaml `critical` entries must be non-empty strings');
    }
    const pattern = entry.endsWith('/**') ? `${entry}/*.ts` : entry;
    for (const matched of new Bun.Glob(pattern).scanSync(rootDir)) {
      const normalized = normalizeRepoPath(matched);
      if (normalized.endsWith('.ts') && !normalized.endsWith('.d.ts')) {
        files.add(normalized);
      }
    }
  }

  return [...files].sort((a, b) => a.localeCompare(b));
}

export function parseBaseline(raw: unknown): MutationBaseline {
  if (!isRecord(raw)) {
    throw new Error('mutation-baseline.json must be a JSON object');
  }
  if (!isRecord(raw.modules)) {
    throw new Error('mutation-baseline.json must contain a `modules` object');
  }

  let tolerance: number | undefined;
  if (raw.tolerance !== undefined) {
    if (typeof raw.tolerance !== 'number' || !Number.isFinite(raw.tolerance) || raw.tolerance < 0) {
      throw new Error('mutation-baseline.json `tolerance` must be a non-negative finite number');
    }
    tolerance = raw.tolerance;
  }

  const modules: Record<string, BaselineModuleEntry> = {};
  for (const [rawFile, value] of Object.entries(raw.modules)) {
    const file = normalizeRepoPath(rawFile);
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < 0 || value > 100) {
        throw new Error(`mutation-baseline.json: invalid score for ${file}`);
      }
      modules[file] = { score: value };
      continue;
    }
    if (!isRecord(value) || typeof value.score !== 'number' || !Number.isFinite(value.score)) {
      throw new Error(`mutation-baseline.json: entry for ${file} must have a numeric \`score\``);
    }
    if (value.score < 0 || value.score > 100) {
      throw new Error(`mutation-baseline.json: score for ${file} must be between 0 and 100`);
    }
    const entry: BaselineModuleEntry = { score: value.score };
    if (value.target !== undefined) {
      if (
        typeof value.target !== 'number' ||
        !Number.isFinite(value.target) ||
        value.target < 0 ||
        value.target > 100
      ) {
        throw new Error(`mutation-baseline.json: target for ${file} must be between 0 and 100`);
      }
      entry.target = value.target;
    }
    modules[file] = entry;
  }

  return tolerance === undefined ? { modules } : { tolerance, modules };
}

export function parseMutationReport(raw: unknown): MutationReport {
  if (!isRecord(raw) || !isRecord(raw.files)) {
    throw new Error('Mutation report must be a JSON object containing a `files` map');
  }
  return raw as unknown as MutationReport;
}

/**
 * Matches Stryker's instrumenter inclusion rule (`locationIncluded`): a mutant falls inside
 * a 1-indexed inclusive line range `[start, end]` when its start line is >= `start` and its
 * end line is <= `end`.
 */
export function isMutantInLineRanges(mutant: MutantRecord, ranges: LineRange[]): boolean {
  const startLine = mutant.location.start.line;
  const endLine = mutant.location.end.line;
  return ranges.some((range) => startLine >= range.start && endLine <= range.end);
}

function escapeReplacement(replacement: string): string {
  const escaped = replacement.replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
  return escaped.length > 120 ? `${escaped.slice(0, 117)}...` : escaped;
}

/**
 * Formats a surviving mutant with `file:line`, mutator name, and replacement text.
 */
export function formatSurvivor(survivor: SurvivorInfo): string {
  return `${survivor.file}:${survivor.line} [${survivor.status}] ${survivor.mutatorName} -> ${escapeReplacement(survivor.replacement)}`;
}

export function computeModuleScore(file: string, report: FileReport, ranges?: LineRange[]): ModuleScoreSummary {
  const normalizedFile = normalizeRepoPath(file);
  let killed = 0;
  let timeout = 0;
  let survived = 0;
  let noCoverage = 0;
  let compileError = 0;
  let runtimeError = 0;
  let ignored = 0;
  let pending = 0;
  const survivors: SurvivorInfo[] = [];

  for (const mutant of report.mutants) {
    if (ranges && !isMutantInLineRanges(mutant, ranges)) {
      continue;
    }
    switch (mutant.status) {
      case 'Killed':
        killed += 1;
        break;
      case 'Timeout':
        timeout += 1;
        break;
      case 'Survived':
        survived += 1;
        survivors.push({
          file: normalizedFile,
          line: mutant.location.start.line,
          column: mutant.location.start.column,
          mutatorName: mutant.mutatorName,
          replacement: mutant.replacement ?? '',
          status: 'Survived',
        });
        break;
      case 'NoCoverage':
        noCoverage += 1;
        survivors.push({
          file: normalizedFile,
          line: mutant.location.start.line,
          column: mutant.location.start.column,
          mutatorName: mutant.mutatorName,
          replacement: mutant.replacement ?? '',
          status: 'NoCoverage',
        });
        break;
      case 'CompileError':
        compileError += 1;
        break;
      case 'RuntimeError':
        runtimeError += 1;
        break;
      case 'Ignored':
        ignored += 1;
        break;
      case 'Pending':
        pending += 1;
        break;
    }
  }

  survivors.sort((a, b) => a.line - b.line || a.column - b.column || a.mutatorName.localeCompare(b.mutatorName));

  const detected = killed + timeout;
  const undetected = survived + noCoverage;
  const totalValid = detected + undetected;
  const score = totalValid === 0 ? 100 : round2((detected / totalValid) * 100);

  return {
    file: normalizedFile,
    score,
    killed,
    timeout,
    survived,
    noCoverage,
    compileError,
    runtimeError,
    ignored,
    pending,
    detected,
    undetected,
    totalValid,
    survivors,
  };
}

function normalizeReportFiles(report: MutationReport): Map<string, FileReport> {
  const map = new Map<string, FileReport>();
  for (const [file, data] of Object.entries(report.files)) {
    map.set(normalizeRepoPath(file), data);
  }
  return map;
}

/**
 * Evaluates a full mutation report against `tests/mutation-baseline.json` for all critical modules.
 * Fails when a module drops more than `tolerance` (default 1.0) points below its baseline, drops
 * below its raised `target` floor, or is missing from the report/baseline.
 */
export function evaluateBaselineGate(
  report: MutationReport,
  baseline: MutationBaseline,
  criticalFiles: string[],
  options?: { tolerance?: number }
): BaselineGateResult {
  const tolerance = options?.tolerance ?? baseline.tolerance ?? DEFAULT_TOLERANCE;
  const reportFiles = normalizeReportFiles(report);
  const criticalSet = new Set(criticalFiles.map(normalizeRepoPath));
  const failures: string[] = [];
  const notes: string[] = [];
  const failingModules = new Set<string>();
  const summaries: ModuleScoreSummary[] = [];

  for (const rawFile of [...criticalSet].sort((a, b) => a.localeCompare(b))) {
    const fileReport = reportFiles.get(rawFile);
    const baselineEntry = baseline.modules[rawFile];

    if (!fileReport) {
      failures.push(`${rawFile}: missing from mutation report`);
      failingModules.add(rawFile);
      continue;
    }

    const summary = computeModuleScore(rawFile, fileReport);
    summaries.push(summary);

    if (summary.pending > 0) {
      failures.push(`${rawFile}: ${summary.pending} Pending mutant(s) found (incomplete or truncated mutation report)`);
      failingModules.add(rawFile);
    }

    if (!baselineEntry) {
      failures.push(
        `${rawFile}: missing from tests/mutation-baseline.json (current score ${summary.score.toFixed(2)}%)`
      );
      failingModules.add(rawFile);
      continue;
    }

    const drop = round2(baselineEntry.score - summary.score);
    if (drop > tolerance) {
      failures.push(
        `${rawFile}: mutation score ${summary.score.toFixed(2)}% dropped ${drop.toFixed(2)} pts below baseline ${baselineEntry.score.toFixed(2)}% (max allowed drop: ${tolerance.toFixed(2)} pts)`
      );
      failingModules.add(rawFile);
    } else if (summary.score > baselineEntry.score) {
      const gain = round2(summary.score - baselineEntry.score);
      notes.push(
        `${rawFile}: +${gain.toFixed(2)} pts above baseline (${baselineEntry.score.toFixed(2)}% -> ${summary.score.toFixed(2)}%)`
      );
    }

    if (baselineEntry.target !== undefined && summary.score < baselineEntry.target) {
      failures.push(
        `${rawFile}: mutation score ${summary.score.toFixed(2)}% is below raised target floor ${baselineEntry.target.toFixed(2)}%`
      );
      failingModules.add(rawFile);
    }
  }

  for (const baselineFile of Object.keys(baseline.modules).sort((a, b) => a.localeCompare(b))) {
    if (!criticalSet.has(baselineFile)) {
      failures.push(
        `${baselineFile}: stale entry in tests/mutation-baseline.json (not in tests/critical-modules.yaml)`
      );
    }
  }

  return {
    passed: failures.length === 0,
    tolerance,
    failures,
    notes,
    failingModules,
    summaries,
  };
}

/**
 * Evaluates a PR changed-lines mutation report. Fails on any unsuppressed `Survived` or `NoCoverage`
 * mutant in the mutated changed lines.
 */
export function evaluateChangedLinesGate(
  report: MutationReport,
  options?: {
    changedRanges?: Map<string, LineRange[]>;
    criticalFiles?: Set<string>;
  }
): ChangedLinesGateResult {
  const reportFiles = normalizeReportFiles(report);
  const summaries: ModuleScoreSummary[] = [];
  const survivors: SurvivorInfo[] = [];
  const failures: string[] = [];

  const targetFiles = options?.changedRanges
    ? [...options.changedRanges.keys()].sort((a, b) => a.localeCompare(b))
    : [...reportFiles.keys()]
        .filter((file) => !options?.criticalFiles || options.criticalFiles.has(file))
        .sort((a, b) => a.localeCompare(b));

  for (const rawFile of targetFiles) {
    const file = normalizeRepoPath(rawFile);
    if (options?.criticalFiles && !options.criticalFiles.has(file)) {
      continue;
    }
    const fileReport = reportFiles.get(file);
    if (!fileReport) {
      // A changed range that only contains comments/types/whitespace produces 0 mutants and may be omitted.
      continue;
    }
    const ranges = options?.changedRanges?.get(file);
    const summary = computeModuleScore(file, fileReport, ranges);
    summaries.push(summary);
    if (summary.pending > 0) {
      failures.push(
        `${file}: ${summary.pending} Pending mutant(s) found in changed lines (incomplete or truncated mutation report)`
      );
    }
    for (const survivor of summary.survivors) {
      survivors.push(survivor);
      failures.push(formatSurvivor(survivor));
    }
  }

  return {
    passed: failures.length === 0,
    failures,
    summaries,
    survivors,
  };
}

function coalesceRanges(ranges: LineRange[]): LineRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: LineRange[] = [];
  for (const current of sorted) {
    const last = merged[merged.length - 1];
    if (last && current.start <= last.end + 1) {
      last.end = Math.max(last.end, current.end);
    } else {
      merged.push({ start: current.start, end: current.end });
    }
  }
  return merged;
}

/**
 * Parses `git diff -U0 --no-color` output into per-file 1-indexed inclusive changed line ranges,
 * restricted to files in `criticalFiles`. Deletion-only hunks (`+N,0`) are ignored.
 */
export function parseChangedLineRanges(diffOutput: string, criticalFiles: Set<string>): Map<string, LineRange[]> {
  const normalizedCritical = new Set([...criticalFiles].map(normalizeRepoPath));
  const byFile = new Map<string, LineRange[]>();
  let currentFile: string | undefined;
  let inHeader = true;
  let expectPlusHeader = false;

  for (const line of diffOutput.split('\n')) {
    if (line.startsWith('diff --git ')) {
      currentFile = undefined;
      inHeader = true;
      expectPlusHeader = false;
      continue;
    }

    if (inHeader) {
      if (line.startsWith('--- ')) {
        expectPlusHeader = true;
        continue;
      }
      if (expectPlusHeader && line.startsWith('+++ ')) {
        const target = line.slice(4).trim();
        expectPlusHeader = false;
        if (target === '/dev/null') {
          currentFile = undefined;
          continue;
        }
        const stripped = normalizeRepoPath(target.startsWith('b/') ? target.slice(2) : target);
        currentFile = normalizedCritical.has(stripped) ? stripped : undefined;
        continue;
      }
    }

    if (!line.startsWith('@@ ')) {
      continue;
    }

    inHeader = false;
    expectPlusHeader = false;
    if (!currentFile) {
      continue;
    }

    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk?.[1]) {
      continue;
    }

    const start = Number.parseInt(hunk[1], 10);
    const count = hunk[2] !== undefined ? Number.parseInt(hunk[2], 10) : 1;
    if (count <= 0) {
      continue;
    }
    const end = start + count - 1;
    const list = byFile.get(currentFile) ?? [];
    list.push({ start, end });
    byFile.set(currentFile, list);
  }

  const result = new Map<string, LineRange[]>();
  for (const file of [...byFile.keys()].sort((a, b) => a.localeCompare(b))) {
    const merged = coalesceRanges(byFile.get(file) ?? []);
    if (merged.length > 0) {
      result.set(file, merged);
    }
  }
  return result;
}

/**
 * Converts per-file changed line ranges into Stryker `--mutate` specs (`path:startLine-endLine`).
 */
export function formatMutateSpecs(rangesByFile: Map<string, LineRange[]>): string[] {
  const specs: string[] = [];
  for (const file of [...rangesByFile.keys()].sort((a, b) => a.localeCompare(b))) {
    for (const range of rangesByFile.get(file) ?? []) {
      specs.push(`${file}:${range.start}-${range.end}`);
    }
  }
  return specs;
}

/**
 * Parses Stryker `--mutate` line-range specs (`path:startLine-endLine`) back into a per-file map.
 */
export function parseMutateSpecs(specs: string[]): Map<string, LineRange[]> {
  const byFile = new Map<string, LineRange[]>();
  for (const rawSpec of specs) {
    const spec = rawSpec.trim();
    if (spec === '') continue;
    const match = /^(.+):(\d+)-(\d+)$/.exec(spec);
    if (!match?.[1] || !match[2] || !match[3]) {
      throw new Error(`Invalid mutate line range spec "${spec}" (expected path:startLine-endLine)`);
    }
    const file = normalizeRepoPath(match[1]);
    const start = Number.parseInt(match[2], 10);
    const end = Number.parseInt(match[3], 10);
    if (start < 1 || end < start) {
      throw new Error(`Invalid line range in spec "${spec}"`);
    }
    const list = byFile.get(file) ?? [];
    list.push({ start, end });
    byFile.set(file, list);
  }
  for (const [file, list] of byFile.entries()) {
    byFile.set(file, coalesceRanges(list));
  }
  return byFile;
}

function mutantSignature(mutant: MutantRecord): string {
  const { start, end } = mutant.location;
  return `${mutant.mutatorName}|${mutant.replacement ?? ''}|${start.line}:${start.column}-${end.line}:${end.column}`;
}

function buildTestIdLookup(report: MutationReport): Map<string, string> {
  const idToKey = new Map<string, string>();
  for (const [testFile, data] of Object.entries(report.testFiles ?? {})) {
    const normFile = normalizeRepoPath(testFile);
    for (const test of data.tests) {
      idToKey.set(test.id, `${normFile}\0${test.name}`);
    }
  }
  return idToKey;
}

/**
 * Merges multiple sharded Stryker `mutation.json` or `stryker-incremental.json` reports into one
 * combined report, remapping `testFiles` IDs consistently across shards.
 */
export function mergeMutationReports(reports: MutationReport[]): MutationReport {
  if (reports.length === 0) {
    throw new Error('mergeMutationReports requires at least one report');
  }
  const first = reports[0] as MutationReport;
  const mergedFiles: Record<string, FileReport> = {};
  const mergedTestFiles: Record<string, TestFileReport> = {};
  const keyToNewTestId = new Map<string, string>();
  let nextTestId = 0;
  let nextMutantId = 0;

  for (const report of reports) {
    const localIdToMergedId = new Map<string, string>();

    for (const [rawTestFile, testFileData] of Object.entries(report.testFiles ?? {})) {
      const testFile = normalizeRepoPath(rawTestFile);
      let targetTestFile = mergedTestFiles[testFile];
      if (!targetTestFile) {
        targetTestFile = { tests: [], ...(testFileData.source !== undefined ? { source: testFileData.source } : {}) };
        mergedTestFiles[testFile] = targetTestFile;
      }

      for (const test of testFileData.tests) {
        const key = `${testFile}\0${test.name}`;
        let mergedId = keyToNewTestId.get(key);
        if (mergedId === undefined) {
          mergedId = String(nextTestId);
          nextTestId += 1;
          keyToNewTestId.set(key, mergedId);
          targetTestFile.tests.push({
            ...test,
            id: mergedId,
          });
        }
        localIdToMergedId.set(test.id, mergedId);
      }
    }

    const remapIds = (ids: string[] | undefined): string[] | undefined => {
      if (!ids) return undefined;
      return ids.map((id) => localIdToMergedId.get(id) ?? id);
    };

    for (const [rawFile, fileData] of Object.entries(report.files)) {
      const file = normalizeRepoPath(rawFile);
      const remappedMutants = fileData.mutants.map((mutant) => {
        const id = String(nextMutantId);
        nextMutantId += 1;
        return {
          ...mutant,
          id,
          ...(mutant.coveredBy ? { coveredBy: remapIds(mutant.coveredBy) } : {}),
          ...(mutant.killedBy ? { killedBy: remapIds(mutant.killedBy) } : {}),
        };
      });

      const existing = mergedFiles[file];
      if (!existing) {
        mergedFiles[file] = {
          ...fileData,
          mutants: remappedMutants,
        };
      } else {
        // Deduplicate by mutant signature if the same file appeared in multiple reports, preferring newer entry.
        const bySig = new Map<string, MutantRecord>();
        for (const m of existing.mutants) {
          bySig.set(mutantSignature(m), m);
        }
        for (const m of remappedMutants) {
          bySig.set(mutantSignature(m), m);
        }
        existing.mutants = [...bySig.values()];
      }
    }
  }

  const sortedFiles: Record<string, FileReport> = {};
  for (const file of Object.keys(mergedFiles).sort((a, b) => a.localeCompare(b))) {
    sortedFiles[file] = mergedFiles[file] as FileReport;
  }

  const sortedTestFiles: Record<string, TestFileReport> = {};
  for (const testFile of Object.keys(mergedTestFiles).sort((a, b) => a.localeCompare(b))) {
    sortedTestFiles[testFile] = mergedTestFiles[testFile] as TestFileReport;
  }

  return {
    ...(first.schemaVersion !== undefined ? { schemaVersion: first.schemaVersion } : {}),
    ...(first.thresholds !== undefined ? { thresholds: first.thresholds } : {}),
    files: sortedFiles,
    ...(Object.keys(sortedTestFiles).length > 0 ? { testFiles: sortedTestFiles } : {}),
    ...(first.projectRoot !== undefined ? { projectRoot: first.projectRoot } : {}),
    ...(first.config !== undefined ? { config: first.config } : {}),
    ...(first.framework !== undefined ? { framework: first.framework } : {}),
  };
}

/**
 * Updates `Timeout` mutants in `baseReport` in-place using results from a low-concurrency
 * recheck run (`recheckReport`).
 */
export function applyTimeoutRecheckResults(
  baseReport: MutationReport,
  recheckReport: MutationReport
): TimeoutRecheckStats {
  const stats: TimeoutRecheckStats = {
    checked: 0,
    updated: 0,
    confirmedTimeouts: 0,
    becameKilled: 0,
    becameSurvived: 0,
    other: 0,
  };

  const recheckFiles = normalizeReportFiles(recheckReport);
  const recheckTestKeyById = buildTestIdLookup(recheckReport);
  const baseTestIdByKey = new Map<string, string>();
  for (const [id, key] of buildTestIdLookup(baseReport).entries()) {
    baseTestIdByKey.set(key, id);
  }

  for (const [rawFile, fileData] of Object.entries(baseReport.files)) {
    const file = normalizeRepoPath(rawFile);
    const recheckFile = recheckFiles.get(file);
    if (!recheckFile) continue;

    const recheckBySig = new Map<string, MutantRecord>();
    for (const candidate of recheckFile.mutants) {
      recheckBySig.set(mutantSignature(candidate), candidate);
    }

    for (const mutant of fileData.mutants) {
      if (mutant.status !== 'Timeout' || isHitLimitTimeout(mutant)) continue;
      stats.checked += 1;
      const rechecked = recheckBySig.get(mutantSignature(mutant));
      if (!rechecked) continue;

      stats.updated += 1;
      mutant.status = rechecked.status;
      if (rechecked.statusReason !== undefined) {
        mutant.statusReason = rechecked.statusReason;
      } else {
        delete mutant.statusReason;
      }
      if (rechecked.testsCompleted !== undefined) {
        mutant.testsCompleted = rechecked.testsCompleted;
      }
      if (rechecked.killedBy) {
        const mappedKilledBy: string[] = [];
        for (const id of rechecked.killedBy) {
          const key = recheckTestKeyById.get(id);
          const baseId = key ? baseTestIdByKey.get(key) : undefined;
          if (baseId !== undefined) {
            mappedKilledBy.push(baseId);
          }
        }
        if (mappedKilledBy.length > 0) {
          mutant.killedBy = mappedKilledBy;
        }
      }

      if (rechecked.status === 'Timeout') {
        stats.confirmedTimeouts += 1;
      } else if (rechecked.status === 'Killed') {
        stats.becameKilled += 1;
      } else if (rechecked.status === 'Survived' || rechecked.status === 'NoCoverage') {
        stats.becameSurvived += 1;
      } else {
        stats.other += 1;
      }
    }
  }

  return stats;
}

export function isHitLimitTimeout(mutant: MutantRecord): boolean {
  return (
    mutant.status === 'Timeout' && typeof mutant.statusReason === 'string' && mutant.statusReason.includes('Hit limit')
  );
}

/**
 * Extracts `file:startLine-endLine` mutate specs for `Timeout` mutants in a report.
 * By default skips deterministic `Hit limit` infinite-loop timeouts (which cannot be caused by CPU
 * contention) and returns only wall-clock timeouts that may be load-sensitive.
 */
export function collectTimeoutMutateSpecs(
  report: MutationReport,
  filterRanges?: Map<string, LineRange[]>,
  options?: { includeHitLimit?: boolean }
): string[] {
  const includeHitLimit = options?.includeHitLimit ?? false;
  const rangesByFile = new Map<string, LineRange[]>();
  for (const [rawFile, fileData] of Object.entries(report.files)) {
    const file = normalizeRepoPath(rawFile);
    const allowedRanges = filterRanges?.get(file);
    if (filterRanges && !allowedRanges) {
      continue;
    }
    for (const mutant of fileData.mutants) {
      if (mutant.status !== 'Timeout') continue;
      if (!includeHitLimit && isHitLimitTimeout(mutant)) continue;
      if (allowedRanges && !isMutantInLineRanges(mutant, allowedRanges)) continue;
      const list = rangesByFile.get(file) ?? [];
      list.push({ start: mutant.location.start.line, end: mutant.location.end.line });
      rangesByFile.set(file, list);
    }
  }
  for (const [file, list] of rangesByFile.entries()) {
    rangesByFile.set(file, coalesceRanges(list));
  }
  return formatMutateSpecs(rangesByFile);
}

/**
 * Builds a clean sorted `MutationBaseline` from a full report, preserving any existing `target` floors.
 */
export function buildBaselineFromReport(
  report: MutationReport,
  criticalFiles: string[],
  existing?: MutationBaseline
): MutationBaseline {
  const reportFiles = normalizeReportFiles(report);
  const modules: Record<string, BaselineModuleEntry> = {};

  for (const rawFile of [...criticalFiles].map(normalizeRepoPath).sort((a, b) => a.localeCompare(b))) {
    const fileReport = reportFiles.get(rawFile);
    if (!fileReport) {
      throw new Error(`Cannot build baseline: ${rawFile} is missing from mutation report`);
    }
    const summary = computeModuleScore(rawFile, fileReport);
    const prev = existing?.modules[rawFile];
    modules[rawFile] =
      prev?.target !== undefined ? { score: summary.score, target: prev.target } : { score: summary.score };
  }

  return {
    tolerance: existing?.tolerance ?? DEFAULT_TOLERANCE,
    modules,
  };
}

/**
 * Deterministically partitions weighted modules across `totalShards` using longest-processing-time
 * greedy balancing so CI shards complete in roughly equal wall-clock time.
 */
export function partitionModulesIntoShards(
  items: Array<{ file: string; weight: number }>,
  totalShards: number
): string[][] {
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new Error(`totalShards must be a positive integer, got ${totalShards}`);
  }
  const shards: Array<{ load: number; files: string[] }> = Array.from({ length: totalShards }, () => ({
    load: 0,
    files: [],
  }));

  const sorted = [...items].sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));
  for (const item of sorted) {
    let lightest = shards[0] as { load: number; files: string[] };
    for (const candidate of shards) {
      if (candidate.load < lightest.load) {
        lightest = candidate;
      }
    }
    lightest.files.push(normalizeRepoPath(item.file));
    lightest.load += Math.max(1, item.weight);
  }

  return shards.map((shard) => shard.files.sort((a, b) => a.localeCompare(b)));
}

function formatScoreTable(summaries: ModuleScoreSummary[], baseline?: MutationBaseline): string {
  const header =
    'Module'.padEnd(36) +
    'Score'.padStart(9) +
    (baseline ? 'Baseline'.padStart(10) + 'Delta'.padStart(9) : '') +
    'Killed'.padStart(8) +
    'Timeout'.padStart(9) +
    'Survived'.padStart(10) +
    'NoCov'.padStart(7);
  const sep = '-'.repeat(header.length);
  const lines = [header, sep];

  for (const s of summaries) {
    const baseEntry = baseline?.modules[s.file];
    const baseCols = baseline
      ? (baseEntry ? `${baseEntry.score.toFixed(2)}%` : 'n/a').padStart(10) +
        (baseEntry
          ? `${s.score - baseEntry.score >= 0 ? '+' : ''}${(s.score - baseEntry.score).toFixed(2)}`.padStart(9)
          : 'n/a'.padStart(9))
      : '';
    lines.push(
      s.file.padEnd(36) +
        `${s.score.toFixed(2)}%`.padStart(9) +
        baseCols +
        String(s.killed).padStart(8) +
        String(s.timeout).padStart(9) +
        String(s.survived).padStart(10) +
        String(s.noCoverage).padStart(7)
    );
  }
  return lines.join('\n');
}

interface CliArgs {
  reportPath: string;
  baselinePath: string;
  changedLines: boolean;
  rangesSpec?: string;
  tolerance?: number;
  listAllSurvivors: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  let reportPath = DEFAULT_REPORT_PATH;
  let baselinePath = DEFAULT_BASELINE_PATH;
  let changedLines = false;
  let rangesSpec: string | undefined;
  let tolerance: number | undefined;
  let listAllSurvivors = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--changed-lines' || arg === '--fail-on-survivor') {
      changedLines = true;
    } else if (arg === '--list-all-survivors') {
      listAllSurvivors = true;
    } else if (arg === '--report' && i + 1 < argv.length) {
      reportPath = argv[++i] as string;
    } else if (arg.startsWith('--report=')) {
      reportPath = arg.slice('--report='.length);
    } else if (arg === '--baseline' && i + 1 < argv.length) {
      baselinePath = argv[++i] as string;
    } else if (arg.startsWith('--baseline=')) {
      baselinePath = arg.slice('--baseline='.length);
    } else if (arg === '--ranges' && i + 1 < argv.length) {
      rangesSpec = argv[++i] as string;
    } else if (arg.startsWith('--ranges=')) {
      rangesSpec = arg.slice('--ranges='.length);
    } else if (arg === '--tolerance' && i + 1 < argv.length) {
      tolerance = Number(argv[++i]);
    } else if (arg.startsWith('--tolerance=')) {
      tolerance = Number(arg.slice('--tolerance='.length));
    } else if (!arg.startsWith('-')) {
      reportPath = arg;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  if (tolerance !== undefined && (!Number.isFinite(tolerance) || tolerance < 0)) {
    throw new Error(`Invalid --tolerance value: ${tolerance}`);
  }

  return { reportPath, baselinePath, changedLines, rangesSpec, tolerance, listAllSurvivors };
}

export function runCli(argv: string[], rootDir: string = process.cwd()): number {
  const args = parseCliArgs(argv);
  const report = parseMutationReport(JSON.parse(readFileSync(resolve(rootDir, args.reportPath), 'utf8')));
  const criticalFiles = loadCriticalModules(rootDir);

  if (args.changedLines) {
    const changedRanges = args.rangesSpec ? parseMutateSpecs(args.rangesSpec.split(',')) : undefined;
    const result = evaluateChangedLinesGate(report, {
      changedRanges,
      criticalFiles: new Set(criticalFiles),
    });

    if (result.summaries.length > 0) {
      console.log(formatScoreTable(result.summaries));
    } else {
      console.log('No mutants generated in the changed lines of critical modules.');
    }

    if (!result.passed) {
      console.error(`\nMutation gate FAILED: ${result.survivors.length} unsuppressed survivor(s) in changed lines:`);
      for (const failure of result.failures) {
        console.error(`  - ${failure}`);
      }
      return 1;
    }

    console.log('\nMutation gate PASSED (changed lines: 0 unsuppressed survivors).');
    return 0;
  }

  const baseline = parseBaseline(JSON.parse(readFileSync(resolve(rootDir, args.baselinePath), 'utf8')));
  const result = evaluateBaselineGate(report, baseline, criticalFiles, { tolerance: args.tolerance });

  console.log(formatScoreTable(result.summaries, baseline));

  if (result.notes.length > 0) {
    console.log('\nAbove baseline:');
    for (const note of result.notes) {
      console.log(`  + ${note}`);
    }
  }

  const summariesWithSurvivors = result.summaries.filter(
    (s) => s.survivors.length > 0 && (args.listAllSurvivors || result.failingModules.has(s.file))
  );
  if (summariesWithSurvivors.length > 0) {
    console.log('\nSurviving mutants:');
    for (const summary of summariesWithSurvivors) {
      for (const survivor of summary.survivors) {
        console.log(`  - ${formatSurvivor(survivor)}`);
      }
    }
  }

  if (!result.passed) {
    console.error(`\nMutation gate FAILED (${result.failures.length} issue(s)):`);
    for (const failure of result.failures) {
      console.error(`  - ${failure}`);
    }
    return 1;
  }

  console.log(
    `\nMutation gate PASSED (${result.summaries.length} critical modules within ${result.tolerance.toFixed(2)} pt tolerance).`
  );
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(runCli(process.argv.slice(2)));
  } catch (error) {
    console.error(`check-mutation-gate: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
