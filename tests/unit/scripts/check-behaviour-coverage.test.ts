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
  validateSources,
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
  source: 'docs/x.md: A documented promise',
  layers: ['unit'],
  status: 'active',
  ...overrides,
});

const specText = (entries: unknown[]) => JSON.stringify({ behaviours: entries });

const behaviour = (
  id: string,
  layers: Behaviour['layers'],
  status = 'active',
  source = ['docs/x.md: A documented promise']
): Behaviour => ({
  id,
  area: 'area',
  statement: 's',
  source,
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

function run(argv: string[], root: string): { code: number; out: string } {
  const lines: string[] = [];
  const code = main(argv, { root, log: (line) => lines.push(line) });
  return { code, out: lines.join('\n') };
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
        source: ['docs/x.md: A documented promise'],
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

  it('rejects empty layers, duplicate layers, non-mapping entries and duplicate ids', () => {
    const { behaviours, errors } = parseSpec(
      specText([
        entry({ layers: [] }),
        entry({ id: 'AREA-002', layers: ['unit', 'unit'] }),
        'oops',
        entry({ id: 'AREA-002' }),
      ])
    );
    expect(errors).toEqual([
      'behaviours[0] (AREA-001): "layers" must be a non-empty list of unit | integration | e2e',
      'behaviours[1] (AREA-002): "layers" contains duplicates',
      'behaviours[2]: expected a mapping',
    ]);
    // A rejected entry does not reserve its ID: the later valid AREA-002 is accepted.
    expect(behaviours.map((b) => b.id)).toEqual(['AREA-002']);
    expect(parseSpec(specText([entry(), entry()])).errors).toEqual(['behaviours[1] (AREA-001): duplicate id']);
  });

  it('rejects a file:line reference in a statement or question, and allows other colon-number text', () => {
    const cited = ['docs/routing.md:239', 'CHANGELOG.md:160', 'src/core/router.ts:12', 'tests/spec/behaviours.yaml:3'];
    for (const reference of cited) {
      const { errors } = parseSpec(
        specText([
          entry({ statement: `As ${reference} says.` }),
          entry({ id: 'AREA-002', question: `See ${reference}?` }),
        ])
      );
      expect(errors).toEqual([
        `behaviours[0] (AREA-001): "statement" cites ${reference}; name the file and quote its text instead`,
        `behaviours[1] (AREA-002): "question" cites ${reference}; name the file and quote its text instead`,
      ]);
    }
    const allowed = 'Listens on `127.0.0.1:3000` and `http://localhost:8080`; docs/routing.md says so (`a:1`).';
    expect(parseSpec(specText([entry({ statement: allowed, question: allowed })])).errors).toHaveLength(0);
  });

  it('reports invalid YAML and a missing top-level list instead of throwing', () => {
    expect(parseSpec('behaviours: [').errors[0]).toStartWith('invalid YAML');
    expect(parseSpec('other: []').errors).toEqual(['top-level "behaviours" list is missing']);
    expect(parseSpec('').errors).toEqual(['top-level "behaviours" list is missing']);
  });
});

describe('validateSources', () => {
  const doc = [
    '# Caching',
    '',
    'A cached route returns `304` when the',
    'request carries a matching `If-None-Match`.',
    'Entries expire after `ttl` seconds.',
  ].join('\n');
  const cites = (...source: string[]) => [behaviour('A-001', ['unit'], 'active', source)];

  it('accepts a quote found anywhere in its file, whitespace and line breaks collapsed, and ignores other kinds', () => {
    const root = makeRepo({ 'docs/x.md': doc });
    const sources = cites(
      'docs/x.md: Entries expire after `ttl` seconds.',
      'docs/x.md: returns `304` when the request carries a matching',
      'docs/x.md:   `304`   when\tthe ',
      'cli: vector --help',
      'package.json#bin',
      'type vector-framework#CacheOptions'
    );
    expect(validateSources(sources, root)).toHaveLength(0);
  });

  const STALE = '; update the quote, and the statement if the promise changed';

  it('flags a quote its file does not contain, a missing file, and a file:line source', () => {
    const root = makeRepo({ 'docs/x.md': doc });
    expect(
      validateSources(cites('docs/x.md: returns `200` when', 'docs/gone.md: anything', 'docs/x.md:3'), root)
    ).toEqual([
      `A-001: docs/x.md no longer contains "returns \`200\` when"${STALE}`,
      'A-001: docs/gone.md does not exist',
      'A-001: docs/x.md:3 cites a line number; run `bun run scripts/quote-spec-sources.ts` to quote it',
    ]);
  });

  it('flags every other source that starts with a file name and a colon', () => {
    const root = makeRepo({ 'docs/x.md': doc });
    const malformed = ['docs/x.md:3-4', 'docs/x.md:L3', 'docs/x.md:Entries expire', 'docs/x.md: ', 'docs/x.md:  \t'];
    expect(validateSources(cites(...malformed), root)).toEqual(
      malformed.map((source) => `A-001: "${source}" is not \`<file>: <quote>\``)
    );
  });

  it('keeps every citation valid when lines are inserted around the quoted text or it is rewrapped', () => {
    const sources = cites('docs/x.md: returns `304` when the request', 'docs/x.md: Entries expire after `ttl`');
    const edited = [
      '# Caching',
      '',
      'New paragraph above.',
      '',
      'Another one, with a list:',
      '- one',
      '- two',
      '',
      'A cached route returns `304`',
      'when the request carries a matching `If-None-Match`. Entries expire after `ttl` seconds.',
    ].join('\n');
    expect(validateSources(sources, makeRepo({ 'docs/x.md': doc }))).toHaveLength(0);
    expect(validateSources(sources, makeRepo({ 'docs/x.md': edited }))).toHaveLength(0);
  });

  it('catches a drifted citation: the cited text changed while every line stays non-blank', () => {
    const sources = cites('docs/x.md: returns `304` when the');
    expect(validateSources(sources, makeRepo({ 'docs/x.md': doc }))).toHaveLength(0);
    // Same line count, same line non-blank: only the first word of the quote changes, or only the last.
    for (const [from, to] of [
      ['returns `304` when', 'sends `304` when'],
      ['`304` when the', '`304` when a'],
    ] as const) {
      const drifted = makeRepo({ 'docs/x.md': doc.replace(from, to) });
      expect(validateSources(sources, drifted)).toEqual([
        `A-001: docs/x.md no longer contains "returns \`304\` when the"${STALE}`,
      ]);
    }
  });
});

describe('extractTags', () => {
  it('reads every spec-shaped ID on a tag line', () => {
    const source = ['import x;', `  ${tag('CTX-001')}`, 'it("a", () => {});', tag('CTX-002 CTX-003, CTX-004')].join(
      '\n'
    );
    expect(extractTags(source)).toEqual({
      tags: [
        { id: 'CTX-001', line: 2 },
        { id: 'CTX-002', line: 4 },
        { id: 'CTX-003', line: 4 },
        { id: 'CTX-004', line: 4 },
      ],
      malformed: [],
    });
  });

  it('reports non-ID tokens and empty tags as malformed, keeping the valid IDs', () => {
    const { tags, malformed } = extractTags(`${tag('CTX-001 covers the happy path')}\n${tag('')}`);
    expect(tags).toEqual([{ id: 'CTX-001', line: 1 }]);
    expect(malformed.map((m) => [m.line, m.token])).toEqual([
      [1, 'covers'],
      [1, 'the'],
      [1, 'happy'],
      [1, 'path'],
      [2, ''],
    ]);
  });

  it('only recognises // line comments', () => {
    expect(extractTags(`/* ${AT}behaviour CTX-001 */\n// behaviour CTX-002\n// ${AT}behaviours CTX-003`)).toEqual({
      tags: [],
      malformed: [],
    });
  });
});

describe('layerForFile', () => {
  it('maps each test directory to its layer', () => {
    expect(layerForFile('tests/unit/a.test.ts')).toBe('unit');
    expect(layerForFile('tests/property/a.test.ts')).toBe('unit');
    expect(layerForFile('tests/types/route.test-d.ts')).toBe('unit');
    expect(layerForFile('tests/integration/deep/b.test.ts')).toBe('integration');
    expect(layerForFile('tests\\e2e\\c.test.ts')).toBe('e2e');
    expect(layerForFile('tests/contract/d.test.ts')).toBe('e2e');
  });

  it('returns null outside the mapped directories', () => {
    expect(layerForFile('tests/support/a.test.ts')).toBeNull();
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

  it('does not require coverage for experimental or known-bug behaviours', () => {
    const behaviours = [behaviour('A-001', ['unit'], 'experimental'), behaviour('A-002', ['unit'], 'known-bug: VEC-1')];
    expect(computeCoverage(behaviours, []).missing).toEqual([]);
  });

  it('reports unknown IDs, and tags at a layer the entry does not list as off-layer', () => {
    const behaviours = [behaviour('A-001', ['unit'])];
    const result = computeCoverage(behaviours, [
      tagAt('A-001', 'unit'),
      tagAt('A-001', 'e2e', 'tests/e2e/x.test.ts'),
      tagAt('A-001', null, 'tests/support/s.test.ts'),
      tagAt('Z-999', 'unit'),
    ]);
    expect(result.missing).toEqual([]);
    expect(result.offLayer.map((t) => t.file)).toEqual(['tests/e2e/x.test.ts']);
    expect(result.unknown.map((t) => t.id)).toEqual(['Z-999']);
  });
});

describe('formatReport', () => {
  const behaviours = [behaviour('A-001', ['unit', 'e2e']), behaviour('A-002', ['unit'], 'known-bug: VEC-7')];
  const tags = [tagAt('A-001', 'unit'), tagAt('A-002', 'e2e', 'tests/e2e/b.test.ts')];
  const input = { behaviours, tags, malformed: [], staleSources: [], result: computeCoverage(behaviours, tags) };

  it('prints only the summary by default', () => {
    const lines = formatReport(input);
    expect(lines[0]).toContain('2 behaviours (1 active, 0 experimental, 1 known-bug); 2 tags in 2 test files');
    expect(lines[1]).toContain('active layer coverage: unit 1/1, integration 0/0, e2e 0/1');
    expect(lines[2]).toContain('errors (always fail): 0 unknown IDs, 0 malformed tags, 0 stale sources');
    expect(lines[3]).toContain('gaps (fail with --strict): 1 active behaviours lack a tagged test');
    expect(lines[4]).toContain('warnings: 1 off-layer tags, 0 open questions');
    expect(lines.join('\n')).not.toContain('A-001: e2e');
  });

  it('lists missing tests, off-layer warnings and open questions with verbose', () => {
    const withQuestion = {
      ...input,
      behaviours: [{ ...behaviours[0]!, question: 'Still open?' }, behaviours[1]!],
    };
    const summary = formatReport(withQuestion).join('\n');
    expect(summary).toContain('warnings: 1 off-layer tags, 1 open questions');
    expect(summary).not.toContain('Still open?');

    const out = formatReport(withQuestion, true).join('\n');
    expect(out).toContain('  A-001: e2e');
    expect(out).toContain('  tests/e2e/b.test.ts:1: A-002 (e2e)');
    expect(out).toContain('  A-001: Still open?');
  });
});

describe('collectTags and main', () => {
  const spec = specText([
    entry({ id: 'A-001', layers: ['unit', 'integration'], source: 'docs/x.md: A documented promise' }),
  ]);
  const base = { [SPEC_PATH]: spec, 'docs/x.md': 'A documented promise.' };

  it('collects tags from test files only, with their layer', () => {
    const root = makeRepo({
      'tests/unit/a.test.ts': tag('A-001'),
      'tests/integration/nested/b.spec.ts': `\n${tag('A-001')}`,
      'tests/contract/c.test.ts': `${tag('A-001 oops')}`,
      'tests/types/d.test-d.ts': tag('A-001'),
      'tests/integration/never-run.test-d.ts': tag('NOT-003'),
      'tests/unit/helpers.ts': tag('NOT-001'),
      'tests/unit/node_modules/x.test.ts': tag('NOT-002'),
    });
    const { tags, malformed } = collectTags(root);
    expect(tags.sort((a, b) => a.file.localeCompare(b.file))).toEqual([
      { id: 'A-001', line: 1, file: 'tests/contract/c.test.ts', layer: 'e2e' },
      { id: 'A-001', line: 2, file: 'tests/integration/nested/b.spec.ts', layer: 'integration' },
      { id: 'A-001', line: 1, file: 'tests/types/d.test-d.ts', layer: 'unit' },
      { id: 'A-001', line: 1, file: 'tests/unit/a.test.ts', layer: 'unit' },
    ]);
    expect(malformed).toEqual([{ file: 'tests/contract/c.test.ts', line: 1, token: 'oops' }]);
  });

  it('is report-only by default and fails on gaps with --strict', () => {
    const root = makeRepo({ ...base, 'tests/unit/a.test.ts': tag('A-001') });
    const report = run([], root);
    expect(report.code).toBe(0);
    expect(report.out).toContain('report-only');
    expect(run(['--strict'], root).code).toBe(1);
    expect(run(['--verbose'], root).out).toContain('  A-001: integration');
  });

  it('passes --strict when covered, even with an off-layer warning', () => {
    const root = makeRepo({
      ...base,
      'tests/unit/a.test.ts': tag('A-001'),
      'tests/property/p.test.ts': tag('A-001'),
      'tests/integration/b.test.ts': tag('A-001'),
      'tests/e2e/c.test.ts': tag('A-001'),
    });
    const report = run(['--strict'], root);
    expect(report.code).toBe(0);
    expect(report.out).toContain('warnings: 1 off-layer tags');
    expect(report.out).toContain('OK');
  });

  const covered = { ...base, 'tests/unit/a.test.ts': tag('A-001'), 'tests/integration/b.test.ts': tag('A-001') };

  it.each([
    ['an unknown ID', { 'tests/e2e/c.test.ts': tag('GONE-001') }, 'GONE-001'],
    ['a malformed tag', { 'tests/e2e/c.test.ts': tag('A-001, see docs') }, '"see"'],
  ])('lists %s and fails even without --strict', (_name, extra, detail) => {
    const report = run([], makeRepo({ ...covered, ...extra }));
    expect(report.code).toBe(1);
    expect(report.out).toContain(detail);
  });

  it('lists a stale source and fails even without --strict', () => {
    const report = run([], makeRepo({ ...covered, 'docs/x.md': 'A revised promise.' }));
    expect(report.code).toBe(1);
    expect(report.out).toContain('A-001: docs/x.md no longer contains "A documented promise"');
    expect(run([], makeRepo(covered)).code).toBe(0);
  });

  it('exits 1 when the spec is missing or invalid, even without --strict', () => {
    const missing = run([], makeRepo({ 'tests/unit/a.test.ts': '' }));
    expect(missing.code).toBe(1);
    expect(missing.out).toContain('cannot read');
    const invalid = makeRepo({ [SPEC_PATH]: specText([entry({ status: 'done' })]), 'tests/unit/a.test.ts': '' });
    expect(run([], invalid).code).toBe(1);
  });

  it('prints usage for --help (exit 0) and unknown flags (exit 2)', () => {
    const root = makeRepo({});
    const help = run(['--help'], root);
    expect(help.code).toBe(0);
    expect(help.out).toStartWith('Usage:');
    const bogus = run(['--bogus'], root);
    expect(bogus.code).toBe(2);
    expect(bogus.out).toContain('Usage:');
  });
});

describe('committed spec', () => {
  it('tests/spec/behaviours.yaml is valid and every file it quotes still contains the quote', async () => {
    const { behaviours, errors } = parseSpec(await Bun.file(join(REPO_ROOT, SPEC_PATH)).text());
    expect(errors).toEqual([]);
    expect(behaviours.length).toBeGreaterThan(0);
    expect(validateSources(behaviours, REPO_ROOT)).toEqual([]);
  });
});
