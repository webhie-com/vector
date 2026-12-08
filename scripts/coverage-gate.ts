import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

/**
 * Risk-based coverage gate (VEC-113, epic VEC-109).
 *
 *   bun run scripts/coverage-gate.ts <layer> [--update-baseline]
 *
 * Reads coverage/<layer>/lcov.info plus three reviewed files:
 * - tests/critical-modules.yaml: risk tiers, per-layer targets and the mode of each tier
 *   (`ratchet`: no decrease from the baseline; `target`: at or above the target; `off`).
 * - tests/coverage-exclusions.yaml: reasoned line/function exclusions; stale ones fail.
 * - tests/coverage-baseline.json: the ratchet floor, rewritten by `--update-baseline`.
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
}
export interface GateConfig {
  /** Tier globs in precedence order; files matching none are `runtime`. */
  globs: Record<Exclude<Tier, 'runtime'>, string[]>;
  layers: Record<string, Record<Tier, TierGate>>;
}

export interface Exclusion {
  index: number;
  file: string;
  lines?: number[];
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
  files: number;
  current: Record<Metric, number>;
  baseline?: Percentages;
}

export interface GateResult {
  failures: string[];
  notes: string[];
  tiers: TierSummary[];
  /** Current numbers for every ratchet tier: what `--update-baseline` writes. */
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
        if (typeof target !== 'number' || target < 0 || target > 100) {
          throw new Error(`${where}.${tier}.${metric} must be a percentage between 0 and 100`);
        }
        result[metric] = target;
      }
      if (result.mode !== 'off' && gatedMetrics(result).length === 0) {
        throw new Error(`${where}.${tier} is ${result.mode} but has no lines/functions target`);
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
 * `lines` (numbers and/or "start-end" ranges) or `function`, and a non-empty `reason`.
 * `layers` defaults to every layer with at least one gated tier.
 */
export function parseExclusions(raw: unknown, config: GateConfig): { exclusions: Exclusion[]; errors: string[] } {
  const entries = raw === null || raw === undefined ? [] : isRecord(raw) ? (raw.exclusions ?? []) : raw;
  if (!Array.isArray(entries)) return { exclusions: [], errors: ['exclusions must be a list'] };
  const knownLayers = Object.keys(config.layers);
  const gatedLayers = knownLayers.filter((layer) => TIERS.some((tier) => config.layers[layer]?.[tier].mode !== 'off'));
  const exclusions: Exclusion[] = [];
  const errors: string[] = [];
  entries.forEach((entry: unknown, index) => {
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
      exclusion.lines = parseLineSpec(e.lines);
      if (!exclusion.lines) problems.push('`lines` must be line numbers or "start-end" ranges');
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
    if (exclusion.lines) {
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
    if (candidate.lines.length === 0 || (exclusion.lines && missing.length > 0)) {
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
 * Evaluates one layer. Ratchet tiers fail on any tier or per-file decrease from the
 * baseline (and on baselined files that vanished from the report); target tiers fail
 * below their target; off tiers are reported only. Exclusions must already be applied.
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
  const failures: string[] = [];
  const notes: string[] = [];
  const snapshot: LayerBaseline = { tiers: {}, files: {} };
  const tiers: TierSummary[] = [];
  const byTier = new Map<Tier, string[]>(TIERS.map((tier) => [tier, []]));
  for (const file of [...coverage.keys()].sort()) byTier.get(tierOf(file, config))?.push(file);
  if (baseline === undefined && TIERS.some((tier) => gates[tier].mode === 'ratchet')) {
    failures.push(`no baseline for layer "${layer}": run \`bun run coverage:gate ${layer} --update-baseline\``);
  }

  for (const tier of TIERS) {
    const gate = gates[tier];
    const files = byTier.get(tier) ?? [];
    const current = measure(files.map((file) => coverage.get(file) as FileCoverage));
    const metrics = gatedMetrics(gate);
    const summary: TierSummary = { tier, gate, files: files.length, current };
    tiers.push(summary);

    if (gate.mode === 'target') {
      for (const metric of metrics) {
        if (current[metric] < (gate[metric] as number)) {
          failures.push(`[target] ${tier} tier ${metric} ${current[metric]}% < target ${gate[metric]}%`);
        }
      }
      continue;
    }
    if (gate.mode !== 'ratchet') continue;

    snapshot.tiers[tier] = Object.fromEntries(metrics.map((metric) => [metric, current[metric]]));
    for (const file of files) {
      const fileCurrent = measure([coverage.get(file) as FileCoverage]);
      snapshot.files[file] = Object.fromEntries(metrics.map((metric) => [metric, fileCurrent[metric]]));
    }
    if (!baseline) continue;
    summary.baseline = baseline.tiers[tier];
    if (!summary.baseline) {
      // A tier with no files has nothing to ratchet yet.
      if (files.length > 0) {
        failures.push(
          `[ratchet] no baseline for the ${tier} tier: run \`bun run coverage:gate ${layer} --update-baseline\``
        );
      }
      continue;
    }
    const compare = (what: string, now: Percentages, floor: Percentages | undefined): void => {
      for (const metric of metrics) {
        const was = floor?.[metric];
        if (was === undefined) continue;
        const is = now[metric] as number;
        if (is < was) failures.push(`[ratchet] ${what} ${metric} ${is}% < baseline ${was}%`);
        else if (is > was) notes.push(`${what} ${metric} ${was}% -> ${is}%`);
      }
    };
    compare(`${tier} tier`, current, baseline.tiers[tier]);
    for (const file of files) compare(file, snapshot.files[file] as Percentages, baseline.files[file]);
  }

  if (baseline) {
    for (const file of Object.keys(baseline.files)) {
      if (!coverage.has(file)) {
        failures.push(
          `[ratchet] ${file} is in the baseline but missing from the ${layer} lcov report ` +
            '(if it was deleted or renamed, update the baseline)'
        );
      }
    }
  }
  return { failures, notes, tiers, snapshot };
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
  return `${row}  ${cell('lines')} ${cell('functions')}`.trimEnd();
}

/** CLI entry point; returns the process exit code. */
export function runGate(argv: string[], root: string = process.cwd(), log = console.log): number {
  const layer = argv.find((arg) => !arg.startsWith('--'));
  const update = argv.includes('--update-baseline');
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
  if (!layer || !config.layers[layer]) {
    return fail(`usage: coverage-gate <${Object.keys(config.layers).join('|')}> [--update-baseline]`);
  }
  if (!existsSync(paths.lcov)) {
    return fail(`missing ${relative(root, paths.lcov)}: run \`bun run test:coverage:${layer}\` first`);
  }

  const failures = unmatchedGlobs(config, srcFiles(root)).map((message) => `[config] ${message}`);
  const parsed = parseExclusions(readYaml(paths.exclusions), config);
  failures.push(...parsed.errors.map((message) => `[exclusion] ${message}`));
  const raw = parseLcov(readFileSync(paths.lcov, 'utf8'), root);
  const readSource = (file: string): string | undefined => {
    const path = resolve(root, file);
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  };
  const { resolved, stale } = resolveExclusions(parsed.exclusions, layer, raw, readSource);
  failures.push(...stale.map((message) => `[stale exclusion] ${message}`));

  const baselines: Baseline = existsSync(paths.baseline) ? JSON.parse(readFileSync(paths.baseline, 'utf8')) : {};
  const result = evaluateLayer({
    layer,
    config,
    coverage: applyExclusions(raw, resolved),
    baseline: update ? undefined : baselines[layer],
  });
  // `--update-baseline` replaces the ratchet floor, so only target failures still apply.
  failures.push(...result.failures.filter((failure) => !update || failure.startsWith('[target]')));

  log(`[coverage-gate] ${layer}: ${relative(root, paths.lcov)} (${resolved.length} exclusion(s) applied)`);
  log(`  ${'tier'.padEnd(13)} ${'mode'.padEnd(8)} files  ${'lines'.padEnd(30)} functions`);
  for (const summary of result.tiers) log(formatTier(summary));

  if (failures.length > 0) {
    log(`\n[coverage-gate] FAILED (${failures.length}):`);
    for (const failure of failures) log(`  - ${failure}`);
    return 1;
  }
  if (update && Object.keys(result.snapshot.tiers).length === 0) {
    log(`\n[coverage-gate] ${layer} has no ratchet tier; nothing to write to the baseline.`);
    return 0;
  }
  if (update) {
    writeFileSync(paths.baseline, formatBaseline({ ...baselines, [layer]: result.snapshot }));
    log(`\n[coverage-gate] wrote the ${layer} baseline to tests/coverage-baseline.json; review the diff.`);
    return 0;
  }
  if (result.notes.length > 0) {
    log(`\n[coverage-gate] coverage rose above the baseline; lock it in with \`--update-baseline\`:`);
    for (const note of result.notes) log(`  + ${note}`);
  }
  log(`\n[coverage-gate] ${layer}: OK`);
  return 0;
}

if (import.meta.main) {
  process.exit(runGate(process.argv.slice(2)));
}
