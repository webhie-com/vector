import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

/**
 * Risk-based coverage gate (VEC-113, epic VEC-109).
 *
 *   bun run scripts/coverage-gate.ts <layer> [--update-baseline] [--runs=N]
 *
 * Reads coverage/<layer>/lcov.info plus three reviewed files:
 * - tests/critical-modules.yaml: risk tiers, per-layer targets and the mode of each tier
 *   (`ratchet`: no per-file or tier decrease from the baseline; `target`: tier at or above
 *   its target, and still no per-file decrease, except the files its `pending` globs list,
 *   which only keep the per-file ratchet and so must have a baseline floor; `off`: reported only).
 * - tests/coverage-exclusions.yaml: reasoned line, function or whole-file exclusions; stale ones fail.
 * - tests/coverage-baseline.json: the per-file and tier floor, rewritten by `--update-baseline`.
 *
 * Without `--runs`, the gate reads the existing lcov once. `--runs=N` (N >= 1) first runs
 * `bun run test:coverage:<layer>` and gates the result, N times; with `--update-baseline` it
 * writes the lowest value seen per file and tier, so one lucky run of a nondeterministic
 * path never raises the floor.
 *
 * Bun's lcov has DA (line) records and FNF/FNH (function) counts only, so lines and
 * functions are the two gated metrics. Only `src/**` records are read.
 */

export const TIERS = ['critical', 'runtime', 'build', 'experimental'] as const;
export const METRICS = ['lines', 'functions'] as const;
export const MODES = ['ratchet', 'target', 'off'] as const;

export type Tier = (typeof TIERS)[number];
export type Metric = (typeof METRICS)[number];
export type Mode = (typeof MODES)[number];

export interface FileCoverage {
  /** line number -> hit count, from DA records */
  lines: Map<number, number>;
  functionsFound: number;
  functionsHit: number;
}
export type Coverage = Map<string, FileCoverage>;

export interface TierGate {
  mode: Mode;
  lines?: number;
  functions?: number;
  /**
   * Target mode only: globs of the tier's files whose layer ticket is not Done yet. They are
   * left out of the tier's target and keep the per-file ratchet.
   */
  pending?: string[];
}
export interface GateConfig {
  /** Tier globs in precedence order; files matching none are `runtime`. */
  globs: Record<Exclude<Tier, 'runtime'>, string[]>;
  layers: Record<string, Record<Tier, TierGate>>;
}

export interface Exclusion {
  index: number;
  file: string;
  /** Line numbers, or `'all'` for the whole file. */
  lines?: number[] | 'all';
  function?: string;
  reason: string;
  layers: string[];
}

/** An exclusion resolved to the concrete lines (and function count) it removes. */
export interface ResolvedExclusion {
  exclusion: Exclusion;
  lines: number[];
  /** Lines that must all be unhit; a hit means the exclusion is stale. */
  mustBeUnhit: number[];
  functions: number;
}

export type Percentages = Partial<Record<Metric, number>>;
export interface LayerBaseline {
  tiers: Partial<Record<Tier, Percentages>>;
  files: Record<string, Percentages>;
}
export type Baseline = Record<string, LayerBaseline>;

export interface TierSummary {
  tier: Tier;
  gate: TierGate;
  /** Files measured in `current`: in target mode, the tier's files that are not pending. */
  files: number;
  /** Pending files of a target tier, gated by the per-file ratchet only. */
  pending: number;
  current: Record<Metric, number>;
  baseline?: Percentages;
}

