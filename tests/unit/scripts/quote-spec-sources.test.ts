import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  main as check,
  normalizeWhitespace,
  parseSpec,
  SPEC_PATH,
  validateSources,
} from '../../../scripts/check-behaviour-coverage';
import { main as quote } from '../../../scripts/quote-spec-sources';

const tempRoots: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'vec-quote-'));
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

const entryYaml = (id: string, statement: string, sources: string[]) =>
  [
    `  - id: ${id}`,
    '    area: area',
    `    statement: ${JSON.stringify(statement)}`,
    ...(sources.length === 1 ? [`    source: ${JSON.stringify(sources[0])}`] : ['    source:']),
    ...(sources.length === 1 ? [] : sources.map((source) => `      - ${JSON.stringify(source)}`)),
    '    layers: [unit]',
    '    status: experimental',
  ].join('\n');

const specYaml = (...entries: string[]) => ['# comment kept as is', 'behaviours:', ...entries, ''].join('\n');

function convert(root: string): { code: number; out: string; spec: string } {
  const lines: string[] = [];
  const code = quote(root, (line) => lines.push(line));
  return { code, out: lines.join('\n'), spec: readFileSync(join(root, SPEC_PATH), 'utf8') };
}

function checkOutput(root: string): { code: number; out: string } {
  const lines: string[] = [];
  const code = check([], { root, log: (line) => lines.push(line) });
  return { code, out: lines.join('\n') };
}

const sourcesOf = (spec: string) => new Map(parseSpec(spec).behaviours.map((b) => [b.id, b.source]));
const quoteText = (source: string | undefined) => normalizeWhitespace(source?.replace(/^[^:]+: /, '') ?? '');
const occurrences = (text: string, part: string) => normalizeWhitespace(text).split(part).length - 1;

const DOC = [
  '# Cache', // 1
  '', // 2
  'Cached entries expire after `ttl` seconds. A hit returns `304` when the client sends `If-None-Match`.', // 3
  'Entries are cloned on store and read.', // 4
  'Entries are cloned on store, never on read, when `clone: "store"` is set.', // 5
  '', // 6
  '```ts', // 7
  'cache: { ttl: 60 },', // 8
  '```', // 9
  '', // 10
  '```ts', // 11
  'cache: { ttl: 60 },', // 12
  'store: undefined,', // 13
  '```', // 14
].join('\n');

