import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type Behaviour,
  type BehaviourTag,
  collectTags,
  computeCoverage,
  extractTags,
  formatReport,
  layerForFile,
  main,
  parseSpec,
  SPEC_PATH,
} from '../../../scripts/check-behaviour-coverage';

// Tag text is assembled at runtime so this file never contains a real tag that the
// checker would pick up when it scans the repository's own tests.
const AT = '@';
const tag = (ids: string) => `// ${AT}behaviour ${ids}`;

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

const entry = (overrides: Record<string, unknown> = {}) => ({
  id: 'AREA-001',
  area: 'area',
  statement: 'Something observable happens.',
  source: 'docs/x.md:1',
  layers: ['unit'],
  status: 'active',
  ...overrides,
});

const specText = (entries: unknown[]) => JSON.stringify({ behaviours: entries });

const behaviour = (id: string, layers: Behaviour['layers'], status = 'active'): Behaviour => ({
  id,
  area: 'area',
  statement: 's',
  source: ['docs/x.md:1'],
  layers,
  status,
});

const tagAt = (id: string, layer: BehaviourTag['layer'], file = 'tests/unit/a.test.ts'): BehaviourTag => ({
  id,
  file,
  line: 1,
  layer,
});

const tempRoots: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'vec-behaviour-'));
  tempRoots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('parseSpec', () => {
  it('accepts a valid entry and normalizes a string source to a list', () => {
    const { behaviours, errors } = parseSpec(specText([entry({ question: 'Why?' })]));
    expect(errors).toEqual([]);
    expect(behaviours).toEqual([
      {
        id: 'AREA-001',
        area: 'area',
        statement: 'Something observable happens.',
        source: ['docs/x.md:1'],
        layers: ['unit'],
        status: 'active',
        question: 'Why?',
      },
    ]);
  });

  it('accepts experimental and known-bug statuses and multi-segment ids', () => {
    const { errors } = parseSpec(
      specText([
        entry({ id: 'GQL-ROUTE-001', status: 'experimental', source: ['a', 'b'] }),
        entry({ id: 'GQL-ROUTE-002', status: 'known-bug: VEC-42', layers: ['integration', 'e2e'] }),
      ])
    );
    expect(errors).toEqual([]);
  });

  it('parses block-style YAML', () => {
    const yaml = [
      'behaviours:',
      '  - id: CLI-001',
      '    area: cli',
      '    statement: "`vector --help` exits 0."',
      '    source:',
      '      - "cli: vector --help"',
      '    layers: [e2e]',
      '    status: active',
    ].join('\n');
    const { behaviours, errors } = parseSpec(yaml);
    expect(errors).toEqual([]);
    expect(behaviours[0]?.layers).toEqual(['e2e']);
  });

  it('reports every problem in an invalid entry', () => {
    const { behaviours, errors } = parseSpec(
      specText([
        entry({
          id: 'bad id',
          area: '',
          statement: 3,
          source: [],
          layers: ['unit', 'system'],
          status: 'done',
          question: '',
          extra: true,
        }),
      ])
    );
    expect(behaviours).toEqual([]);
    expect(errors).toHaveLength(8);
    expect(errors.join('\n')).toContain('unknown key "extra"');
  });

  it('rejects empty layers, duplicate layers and non-mapping entries', () => {
    const { errors } = parseSpec(
      specText([entry({ layers: [] }), entry({ id: 'AREA-002', layers: ['unit', 'unit'] }), 'oops'])
    );
    expect(errors).toEqual([
      'behaviours[0] (AREA-001): "layers" must be a non-empty list of unit | integration | e2e',
      'behaviours[1] (AREA-002): "layers" contains duplicates',
      'behaviours[2]: expected a mapping',
    ]);
  });

  it('rejects duplicate ids', () => {
    const { behaviours, errors } = parseSpec(specText([entry(), entry()]));
    expect(behaviours).toHaveLength(1);
    expect(errors).toEqual(['behaviours[1] (AREA-001): duplicate id']);
  });

  it('reports invalid YAML and a missing top-level list instead of throwing', () => {
    expect(parseSpec('behaviours: [').errors[0]).toStartWith('invalid YAML');
    expect(parseSpec('other: []').errors).toEqual(['top-level "behaviours" list is missing']);
    expect(parseSpec('').errors).toEqual(['top-level "behaviours" list is missing']);
  });
});