export interface GateResult {
  failures: string[];
  notes: string[];
  tiers: TierSummary[];
  /** Current numbers of every gated tier and its files: what `--update-baseline` writes. */
  snapshot: LayerBaseline;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const percent = (hit: number, found: number): number => (found === 0 ? 100 : round2((hit / found) * 100));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const label = (e: Exclusion): string => `exclusion #${e.index + 1} (${e.file || '<no file>'})`;

/** Parses Bun's lcov output into per-file coverage, keeping repo-relative `src/**` records only. */
export function parseLcov(text: string, root: string = process.cwd()): Coverage {
  const coverage: Coverage = new Map();
  let current: FileCoverage | undefined;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('SF:')) {
      let file = line.slice(3).replace(/\\/g, '/');
      if (isAbsolute(file)) file = relative(root, file).split(sep).join('/');
      current = file.startsWith('src/') ? { lines: new Map(), functionsFound: 0, functionsHit: 0 } : undefined;
      if (current) coverage.set(file, current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('DA:')) {
      const [lineNo, hits] = line.slice(3).split(',').map(Number);
      if (Number.isInteger(lineNo) && Number.isFinite(hits)) {
        current.lines.set(lineNo as number, (current.lines.get(lineNo as number) ?? 0) + (hits as number));
      }
    } else if (line.startsWith('FNF:')) {
      current.functionsFound = Number(line.slice(4)) || 0;
    } else if (line.startsWith('FNH:')) {
      current.functionsHit = Number(line.slice(4)) || 0;
    } else if (line === 'end_of_record') {
      current = undefined;
    }
  }
  return coverage;
}

function stringList(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.trim() === '')) {
    throw new Error(`${where} must be a list of non-empty strings`);
  }
  return value as string[];
}

/** Validates the parsed tests/critical-modules.yaml. Missing tiers in a layer default to `off`. */
export function parseGateConfig(raw: unknown): GateConfig {
  if (!isRecord(raw)) throw new Error('critical-modules.yaml must be a mapping');
  const globs = {
    critical: stringList(raw.critical, 'critical'),
    experimental: stringList(raw.experimental ?? [], 'experimental'),
    build: stringList(raw.build ?? [], 'build'),
  };
  if (!isRecord(raw.layers)) throw new Error('layers must be a mapping of layer -> tier -> gate');
  const layers: GateConfig['layers'] = {};
  for (const [layer, tiers] of Object.entries(raw.layers)) {
    const where = `layers.${layer}`;
    if (tiers !== null && !isRecord(tiers)) throw new Error(`${where} must be a mapping of tier -> gate`);
    for (const tier of Object.keys(tiers ?? {})) {
      if (!(TIERS as readonly string[]).includes(tier)) throw new Error(`${where}: unknown tier "${tier}"`);
    }
    const parsed = {} as Record<Tier, TierGate>;
    for (const tier of TIERS) {
      const gate = tiers?.[tier] ?? { mode: 'off' };
      if (!isRecord(gate) || !(MODES as readonly unknown[]).includes(gate.mode)) {
        throw new Error(`${where}.${tier}.mode must be one of ${MODES.join(', ')}`);
      }
      const result: TierGate = { mode: gate.mode as Mode };
      for (const metric of METRICS) {
        const target = gate[metric];
        if (target === undefined) continue;
        if (typeof target !== 'number' || !(target >= 0 && target <= 100)) {
          throw new Error(`${where}.${tier}.${metric} must be a percentage between 0 and 100`);
        }
        result[metric] = target;
      }
      if (result.mode !== 'off' && gatedMetrics(result).length === 0) {
        throw new Error(`${where}.${tier} is ${result.mode} but has no lines/functions target`);
      }
      if (gate.pending !== undefined) {
        if (result.mode !== 'target') throw new Error(`${where}.${tier}.pending only applies to target mode`);
        result.pending = stringList(gate.pending, `${where}.${tier}.pending`);
      }
      parsed[tier] = result;
    }
    layers[layer] = parsed;
  }
  return { globs, layers };
}

/** Metrics a tier gates: those with a target (Integration has a lines target only). */
export function gatedMetrics(gate: TierGate): Metric[] {
  return METRICS.filter((metric) => gate[metric] !== undefined);
}

