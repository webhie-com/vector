import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { normalizeWhitespace, parseSpec, SPEC_PATH } from './check-behaviour-coverage';

// VEC-134: rewrites each `file:line` source in tests/spec/behaviours.yaml as a `file: quote` source, quoting a few
// words of that line that occur nowhere else in the file. It prefers the words the entry's statement uses, so the
// quote is the part of the line the entry relies on. A quote never spans lines, so inserting lines can't split it.
// Line numbers are read against the files as they are now.
//
//   bun run scripts/quote-spec-sources.ts
//
// Prints every rewrite: check that each quote is the text the entry means. Exits 1 when a cited line is blank, past
// the end or in a missing file; those sources are left as they are.

const LINE_SOURCE_ITEM = /^(\s*(?:- |source: ))"([\w./-]+\.\w+):(\d+)"\s*$/;
const ID_LINE = /^\s*- id: (\S+)/;
const MIN_WORDS = 4;
const MAX_WORDS = 8;
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'are', 'not', 'from', 'when', 'its', 'any']);

const words = (text: string) => text.split(/\s+/).filter(Boolean);
/** Lower-cased words of 3+ characters, keeping inner dots and hyphens (`ctx.cache`, `no-watch`), minus stop words. */
const terms = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[a-z0-9_$@]+(?:[.-][a-z0-9_$@]+)*/g) ?? []).filter(
      (term) => term.length >= 3 && !STOP_WORDS.has(term)
    )
  );

function occurrences(text: string, quote: string): number {
  let count = 0;
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) count += 1;
  return count;
}

/**
 * Picks a quote from line `line` (1-based) of `file`: a run of its words that occurs once in the file. Among runs of
 * up to MAX_WORDS words (longer only when no shorter run is unique) it takes the one sharing the most terms with
 * `statement`, then one with balanced backticks, then the shortest and earliest. A line repeated verbatim elsewhere
 * (a code sample, a list item) has no unique run, so it is quoted whole. `null` for a blank line or past the end.
 */
function pickQuote(file: string, line: number, statement: string): string | null {
  const own = words(file.split('\n')[line - 1] ?? '');
  if (own.length === 0) return null;
  const text = normalizeWhitespace(file);
  const wanted = terms(statement);
  let best: { quote: string; score: number } | null = null;
  for (let size = Math.min(MIN_WORDS, own.length); size <= own.length && !(best && size > MAX_WORDS); size++) {
    for (let start = 0; start + size <= own.length; start++) {
      const quote = own
        .slice(start, start + size)
        .join(' ')
        .replace(/[\s,;:(]+$/, '');
      if (quote === '' || occurrences(text, quote) !== 1) continue;
      const shared = [...terms(quote)].filter((term) => wanted.has(term)).length;
      const score = shared * 2 + (quote.split('`').length % 2);
      if (!best || score > best.score) best = { quote, score };
    }
  }
  return best?.quote ?? own.join(' ');
}

/** Rewrites the `file:line` sources of the spec under `root`; returns the exit code. */
export function main(root = process.cwd(), log: (line: string) => void = console.log): number {
  const base = resolve(root);
  const specPath = join(base, SPEC_PATH);
  const spec = readFileSync(specPath, 'utf8');
  const statements = new Map(parseSpec(spec).behaviours.map((b) => [b.id, b.statement]));
  const files = new Map<string, string | null>();
  let id = '';
  let rewritten = 0;
  let failed = 0;
  const out = spec.split('\n').map((text) => {
    id = ID_LINE.exec(text)?.[1] ?? id;
    const match = LINE_SOURCE_ITEM.exec(text);
    if (!match) return text;
    const [, prefix = '', file = '', line = ''] = match;
    if (!files.has(file)) {
      const path = join(base, file);
      files.set(file, existsSync(path) ? readFileSync(path, 'utf8') : null);
    }
    const content = files.get(file) ?? null;
    const quote = content === null ? null : pickQuote(content, Number(line), statements.get(id) ?? '');
    if (quote === null) {
      failed += 1;
      log(`${id}: ${file}:${line} ${content === null ? 'does not exist' : 'is blank or past the end'}; fix it by hand`);
      return text;
    }
    rewritten += 1;
    log(`${id}: ${file}:${line} -> ${quote}`);
    return `${prefix}${JSON.stringify(`${file}: ${quote}`)}`;
  });
  if (rewritten > 0) writeFileSync(specPath, out.join('\n'));
  log(`rewrote ${rewritten} line source(s) in ${SPEC_PATH}${failed > 0 ? `; ${failed} left to fix by hand` : ''}`);
  return failed > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main());
}
