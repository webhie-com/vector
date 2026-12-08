import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

// VEC-111: reads the blind behaviour spec (tests/spec/behaviours.yaml) and the
// `// @behaviour <ID>` tags in test files, then reports
//   - `active` behaviours with no tagged test at one of their required layers, and
//   - tags that point at IDs the spec does not define.
// Report-only by default; `--strict` exits 1 when either list is non-empty.
// A malformed spec always exits 1. YAML is parsed with Bun's built-in `Bun.YAML`.

export const LAYERS = ['unit', 'integration', 'e2e'] as const;
export type Layer = (typeof LAYERS)[number];

export const SPEC_PATH = 'tests/spec/behaviours.yaml';
const LOG_PREFIX = '[check-behaviour-coverage]';
const USAGE = 'Usage: bun run scripts/check-behaviour-coverage.ts [--strict]';

const ID_PATTERN = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d{3}$/;
const STATUS_PATTERN = /^(?:active|experimental|known-bug: VEC-\d+)$/;
const TAG_PATTERN = /\/\/\s*@behaviour\b(.*)$/;
const TEST_FILE_PATTERN = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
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

export interface CoverageGap {
  id: string;
  missing: Layer[];
}

export interface CoverageResult {
  missing: CoverageGap[];
  unknown: BehaviourTag[];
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

/** Extracts `// @behaviour ID[, ID...]` tags (IDs separated by spaces and/or commas). */
export function extractTags(source: string): { id: string; line: number }[] {
  const tags: { id: string; line: number }[] = [];
  source.split('\n').forEach((text, index) => {
    const ids = TAG_PATTERN.exec(text)?.[1] ?? '';
    for (const id of ids.split(/[\s,]+/)) {
      if (id) tags.push({ id, line: index + 1 });
    }
  });
  return tags;
}

/** Maps a repo-relative test path to the layer its directory represents (`null` for other suites). */
export function layerForFile(relPath: string): Layer | null {
  const [top, layer] = relPath.split(/[\\/]/);
  return top === 'tests' && isLayer(layer) ? layer : null;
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

/** Collects every tag from test files under `<root>/tests`. */
export function collectTags(root: string): BehaviourTag[] {
  const tags: BehaviourTag[] = [];
  for (const fullPath of walk(join(root, 'tests'))) {
    const file = relative(root, fullPath).split(sep).join('/');
    const layer = layerForFile(file);
    for (const tag of extractTags(readFileSync(fullPath, 'utf8'))) tags.push({ ...tag, file, layer });
  }
  return tags;
}

export function computeCoverage(behaviours: Behaviour[], tags: BehaviourTag[]): CoverageResult {
  const known = new Set(behaviours.map((b) => b.id));
  const covered = new Map<string, Set<Layer>>();
  for (const tag of tags) {
    if (!tag.layer) continue;
    const layers = covered.get(tag.id) ?? new Set<Layer>();
    layers.add(tag.layer);
    covered.set(tag.id, layers);
  }

  const missing: CoverageGap[] = [];
  for (const behaviour of behaviours) {
    if (behaviour.status !== 'active') continue;
    const gaps = behaviour.layers.filter((layer) => !covered.get(behaviour.id)?.has(layer));
    if (gaps.length > 0) missing.push({ id: behaviour.id, missing: gaps });
  }
  return { missing, unknown: tags.filter((tag) => !known.has(tag.id)) };
}

export function formatReport(behaviours: Behaviour[], tags: BehaviourTag[], result: CoverageResult): string[] {
  const active = behaviours.filter((b) => b.status === 'active');
  const files = new Set(tags.map((t) => t.file)).size;
  const lines = [
    `${LOG_PREFIX} ${behaviours.length} behaviours (${active.length} active); ${tags.length} tags in ${files} test files`,
  ];

  const gapsById = new Map(result.missing.map((gap) => [gap.id, gap.missing]));
  const perLayer = LAYERS.map((layer) => {
    const required = active.filter((b) => b.layers.includes(layer));
    const done = required.filter((b) => !gapsById.get(b.id)?.includes(layer)).length;
    return `${layer} ${done}/${required.length}`;
  });
  lines.push(`${LOG_PREFIX} active layer coverage: ${perLayer.join(', ')}`);

  if (result.missing.length > 0) {
    lines.push(`${LOG_PREFIX} ${result.missing.length} active behaviours lack a tagged test:`);
    for (const gap of result.missing) lines.push(`  ${gap.id}: missing ${gap.missing.join(', ')}`);
  }
  if (result.unknown.length > 0) {
    lines.push(`${LOG_PREFIX} ${result.unknown.length} tags reference unknown IDs:`);
    for (const tag of result.unknown) lines.push(`  ${tag.file}:${tag.line}: ${tag.id}`);
  }
  if (result.missing.length === 0 && result.unknown.length === 0) {
    lines.push(`${LOG_PREFIX} OK: every active behaviour is tagged at each required layer`);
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
  const unknownArgs = argv.filter((arg) => arg !== '--strict');
  if (unknownArgs.length > 0) {
    log(`${LOG_PREFIX} unknown argument(s): ${unknownArgs.join(' ')}`);
    log(USAGE);
    return 2;
  }
  const strict = argv.includes('--strict');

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

  const tags = collectTags(root);
  const result = computeCoverage(behaviours, tags);
  for (const line of formatReport(behaviours, tags, result)) log(line);

  const failed = result.missing.length > 0 || result.unknown.length > 0;
  if (failed && !strict) log(`${LOG_PREFIX} report-only (pass --strict to fail on gaps)`);
  return failed && strict ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