/** Critical globs first, then experimental, then build; everything else is runtime. */
export function tierOf(file: string, config: GateConfig): Tier {
  for (const tier of ['critical', 'experimental', 'build'] as const) {
    if (config.globs[tier].some((pattern) => new Bun.Glob(pattern).match(file))) return tier;
  }
  return 'runtime';
}

/** Tier globs that match no source file: a typo would silently drop a module from its tier. */
export function unmatchedGlobs(config: GateConfig, srcFiles: string[]): string[] {
  return Object.entries(config.globs).flatMap(([tier, patterns]) =>
    patterns
      .filter((pattern) => !srcFiles.some((file) => new Bun.Glob(pattern).match(file)))
      .map((pattern) => `${tier}: "${pattern}" matches no file under src/`)
  );
}

function parseLineSpec(value: unknown): number[] | undefined {
  const parts = Array.isArray(value) ? value : [value];
  const lines: number[] = [];
  for (const part of parts) {
    const match = typeof part === 'number' ? [String(part), String(part)] : /^(\d+)(?:-(\d+))?$/.exec(String(part));
    const start = Number(match?.[1]);
    const end = Number(match?.[2] ?? start);
    if (!match || !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return undefined;
    for (let line = start; line <= end; line += 1) lines.push(line);
  }
  return lines.length > 0 ? lines : undefined;
}

/**
 * Validates tests/coverage-exclusions.yaml. Each entry needs `file`, exactly one of
 * `lines` (numbers and/or "start-end" ranges, or `all` for the whole file) or `function`,
 * and a non-empty `reason`.
 * `layers` defaults to every layer with at least one gated tier.
 */
export function parseExclusions(raw: unknown, config: GateConfig): { exclusions: Exclusion[]; errors: string[] } {
  if (!isRecord(raw) || !Array.isArray(raw.exclusions)) {
    return { exclusions: [], errors: ['tests/coverage-exclusions.yaml must be a mapping with an `exclusions:` list'] };
  }
  const entries: unknown[] = raw.exclusions;
  const knownLayers = Object.keys(config.layers);
  const gatedLayers = knownLayers.filter((layer) => TIERS.some((tier) => config.layers[layer]?.[tier].mode !== 'off'));
  const exclusions: Exclusion[] = [];
  const errors: string[] = [];
  entries.forEach((entry, index) => {
    const e = isRecord(entry) ? entry : {};
    const exclusion: Exclusion = {
      index,
      file: typeof e.file === 'string' ? e.file.trim() : '',
      reason: typeof e.reason === 'string' ? e.reason.trim() : '',
      layers: e.layers === undefined ? gatedLayers : Array.isArray(e.layers) ? e.layers.map(String) : [],
    };
    const problems: string[] = [];
    if (!exclusion.file) problems.push('needs a `file`');
    if (!exclusion.reason) problems.push('needs a non-empty `reason`');
    if ((e.lines === undefined) === (e.function === undefined)) {
      problems.push('needs exactly one of `lines` or `function`');
    } else if (e.lines !== undefined) {
      exclusion.lines = e.lines === 'all' ? 'all' : parseLineSpec(e.lines);
      if (!exclusion.lines) problems.push('`lines` must be line numbers, "start-end" ranges or `all`');
    } else if (typeof e.function === 'string' && e.function.trim()) {
      exclusion.function = e.function.trim();
    } else {
      problems.push('`function` must be a function or `Class.method` name');
    }
    const unknown = exclusion.layers.filter((layer) => !knownLayers.includes(layer));
    if (unknown.length > 0 || exclusion.layers.length === 0) {
      problems.push(`\`layers\` must list known layers (${knownLayers.join(', ')})`);
    }
    if (problems.length > 0) errors.push(`${label(exclusion)}: ${problems.join('; ')}`);
    else exclusions.push(exclusion);
  });
  return { exclusions, errors };
}

/**
 * Finds the line range of a named function, method, accessor or function-valued
 * variable/property (`name` or `Class.name`) and counts the functions it contains.
 */
export function findFunction(
  source: string,
  name: string
): { start: number; end: number; functions: number } | { error: string } {
  const sf = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const matches: ts.Node[] = [];
  const visit = (node: ts.Node, owner?: string): void => {
    let fn: ts.Node | undefined;
    let fnName: string | undefined;
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isAccessor(node)) {
      fn = node;
      fnName = node.name?.getText(sf);
    } else if (ts.isConstructorDeclaration(node)) {
      fn = node;
      fnName = 'constructor';
    } else if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      fn = node.initializer;
      fnName = node.name.getText(sf);
    }
    if (fn && (fnName === name || (owner && `${owner}.${fnName}` === name))) matches.push(fn);
    const nextOwner = ts.isClassLike(node) && node.name ? node.name.text : owner;
    ts.forEachChild(node, (child) => visit(child, nextOwner));
  };
  visit(sf);
  if (matches.length !== 1) {
    return { error: matches.length === 0 ? 'matches no function' : 'is ambiguous; use `Class.method`' };
  }
  const match = matches[0] as ts.Node;
  let functions = 0;
  const count = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) && 'body' in node && node.body) functions += 1;
    ts.forEachChild(node, count);
  };
  count(match);
  return { start: lineOf(match.getStart(sf)), end: lineOf(match.getEnd()), functions };
}