describe('extractTags', () => {
  it('reads one or more ids per tag line, separated by spaces or commas', () => {
    const source = [
      'import x;',
      `  ${tag('CTX-001')}`,
      'it("a", () => {});',
      `${tag('CTX-002, CTX-003 CTX-004')}`,
    ].join('\n');
    expect(extractTags(source)).toEqual([
      { id: 'CTX-001', line: 2 },
      { id: 'CTX-002', line: 4 },
      { id: 'CTX-003', line: 4 },
      { id: 'CTX-004', line: 4 },
    ]);
  });

  it('ignores lines without a tag and empty tags', () => {
    expect(extractTags(`// behaviour CTX-001\n${tag('')}\n// ${AT}behaviours CTX-002`)).toEqual([]);
  });
});

describe('layerForFile', () => {
  it('maps tests/<layer>/ paths to their layer', () => {
    expect(layerForFile('tests/unit/a.test.ts')).toBe('unit');
    expect(layerForFile('tests/integration/deep/b.test.ts')).toBe('integration');
    expect(layerForFile('tests\\e2e\\c.test.ts')).toBe('e2e');
  });

  it('returns null for suites that are not a layer', () => {
    expect(layerForFile('tests/property/a.test.ts')).toBeNull();
    expect(layerForFile('tests/contract/a.test.ts')).toBeNull();
    expect(layerForFile('src/unit/a.test.ts')).toBeNull();
  });
});

describe('computeCoverage', () => {
  it('lists the layers each active behaviour is still missing', () => {
    const behaviours = [behaviour('A-001', ['unit', 'integration']), behaviour('A-002', ['e2e'])];
    const result = computeCoverage(behaviours, [tagAt('A-001', 'unit'), tagAt('A-002', 'e2e')]);
    expect(result.missing).toEqual([{ id: 'A-001', missing: ['integration'] }]);
    expect(result.unknown).toEqual([]);
  });

  it('only requires coverage for active behaviours', () => {
    const behaviours = [behaviour('A-001', ['unit'], 'experimental'), behaviour('A-002', ['unit'], 'known-bug: VEC-1')];
    expect(computeCoverage(behaviours, []).missing).toEqual([]);
  });

  it('does not count tags outside a layer directory, but still checks their ids', () => {
    const behaviours = [behaviour('A-001', ['unit'])];
    const result = computeCoverage(behaviours, [
      tagAt('A-001', null, 'tests/property/p.test.ts'),
      tagAt('Z-999', null, 'tests/property/p.test.ts'),
    ]);
    expect(result.missing).toEqual([{ id: 'A-001', missing: ['unit'] }]);
    expect(result.unknown.map((t) => t.id)).toEqual(['Z-999']);
  });
});

describe('formatReport', () => {
  it('summarizes per-layer coverage, gaps and unknown tags', () => {
    const behaviours = [behaviour('A-001', ['unit', 'e2e']), behaviour('A-002', ['unit'], 'experimental')];
    const tags = [tagAt('A-001', 'unit'), tagAt('Z-999', 'unit', 'tests/unit/b.test.ts')];
    const lines = formatReport(behaviours, tags, computeCoverage(behaviours, tags));
    expect(lines).toEqual([
      '[check-behaviour-coverage] 2 behaviours (1 active); 2 tags in 2 test files',
      '[check-behaviour-coverage] active layer coverage: unit 1/1, integration 0/0, e2e 0/1',
      '[check-behaviour-coverage] 1 active behaviours lack a tagged test:',
      '  A-001: missing e2e',
      '[check-behaviour-coverage] 1 tags reference unknown IDs:',
      '  tests/unit/b.test.ts:1: Z-999',
    ]);
  });

  it('prints an OK line when nothing is missing', () => {
    const behaviours = [behaviour('A-001', ['unit'])];
    const tags = [tagAt('A-001', 'unit')];
    expect(formatReport(behaviours, tags, computeCoverage(behaviours, tags)).at(-1)).toContain('OK');
  });
});

