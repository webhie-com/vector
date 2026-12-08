import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

// VEC-111: checks the blind behaviour spec (tests/spec/behaviours.yaml) against the
// behaviour tags in test files. A tag is a `//` line comment listing spec IDs:
//
//   // @behaviour CACHE-001 CACHE-002
//
// Block comments are not recognised, and every token after `@behaviour` must be an ID.
// A tag's layer comes from its directory (see LAYER_DIRS).
//
// Always exit 1: a structurally invalid spec, tags naming IDs the spec does not define,
// and malformed tags.
// Exit 1 only with `--strict`: active behaviours with no tagged test at a required layer,
// and stale sources. A stale source is a `file:line` whose file is missing or whose line is
// blank or past the end; a line whose text changed is NOT detected, so "0 stale sources"
// does not prove every citation still says what the entry claims.
// Warning only: tags at a layer the entry does not list.
// YAML is parsed with Bun's built-in `Bun.YAML`.

export const LAYERS = ['unit', 'integration', 'e2e'] as const;
export type Layer = (typeof LAYERS)[number];

/**
 * Test directory -> layer. Contract tests run against the packed tarball, so they count as e2e.
 * The compile-time type tests in tests/types (`*.test-d.ts`, checked by `bun run typecheck`) are unit tests.
 */
export const LAYER_DIRS: Readonly<Record<string, Layer>> = {
  'tests/unit': 'unit',
  'tests/property': 'unit',
  'tests/types': 'unit',
  'tests/integration': 'integration',
  'tests/e2e': 'e2e',
  'tests/contract': 'e2e',
};

export const SPEC_PATH = 'tests/spec/behaviours.yaml';
const LOG_PREFIX = '[check-behaviour-coverage]';
const USAGE = 'Usage: bun run scripts/check-behaviour-coverage.ts [--strict] [--verbose]';

const ID_PATTERN = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d{3}$/;
const STATUS_PATTERN = /^(?:active|experimental|known-bug: VEC-\d+)$/;
const TAG_PATTERN = /\/\/\s*@behaviour\b(.*)$/;
const FILE_LINE_SOURCE = /^([\w./-]+\.\w+):(\d+)$/;
const TEST_FILE_PATTERN = /[._](?:test|spec)(?:-d)?\.[cm]?[jt]sx?$/;
/** Compile-time type tests: never executed, so they count only in tests/types (checked by typecheck). */
const TYPE_TEST_PATTERN = /[._]test-d\.[cm]?tsx?$/;
const ALLOWED_KEYS = new Set(['id', 'area', 'statement', 'source', 'layers', 'status', 'question']);

export interface Behaviour {
  id: string;
  area: string;
  statement: string;
  source: string[];
  layers: Layer[];
  status: string;
  question?: string;
}

export interface BehaviourTag {
  id: string;
  file: string;
  line: number;
  layer: Layer | null;
}

export interface MalformedTag {
  file: string;
  line: number;
  token: string;
}

export interface CoverageResult {
  missing: { id: string; missing: Layer[] }[];
  unknown: BehaviourTag[];
  offLayer: BehaviourTag[];
}

const isLayer = (value: unknown): value is Layer => LAYERS.includes(value as Layer);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** Validates one spec entry, pushing human-readable problems onto `errors`. */
function validateEntry(raw: unknown, index: number, errors: string[]): Behaviour | null {
  const where = `behaviours[${index}]`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    errors.push(`${where}: expected a mapping`);
    return null;
  }
  const entry = raw as Record<string, unknown>;
  const label = typeof entry.id === 'string' ? `${where} (${entry.id})` : where;
  const before = errors.length;

  for (const key of Object.keys(entry)) {
    if (!ALLOWED_KEYS.has(key)) errors.push(`${label}: unknown key "${key}"`);
  }
  if (typeof entry.id !== 'string' || !ID_PATTERN.test(entry.id)) {
    errors.push(`${label}: "id" must look like AREA-001`);
  }
  if (!isNonEmptyString(entry.area)) errors.push(`${label}: "area" must be a non-empty string`);
  if (!isNonEmptyString(entry.statement)) errors.push(`${label}: "statement" must be a non-empty string`);

  const source = typeof entry.source === 'string' ? [entry.source] : entry.source;
  if (!Array.isArray(source) || source.length === 0 || !source.every(isNonEmptyString)) {
    errors.push(`${label}: "source" must be a string or a non-empty list of strings`);
  }

  const layers = entry.layers;
  if (!Array.isArray(layers) || layers.length === 0 || !layers.every(isLayer)) {
    errors.push(`${label}: "layers" must be a non-empty list of ${LAYERS.join(' | ')}`);
  } else if (new Set(layers).size !== layers.length) {
    errors.push(`${label}: "layers" contains duplicates`);
  }

  if (typeof entry.status !== 'string' || !STATUS_PATTERN.test(entry.status)) {
    errors.push(`${label}: "status" must be active | experimental | known-bug: VEC-<n>`);
  }
  if (entry.question !== undefined && !isNonEmptyString(entry.question)) {
    errors.push(`${label}: "question" must be a non-empty string when present`);
  }

  if (errors.length > before) return null;
  return {
    id: entry.id as string,
    area: entry.area as string,
    statement: entry.statement as string,
    source: source as string[],
    layers: layers as Layer[],
    status: entry.status as string,
    ...(entry.question === undefined ? {} : { question: entry.question as string }),
  };
}