/**
 * Resolves exclusions for one layer against its coverage. Problems (pointing at
 * nothing, or at code that is now covered) are returned as stale-exclusion failures.
 */
export function resolveExclusions(
  exclusions: Exclusion[],
  layer: string,
  coverage: Coverage,
  readSource: (file: string) => string | undefined
): { resolved: ResolvedExclusion[]; stale: string[] } {
  const resolved: ResolvedExclusion[] = [];
  const stale: string[] = [];
  for (const exclusion of exclusions.filter((e) => e.layers.includes(layer))) {
    const where = `${label(exclusion)} [${layer}]`;
    const file = coverage.get(exclusion.file);
    if (!file) {
      stale.push(`${where}: ${exclusion.file} is not in the ${layer} lcov report`);
      continue;
    }
    let candidate: ResolvedExclusion;
    if (exclusion.lines === 'all') {
      // The whole file leaves the layer. Its module-level lines run on import, so it goes stale only
      // when the file leaves the report.
      candidate = { exclusion, lines: [...file.lines.keys()], mustBeUnhit: [], functions: file.functionsFound };
    } else if (exclusion.lines) {
      candidate = { exclusion, lines: exclusion.lines, mustBeUnhit: exclusion.lines, functions: 0 };
    } else {
      const source = readSource(exclusion.file);
      const found =
        source === undefined ? { error: 'file cannot be read' } : findFunction(source, `${exclusion.function}`);
      if ('error' in found) {
        stale.push(`${where}: function \`${exclusion.function}\` ${found.error}`);
        continue;
      }
      const lines = [...file.lines.keys()].filter((line) => line >= found.start && line <= found.end);
      // The first line of a function-valued `const`/property runs at module load, so only
      // the body lines prove whether the function itself was ever called.
      const body = found.end > found.start ? lines.filter((line) => line > found.start) : lines;
      candidate = { exclusion, lines, mustBeUnhit: body, functions: found.functions };
    }
    const problems: string[] = [];
    const missing = candidate.lines.filter((line) => !file.lines.has(line));
    if (candidate.lines.length === 0 || missing.length > 0) {
      problems.push(`points at no instrumented line${missing.length > 0 ? ` (${missing.join(', ')})` : ''}`);
    }
    const hit = candidate.mustBeUnhit.filter((line) => (file.lines.get(line) ?? 0) > 0);
    if (hit.length > 0) problems.push(`is now covered (line ${hit.join(', ')} hit); remove it`);
    if (problems.length > 0) stale.push(`${where}: ${problems.join('; ')}`);
    else resolved.push(candidate);
  }
  return { resolved, stale };
}