describe('quote-spec-sources', () => {
  it('rewrites each file:line source as a quote unique in the file, leaving every other line as it was', () => {
    const before = specYaml(
      entryYaml('A-001', 'Entries are cloned on store and read.', ['docs/cache.md:4', 'package.json#exports']),
      entryYaml('A-002', 'A cached entry expires after its ttl.', ['docs/cache.md:3']),
      entryYaml('A-003', 'With clone store, entries are cloned on store only.', ['docs/cache.md:5'])
    );
    const root = makeRepo({ [SPEC_PATH]: before, 'docs/cache.md': DOC });
    const { code, out, spec } = convert(root);
    expect(code).toBe(0);
    expect(out).toContain('rewrote 3 line source(s)');

    const changed = spec.split('\n').filter((line, i) => line !== before.split('\n')[i]);
    expect(changed).toHaveLength(3);
    expect(spec.split('\n')).toHaveLength(before.split('\n').length);
    const sources = sourcesOf(spec);
    expect(sources.get('A-001')?.[1]).toBe('package.json#exports');
    for (const [id, line] of [
      ['A-001', 4],
      ['A-002', 3],
      ['A-003', 5],
    ] as const) {
      const text = quoteText(sources.get(id)?.[0]);
      expect(sources.get(id)?.[0]).toStartWith('docs/cache.md: ');
      expect(normalizeWhitespace(DOC.split('\n')[line - 1] ?? '')).toContain(text);
      expect(occurrences(DOC, text)).toBe(1);
    }
    expect(validateSources(parseSpec(spec).behaviours, root)).toHaveLength(0);
  });

  it('quotes the part of the line that the entry statement is about', () => {
    const root = makeRepo({
      [SPEC_PATH]: specYaml(
        entryYaml('A-001', 'Entries expire after their ttl in seconds.', ['docs/cache.md:3']),
        entryYaml('A-002', 'A hit returns 304 for a matching If-None-Match.', ['docs/cache.md:3'])
      ),
      'docs/cache.md': DOC,
    });
    const sources = sourcesOf(convert(root).spec);
    expect('Cached entries expire after `ttl` seconds.').toContain(quoteText(sources.get('A-001')?.[0]));
    expect('A hit returns `304` when the client sends `If-None-Match`.').toContain(
      quoteText(sources.get('A-002')?.[0])
    );
  });

  it('quotes a line repeated verbatim elsewhere in the file in full', () => {
    const root = makeRepo({
      [SPEC_PATH]: specYaml(entryYaml('A-001', 'The ttl is 60.', ['docs/cache.md:12'])),
      'docs/cache.md': DOC,
    });
    const { code, spec } = convert(root);
    expect(code).toBe(0);
    expect(sourcesOf(spec).get('A-001')).toEqual(['docs/cache.md: cache: { ttl: 60 },']);
  });

  it('keeps every converted citation valid wherever a line is inserted into the file', () => {
    const lines = DOC.split('\n');
    const cited = lines.flatMap((text, i) => (text.trim() ? [i + 1] : []));
    const root = makeRepo({
      [SPEC_PATH]: specYaml(
        ...cited.map((line) => entryYaml(`A-${String(line).padStart(3, '0')}`, 'Statement.', [`docs/cache.md:${line}`]))
      ),
      'docs/cache.md': DOC,
    });
    const { code, spec } = convert(root);
    expect(code).toBe(0);
    const { behaviours } = parseSpec(spec);
    expect(behaviours).toHaveLength(cited.length);
    for (let at = 0; at <= lines.length; at++) {
      for (const inserted of ['Inserted line.', '']) {
        writeFileSync(join(root, 'docs/cache.md'), [...lines.slice(0, at), inserted, ...lines.slice(at)].join('\n'));
        expect(validateSources(behaviours, root)).toHaveLength(0);
      }
    }
  });

  it('leaves a blank, past-the-end or missing-file citation in place and exits 1', () => {
    const before = specYaml(
      entryYaml('A-001', 's', ['docs/cache.md:2']),
      entryYaml('A-002', 's', ['docs/cache.md:99']),
      entryYaml('A-003', 's', ['docs/gone.md:1']),
      entryYaml('A-004', 's', ['docs/cache.md:4'])
    );
    const root = makeRepo({ [SPEC_PATH]: before, 'docs/cache.md': DOC });
    const { code, out, spec } = convert(root);
    expect(code).toBe(1);
    expect(out).toContain('A-001: docs/cache.md:2 is blank or past the end');
    expect(out).toContain('A-002: docs/cache.md:99 is blank or past the end');
    expect(out).toContain('A-003: docs/gone.md:1 does not exist');
    const sources = sourcesOf(spec);
    expect(['A-001', 'A-002', 'A-003'].map((id) => sources.get(id)?.[0])).toEqual([
      'docs/cache.md:2',
      'docs/cache.md:99',
      'docs/gone.md:1',
    ]);
    expect(sources.get('A-004')?.[0]).toStartWith('docs/cache.md: ');
  });

  it('drafted as file:line, a citation survives inserted lines and fails once its text changes', () => {
    const root = makeRepo({
      [SPEC_PATH]: specYaml(entryYaml('A-001', 'Entries are cloned on store and read.', ['docs/cache.md:4'])),
      'docs/cache.md': DOC,
    });
    expect(checkOutput(root).code).toBe(1);
    expect(convert(root).code).toBe(0);
    expect(checkOutput(root).code).toBe(0);

    writeFileSync(join(root, 'docs/cache.md'), `# Intro\n\nA new section.\n\n${DOC}`);
    expect(checkOutput(root).code).toBe(0);

    writeFileSync(join(root, 'docs/cache.md'), DOC.replace('cloned on store and read', 'shared by reference'));
    const drifted = checkOutput(root);
    expect(drifted.code).toBe(1);
    expect(drifted.out).toContain('A-001: docs/cache.md no longer contains');
  });
});