/** Parses and validates the spec YAML. Never throws: problems come back in `errors`. */
export function parseSpec(text: string): { behaviours: Behaviour[]; errors: string[] } {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch (error) {
    return { behaviours: [], errors: [`invalid YAML: ${(error as Error).message}`] };
  }
  const list = (doc as { behaviours?: unknown } | null)?.behaviours;
  if (!Array.isArray(list)) {
    return { behaviours: [], errors: ['top-level "behaviours" list is missing'] };
  }

  const errors: string[] = [];
  const behaviours: Behaviour[] = [];
  const seen = new Set<string>();
  list.forEach((raw, index) => {
    const behaviour = validateEntry(raw, index, errors);
    if (!behaviour) return;
    if (seen.has(behaviour.id)) {
      errors.push(`behaviours[${index}] (${behaviour.id}): duplicate id`);
      return;
    }
    seen.add(behaviour.id);
    behaviours.push(behaviour);
  });
  return { behaviours, errors };
}

/**
 * Reports `file:line` sources whose file is missing or whose line is out of range or blank.
 * It cannot tell whether a non-blank line still says what the entry claims.
 */
export function validateSources(behaviours: Behaviour[], root: string): string[] {
  const problems: string[] = [];
  const cache = new Map<string, string[] | null>();
  for (const behaviour of behaviours) {
    for (const source of behaviour.source) {
      const match = FILE_LINE_SOURCE.exec(source);
      if (!match) continue;
      const [, file = '', line = ''] = match;
      if (!cache.has(file)) {
        const path = join(root, file);
        cache.set(file, existsSync(path) ? readFileSync(path, 'utf8').split('\n') : null);
      }
      const text = cache.get(file)?.[Number(line) - 1];
      if (text === undefined || text.trim() === '') {
        problems.push(`${behaviour.id}: ${source} ${cache.get(file) ? 'is blank or past the end' : 'does not exist'}`);
      }
    }
  }
  return problems;
}

/** Extracts tags from `//` line comments. Every token after `@behaviour` must be a spec-shaped ID. */
export function extractTags(source: string): { tags: { id: string; line: number }[]; malformed: MalformedTag[] } {
  const tags: { id: string; line: number }[] = [];
  const malformed: MalformedTag[] = [];
  source.split('\n').forEach((text, index) => {
    const match = TAG_PATTERN.exec(text);
    if (!match) return;
    const line = index + 1;
    const tokens = (match[1] ?? '').split(/[\s,]+/).filter(Boolean);
    if (tokens.length === 0) malformed.push({ file: '', line, token: '' });
    for (const token of tokens) {
      if (ID_PATTERN.test(token)) tags.push({ id: token, line });
      else malformed.push({ file: '', line, token });
    }
  });
  return { tags, malformed };
}

/** Maps a repo-relative test path to its layer via LAYER_DIRS (`null` outside those directories). */
export function layerForFile(relPath: string): Layer | null {
  const [top, dir] = relPath.split(/[\\/]/);
  return LAYER_DIRS[`${top}/${dir}`] ?? null;
}

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue;
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) files.push(...walk(fullPath));
    else if (TEST_FILE_PATTERN.test(entry)) files.push(fullPath);
  }
  return files;
}

/** Collects tags and malformed tags from test files under `<root>/tests`. */
export function collectTags(root: string): { tags: BehaviourTag[]; malformed: MalformedTag[] } {
  const tags: BehaviourTag[] = [];
  const malformed: MalformedTag[] = [];
  for (const fullPath of walk(join(root, 'tests'))) {
    const file = relative(root, fullPath).split(sep).join('/');
    if (TYPE_TEST_PATTERN.test(file) && !file.startsWith('tests/types/')) continue;
    const layer = layerForFile(file);
    const found = extractTags(readFileSync(fullPath, 'utf8'));
    for (const tag of found.tags) tags.push({ ...tag, file, layer });
    for (const bad of found.malformed) malformed.push({ ...bad, file });
  }
  return { tags, malformed };
}

export function computeCoverage(behaviours: Behaviour[], tags: BehaviourTag[]): CoverageResult {
  const byId = new Map(behaviours.map((b) => [b.id, b]));
  const covered = new Map<string, Set<Layer>>();
  for (const tag of tags) {
    if (!tag.layer) continue;
    const layers = covered.get(tag.id) ?? new Set<Layer>();
    layers.add(tag.layer);
    covered.set(tag.id, layers);
  }

  const missing: CoverageResult['missing'] = [];
  for (const behaviour of behaviours) {
    if (behaviour.status !== 'active') continue;
    const gaps = behaviour.layers.filter((layer) => !covered.get(behaviour.id)?.has(layer));
    if (gaps.length > 0) missing.push({ id: behaviour.id, missing: gaps });
  }
  return {
    missing,
    unknown: tags.filter((tag) => !byId.has(tag.id)),
    offLayer: tags.filter((tag) => tag.layer !== null && byId.get(tag.id)?.layers.includes(tag.layer) === false),
  };
}