/** Coverage with resolved exclusions removed from the line and function counts. */
export function applyExclusions(coverage: Coverage, resolved: ResolvedExclusion[]): Coverage {
  const result: Coverage = new Map();
  for (const [file, cov] of coverage) {
    result.set(file, { lines: new Map(cov.lines), functionsFound: cov.functionsFound, functionsHit: cov.functionsHit });
  }
  for (const { exclusion, lines, functions } of resolved) {
    if (exclusion.lines === 'all') {
      result.delete(exclusion.file);
      continue;
    }
    const cov = result.get(exclusion.file);
    if (!cov) continue;
    for (const line of lines) cov.lines.delete(line);
    cov.functionsFound = Math.max(cov.functionsHit, cov.functionsFound - functions);
  }
  return result;
}

function measure(files: FileCoverage[]): Record<Metric, number> {
  let linesFound = 0;
  let linesHit = 0;
  let functionsFound = 0;
  let functionsHit = 0;
  for (const file of files) {
    linesFound += file.lines.size;
    for (const hits of file.lines.values()) if (hits > 0) linesHit += 1;
    functionsFound += file.functionsFound;
    functionsHit += file.functionsHit;
  }
  return { lines: percent(linesHit, linesFound), functions: percent(functionsHit, functionsFound) };
}

/**
 * Evaluates one layer (exclusions already applied). Every gated tier keeps the per-file
 * ratchet, so no file can regress while its tier stays above target; baselined files that
 * vanished from the report fail too. Ratchet tiers also fail on a tier decrease, target
 * tiers when the tier is below its target. Off tiers are reported only.
 */
export function evaluateLayer(input: {
  layer: string;
  config: GateConfig;
  coverage: Coverage;
  baseline?: LayerBaseline;
}): GateResult {
  const { layer, config, coverage, baseline } = input;
  const gates = config.layers[layer];
  if (!gates) throw new Error(`unknown layer "${layer}" (known: ${Object.keys(config.layers).join(', ')})`);
  const updateHint = `run \`bun run coverage:gate ${layer} --update-baseline --runs=10\``;
  const failures: string[] = [];
  const notes: string[] = [];
  const snapshot: LayerBaseline = { tiers: {}, files: {} };
  const tiers: TierSummary[] = [];
  const byTier = new Map<Tier, string[]>(TIERS.map((tier) => [tier, []]));
  for (const file of [...coverage.keys()].sort()) byTier.get(tierOf(file, config))?.push(file);
  if (baseline === undefined && TIERS.some((tier) => gates[tier].mode !== 'off')) {
    failures.push(`no baseline for layer "${layer}": ${updateHint}`);
  }
  const pick = (values: Record<Metric, number>, metrics: Metric[]): Percentages =>
    Object.fromEntries(metrics.map((metric) => [metric, values[metric]]));
  const compare = (what: string, metrics: Metric[], now: Percentages, floor: Percentages | undefined): void => {
    for (const metric of metrics) {
      const was = floor?.[metric];
      const is = now[metric];
      if (was === undefined || is === undefined) continue;
      if (is < was) failures.push(`[ratchet] ${what} ${metric} ${is}% < baseline ${was}%`);
      else if (is > was) notes.push(`${what} ${metric} ${was}% -> ${is}%`);
    }
  };

  for (const tier of TIERS) {
    const gate = gates[tier];
    const files = byTier.get(tier) ?? [];
    const pendingGlobs = (gate.pending ?? []).map((pattern) => new Bun.Glob(pattern));
    for (const [i, glob] of pendingGlobs.entries()) {
      if (!files.some((file) => glob.match(file))) {
        failures.push(`[config] ${tier} tier: pending "${gate.pending?.[i]}" matches no ${tier} file; remove it`);
      }
    }
    // Pending files keep the per-file ratchet below but stay out of the tier's target. A pending file
    // without a floor (a new one) would be gated by nothing, so it needs a baseline entry first.
    const measured = files.filter((file) => !pendingGlobs.some((glob) => glob.match(file)));
    if (baseline && gate.mode === 'target') {
      for (const file of files) {
        if (!measured.includes(file) && !baseline.files[file]) {
          failures.push(`[ratchet] ${file} is pending in the ${tier} tier but has no baseline floor: ${updateHint}`);
        }
      }
    }
    const current = measure(measured.map((file) => coverage.get(file) as FileCoverage));
    const metrics = gatedMetrics(gate);
    const summary: TierSummary = {
      tier,
      gate,
      files: measured.length,
      pending: files.length - measured.length,
      current,
    };
    tiers.push(summary);
    if (gate.mode === 'off') continue;

    for (const file of files) snapshot.files[file] = pick(measure([coverage.get(file) as FileCoverage]), metrics);
    if (gate.mode === 'target') {
      for (const metric of metrics) {
        if (current[metric] < (gate[metric] as number)) {
          failures.push(`[target] ${tier} tier ${metric} ${current[metric]}% < target ${gate[metric]}%`);
        }
      }
    } else {
      snapshot.tiers[tier] = pick(current, metrics);
      summary.baseline = baseline?.tiers[tier];
      // A tier with no files has nothing to ratchet yet.
      if (baseline && !summary.baseline && files.length > 0) {
        failures.push(`[ratchet] no baseline for the ${tier} tier: ${updateHint}`);
      }
      compare(`${tier} tier`, metrics, current, summary.baseline);
    }
    for (const file of files) compare(file, metrics, snapshot.files[file] as Percentages, baseline?.files[file]);
  }

  for (const file of Object.keys(baseline?.files ?? {})) {
    if (!coverage.has(file)) {
      failures.push(
        `[ratchet] ${file} is in the baseline but missing from the ${layer} lcov report ` +
          '(if it was deleted, renamed or excluded with `lines: all`, update the baseline)'
      );
    }
  }
  return { failures, notes, tiers, snapshot };
}