describe('collectTags and main', () => {
  const spec = specText([entry({ id: 'A-001', layers: ['unit', 'integration'] })]);

  it('collects tags from test files only, with their layer', () => {
    const root = makeRepo({
      'tests/unit/a.test.ts': tag('A-001'),
      'tests/integration/nested/b.spec.ts': `\n${tag('A-001')}`,
      'tests/property/c.test.ts': tag('A-001'),
      'tests/unit/helpers.ts': tag('NOT-001'),
      'tests/unit/node_modules/x.test.ts': tag('NOT-002'),
    });
    const tags = collectTags(root).sort((a, b) => a.file.localeCompare(b.file));
    expect(tags).toEqual([
      { id: 'A-001', line: 2, file: 'tests/integration/nested/b.spec.ts', layer: 'integration' },
      { id: 'A-001', line: 1, file: 'tests/property/c.test.ts', layer: null },
      { id: 'A-001', line: 1, file: 'tests/unit/a.test.ts', layer: 'unit' },
    ]);
  });

  it('is report-only by default and fails on gaps with --strict', () => {
    const root = makeRepo({ [SPEC_PATH]: spec, 'tests/unit/a.test.ts': tag('A-001') });
    const lines: string[] = [];
    expect(main([], { root, log: (line) => lines.push(line) })).toBe(0);
    expect(lines).toContain('  A-001: missing integration');
    expect(lines.at(-1)).toContain('report-only');
    expect(main(['--strict'], { root, log: () => {} })).toBe(1);
  });

  it('fails --strict on unknown tags and passes when fully covered', () => {
    const covered = {
      [SPEC_PATH]: spec,
      'tests/unit/a.test.ts': tag('A-001'),
      'tests/integration/b.test.ts': tag('A-001'),
    };
    expect(main(['--strict'], { root: makeRepo(covered), log: () => {} })).toBe(0);
    const withUnknown = makeRepo({ ...covered, 'tests/e2e/c.test.ts': tag('GONE-001') });
    expect(main(['--strict'], { root: withUnknown, log: () => {} })).toBe(1);
  });

  it('exits 1 when the spec is missing or invalid, even without --strict', () => {
    const lines: string[] = [];
    expect(main([], { root: makeRepo({ 'tests/unit/a.test.ts': '' }), log: (l) => lines.push(l) })).toBe(1);
    expect(lines[0]).toContain('cannot read');
    const invalid = makeRepo({ [SPEC_PATH]: specText([entry({ status: 'done' })]), 'tests/unit/a.test.ts': '' });
    expect(main([], { root: invalid, log: () => {} })).toBe(1);
  });

  it('prints usage for --help (exit 0) and unknown flags (exit 2)', () => {
    const lines: string[] = [];
    expect(main(['--help'], { log: (l) => lines.push(l) })).toBe(0);
    expect(main(['--bogus'], { log: (l) => lines.push(l) })).toBe(2);
    expect(lines.filter((l) => l.startsWith('Usage:'))).toHaveLength(2);
  });
});

describe('committed spec', () => {
  it('tests/spec/behaviours.yaml parses with no validation errors', async () => {
    const { behaviours, errors } = parseSpec(await Bun.file(join(REPO_ROOT, SPEC_PATH)).text());
    expect(errors).toEqual([]);
    expect(behaviours.length).toBeGreaterThan(0);
  });
});