export interface ReportInput {
  behaviours: Behaviour[];
  tags: BehaviourTag[];
  malformed: MalformedTag[];
  staleSources: string[];
  result: CoverageResult;
}

/** Summary lines; errors are always listed, gaps and off-layer warnings only when `verbose`. */
export function formatReport(input: ReportInput, verbose = false): string[] {
  const { behaviours, tags, malformed, staleSources, result } = input;
  const active = behaviours.filter((b) => b.status === 'active');
  const count = (prefix: string) => behaviours.filter((b) => b.status.startsWith(prefix)).length;
  const files = new Set(tags.map((t) => t.file)).size;
  const gapsById = new Map(result.missing.map((gap) => [gap.id, gap.missing]));
  const perLayer = LAYERS.map((layer) => {
    const required = active.filter((b) => b.layers.includes(layer));
    const done = required.filter((b) => !gapsById.get(b.id)?.includes(layer)).length;
    return `${layer} ${done}/${required.length}`;
  });

  const lines = [
    `${LOG_PREFIX} ${behaviours.length} behaviours (${active.length} active, ${count('experimental')} experimental, ${count('known-bug')} known-bug); ${tags.length} tags in ${files} test files`,
    `${LOG_PREFIX} active layer coverage: ${perLayer.join(', ')}`,
    `${LOG_PREFIX} tag errors (always fail): ${result.unknown.length} unknown IDs, ${malformed.length} malformed tags`,
    `${LOG_PREFIX} gaps (fail with --strict): ${result.missing.length} active behaviours lack a tagged test, ${staleSources.length} stale sources (detects missing files and blank or past-the-end lines only, not changed text)`,
    `${LOG_PREFIX} warnings: ${result.offLayer.length} off-layer tags`,
  ];
  const section = (title: string, items: string[]) => {
    if (items.length > 0) lines.push(`${LOG_PREFIX} ${title}:`, ...items.map((item) => `  ${item}`));
  };
  section(
    'unknown IDs',
    result.unknown.map((t) => `${t.file}:${t.line}: ${t.id}`)
  );
  section(
    'malformed tags (only spec IDs may follow @behaviour)',
    malformed.map((m) => `${m.file}:${m.line}: "${m.token}"`)
  );
  section('stale sources', staleSources);
  if (verbose) {
    section(
      'missing tests',
      result.missing.map((gap) => `${gap.id}: ${gap.missing.join(', ')}`)
    );
    section(
      'warning: tags at a layer the entry does not list',
      result.offLayer.map((t) => `${t.file}:${t.line}: ${t.id} (${t.layer})`)
    );
  } else if (result.missing.length > 0 || result.offLayer.length > 0) {
    lines.push(`${LOG_PREFIX} pass --verbose to list missing tests and off-layer tags`);
  }
  return lines;
}

export interface MainOptions {
  root?: string;
  log?: (line: string) => void;
}

/** CLI entry point; returns the process exit code. */
export function main(argv: string[], options: MainOptions = {}): number {
  const log = options.log ?? console.log;
  const root = resolve(options.root ?? process.cwd());

  if (argv.includes('--help') || argv.includes('-h')) {
    log(USAGE);
    return 0;
  }
  const unknownArgs = argv.filter((arg) => arg !== '--strict' && arg !== '--verbose');
  if (unknownArgs.length > 0) {
    log(`${LOG_PREFIX} unknown argument(s): ${unknownArgs.join(' ')}`);
    log(USAGE);
    return 2;
  }

  let text: string;
  try {
    text = readFileSync(join(root, SPEC_PATH), 'utf8');
  } catch {
    log(`${LOG_PREFIX} cannot read ${SPEC_PATH}`);
    return 1;
  }
  const { behaviours, errors } = parseSpec(text);
  if (errors.length > 0) {
    log(`${LOG_PREFIX} ${SPEC_PATH} is invalid:`);
    for (const error of errors) log(`  ${error}`);
    return 1;
  }

  const { tags, malformed } = collectTags(root);
  const staleSources = validateSources(behaviours, root);
  const result = computeCoverage(behaviours, tags);
  for (const line of formatReport({ behaviours, tags, malformed, staleSources, result }, argv.includes('--verbose'))) {
    log(line);
  }

  if (result.unknown.length > 0 || malformed.length > 0) {
    log(`${LOG_PREFIX} FAIL: fix the tag errors above`);
    return 1;
  }
  if (result.missing.length === 0 && staleSources.length === 0) {
    log(`${LOG_PREFIX} OK`);
    return 0;
  }
  if (argv.includes('--strict')) return 1;
  log(`${LOG_PREFIX} report-only (pass --strict to fail on gaps and stale sources)`);
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