/** Lowest value per file, tier and metric across several runs' snapshots. */
export function minBaseline(runs: LayerBaseline[]): LayerBaseline {
  const result: LayerBaseline = { tiers: {}, files: {} };
  const merge = (into: Record<string, Percentages>, from: Partial<Record<string, Percentages>>): void => {
    for (const [key, values = {}] of Object.entries(from)) {
      const entry = (into[key] ??= {});
      for (const metric of METRICS) {
        const value = values[metric];
        if (value !== undefined) entry[metric] = Math.min(entry[metric] ?? value, value);
      }
    }
  };
  for (const run of runs) {
    merge(result.tiers, run.tiers);
    merge(result.files, run.files);
  }
  return result;
}

/** Serialises the baseline with one line per file so reviews show per-file diffs. */
export function formatBaseline(baseline: Baseline): string {
  const entry = (value: Percentages): string =>
    `{ ${METRICS.filter((metric) => value[metric] !== undefined)
      .map((metric) => `"${metric}": ${value[metric]}`)
      .join(', ')} }`;
  const layers = Object.keys(baseline)
    .sort()
    .map((layer) => {
      const { tiers, files } = baseline[layer] as LayerBaseline;
      const tierLines = TIERS.filter((tier) => tiers[tier]).map(
        (tier) => `      "${tier}": ${entry(tiers[tier] as Percentages)}`
      );
      const fileLines = Object.keys(files)
        .sort()
        .map((file) => `      ${JSON.stringify(file)}: ${entry(files[file] as Percentages)}`);
      const block = (lines: string[]): string => (lines.length > 0 ? `{\n${lines.join(',\n')}\n    }` : '{}');
      return `  "${layer}": {\n    "tiers": ${block(tierLines)},\n    "files": ${block(fileLines)}\n  }`;
    });
  return `{\n${layers.join(',\n')}\n}\n`;
}

function readYaml(path: string): unknown {
  return existsSync(path) ? Bun.YAML.parse(readFileSync(path, 'utf8')) : undefined;
}

function srcFiles(root: string): string[] {
  return [...new Bun.Glob('src/**/*.ts').scanSync({ cwd: root })].map((file) => file.split(sep).join('/'));
}

function formatTier(summary: TierSummary): string {
  const cell = (metric: Metric): string => {
    const gated = gatedMetrics(summary.gate).includes(metric) && summary.gate.mode !== 'off';
    const floor =
      summary.gate.mode === 'target'
        ? ` (target ${summary.gate[metric]})`
        : summary.gate.mode === 'ratchet' && summary.baseline?.[metric] !== undefined
          ? ` (baseline ${summary.baseline[metric]})`
          : '';
    return `${summary.current[metric].toFixed(2)}%${gated ? floor : ' (not gated)'}`.padEnd(30);
  };
  const row = `  ${summary.tier.padEnd(13)} ${summary.gate.mode.padEnd(8)} ${String(summary.files).padStart(5)}`;
  const pending = summary.pending > 0 ? ` (+${summary.pending} pending: per-file ratchet only)` : '';
  return `${row}  ${cell('lines')} ${cell('functions')}${pending}`.trimEnd();
}

/** Runs `bun run test:coverage:<layer>` (test output on stderr); true when it passed. */
function runLayerTests(layer: string, root: string): boolean {
  const proc = Bun.spawnSync(['bun', 'run', `test:coverage:${layer}`], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'inherit',
  });
  return proc.exitCode === 0;
}

/** CLI entry point; returns the process exit code. `runTests` is injectable for tests. */
export function runGate(
  argv: string[],
  root: string = process.cwd(),
  log: (line: string) => void = console.log,
  runTests: (layer: string, root: string) => boolean = runLayerTests
): number {
  const layer = argv.find((arg) => !arg.startsWith('--'));
  const update = argv.includes('--update-baseline');
  const runsArg = argv.find((arg) => arg.startsWith('--runs='));
  // With --runs (even --runs=1) the tests run first; without it, the existing lcov is read.
  const rerun = runsArg !== undefined;
  const runs = rerun ? Number(runsArg.slice('--runs='.length)) : 1;
  const paths = {
    lcov: join(root, 'coverage', layer ?? '', 'lcov.info'),
    config: join(root, 'tests', 'critical-modules.yaml'),
    exclusions: join(root, 'tests', 'coverage-exclusions.yaml'),
    baseline: join(root, 'tests', 'coverage-baseline.json'),
  };
  const fail = (message: string): number => {
    log(`[coverage-gate] ${message}`);
    return 1;
  };

  let config: GateConfig;
  try {
    config = parseGateConfig(readYaml(paths.config));
  } catch (error) {
    return fail(`tests/critical-modules.yaml: ${(error as Error).message}`);
  }
  if (!layer || !config.layers[layer] || !Number.isInteger(runs) || runs < 1) {
    return fail(`usage: coverage-gate <${Object.keys(config.layers).join('|')}> [--update-baseline] [--runs=N]`);
  }

  if (existsSync(join(root, 'dist'))) {
    // CI gates without a build; a built dist/ makes src/graphql/explorer.ts serve prebuilt assets.
    log('[coverage-gate] note: dist/ exists and lowers some coverage; CI runs without it. Remove it before updating.');
  }
  const failures = unmatchedGlobs(config, srcFiles(root)).map((message) => `[config] ${message}`);
  const parsed = parseExclusions(readYaml(paths.exclusions), config);
  failures.push(...parsed.errors.map((message) => `[exclusion] ${message}`));
  const readSource = (file: string): string | undefined => {
    const path = resolve(root, file);
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  };
  const baselines: Baseline = existsSync(paths.baseline) ? JSON.parse(readFileSync(paths.baseline, 'utf8')) : {};
  const results: GateResult[] = [];

  for (let run = 1; run <= runs; run += 1) {
    const runLabel = rerun ? `${layer} run ${run}/${runs}` : layer;
    if (rerun && !runTests(layer, root)) {
      // A failed run's coverage is incomplete. When updating, skip it (an unrelated timing
      // flake should not throw away the other runs); when checking, a failing test fails.
      if (!update) return fail(`${runLabel}: \`bun run test:coverage:${layer}\` failed`);
      log(`[coverage-gate] ${runLabel}: \`bun run test:coverage:${layer}\` failed; skipping this run`);
      continue;
    }
    if (!existsSync(paths.lcov)) {
      return fail(`missing ${relative(root, paths.lcov)}: run \`bun run test:coverage:${layer}\` first`);
    }
    const raw = parseLcov(readFileSync(paths.lcov, 'utf8'), root);
    const { resolved, stale } = resolveExclusions(parsed.exclusions, layer, raw, readSource);
    const result = evaluateLayer({
      layer,
      config,
      coverage: applyExclusions(raw, resolved),
      baseline: update ? undefined : baselines[layer],
    });
    results.push(result);
    // `--update-baseline` replaces the floor, so only stale-exclusion and target failures still apply.
    const runFailures = [
      ...stale.map((message) => `[stale exclusion] ${message}`),
      ...result.failures.filter((failure) => !update || failure.startsWith('[target]')),
    ];
    failures.push(...runFailures.map((failure) => (rerun ? `run ${run}: ${failure}` : failure)));

    log(`[coverage-gate] ${runLabel}: ${relative(root, paths.lcov)} (${resolved.length} exclusion(s) applied)`);
    log(`  ${'tier'.padEnd(13)} ${'mode'.padEnd(8)} files  ${'lines'.padEnd(30)} functions`);
    for (const summary of result.tiers) log(formatTier(summary));
  }

  if (failures.length > 0) {
    log(`\n[coverage-gate] FAILED (${failures.length}):`);
    for (const failure of failures) log(`  - ${failure}`);
    return 1;
  }
  if (update && TIERS.every((tier) => config.layers[layer]?.[tier].mode === 'off')) {
    log(`\n[coverage-gate] ${layer} has no gated tier; nothing to write to the baseline.`);
    return 0;
  }
  if (results.length === 0) return fail(`${layer}: every run failed; nothing to gate`);
  if (update) {
    const snapshot = minBaseline(results.map((result) => result.snapshot));
    writeFileSync(paths.baseline, formatBaseline({ ...baselines, [layer]: snapshot }));
    const used = results.length === runs ? `${runs}` : `${results.length} of ${runs}`;
    log(`\n[coverage-gate] wrote the ${layer} baseline (lowest of ${used} run(s)) to tests/coverage-baseline.json.`);
    if (results.length < 10)
      log('  Coverage can vary between runs: generate baselines with --runs=10 (see CONTRIBUTING.md).');
    return 0;
  }
  // Only increases seen in every run are worth mentioning; a one-off rise is noise.
  const notes = results.map((result) => result.notes).reduce((kept, next) => kept.filter((n) => next.includes(n)));
  if (notes.length > 0) {
    log(`\n[coverage-gate] above the baseline (not a failure):`);
    for (const note of notes) log(`  + ${note}`);
    log('  Coverage can vary between runs, so do not lock in a rise seen once. To raise the floor,');
    log(`  regenerate it from several runs: bun run coverage:gate ${layer} --update-baseline --runs=10`);
  }
  log(`\n[coverage-gate] ${layer}: OK${runs > 1 ? ` (${runs} runs)` : ''}`);
  return 0;
}

if (import.meta.main) {
  process.exit(runGate(process.argv.slice(2)));
}
