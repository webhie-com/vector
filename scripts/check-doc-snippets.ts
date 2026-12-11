import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

export interface Snippet {
  // Markdown file as passed in (relative to `baseDir`, e.g. `docs/routing.md`).
  file: string;
  // 1-based line of the opening ```ts fence; failures are reported as `file.md:line`.
  line: number;
  code: string;
  skipped: boolean;
}

const OPEN_FENCE = /^```(?:ts|typescript)\s*$/;
const CLOSE_FENCE = /^```\s*$/;
const SKIP_MARKER = '// @doc-skip';

export function extractSnippets(content: string, file: string): Snippet[] {
  const lines = content.split('\n');
  const snippets: Snippet[] = [];
  let index = 0;

  while (index < lines.length) {
    const openLine = index + 1;
    if (!OPEN_FENCE.test(lines[index] ?? '')) {
      index += 1;
      continue;
    }

    index += 1;
    const body: string[] = [];
    while (index < lines.length && !CLOSE_FENCE.test(lines[index] ?? '')) {
      body.push(lines[index] ?? '');
      index += 1;
    }
    index += 1; // closing fence

    const firstLine = (body[0] ?? '').trim();
    snippets.push({
      file,
      line: openLine,
      code: body.join('\n'),
      skipped: firstLine.startsWith(SKIP_MARKER),
    });
  }

  return snippets;
}

export function findMarkdownFiles(repoRoot: string): string[] {
  const files = ['README.md'];
  const docsDir = join(repoRoot, 'docs');

  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), `${prefix}${entry.name}/`);
      } else if (entry.name.endsWith('.md')) {
        files.push(`${prefix}${entry.name}`);
      }
    }
  };

  walk(docsDir, 'docs/');
  return files;
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

function snippetBaseName(file: string): string {
  return file.replace(/\.md$/i, '').replace(/[^a-zA-Z0-9]+/g, '-');
}

export interface CheckOptions {
  repoRoot: string;
  // Markdown files to scan, relative to `baseDir` (default: README.md + docs/**/*.md).
  files?: string[];
  baseDir?: string;
  tmpDir?: string;
}

export interface CheckResult {
  errors: string[];
  checked: number;
  skipped: number;
  tmpDir: string;
}

// tsc reports `path/to/snippets/<name>.ts(line,col): error TSxxxx: message`.
const TSC_DIAGNOSTIC = /^(?:.*[\\/])?snippets[\\/]([^\\/]+)\.ts\((\d+),\d+\):\s*(error TS\d+:.*)$/;

export function parseTscOutput(output: string): Map<string, string[]> {
  const bySnippet = new Map<string, string[]>();
  for (const rawLine of output.split('\n')) {
    const match = TSC_DIAGNOSTIC.exec(rawLine.trim());
    if (!match) {
      continue;
    }
    const name = match[1] ?? '';
    const message = match[3] ?? '';
    const list = bySnippet.get(name);
    if (list) {
      list.push(message);
    } else {
      bySnippet.set(name, [message]);
    }
  }
  return bySnippet;
}

export function checkDocSnippets(options: CheckOptions): CheckResult {
  const repoRoot = resolve(options.repoRoot);
  const baseDir = resolve(options.baseDir ?? repoRoot);
  const files = options.files ?? findMarkdownFiles(repoRoot);

  const snippets: Snippet[] = [];
  for (const file of files) {
    snippets.push(...extractSnippets(readFileSync(join(baseDir, file), 'utf8'), file));
  }

  const compiled = snippets.filter((snippet) => !snippet.skipped);
  const skipped = snippets.length - compiled.length;
  // Temp dir lives under the repo's node_modules so snippets resolve the
  // repo's `zod` devDependency by normal upward node resolution.
  const cacheRoot = join(repoRoot, 'node_modules', '.cache');
  mkdirSync(cacheRoot, { recursive: true });
  const tmpDir = options.tmpDir ?? mkdtempSync(join(cacheRoot, 'vector-docs-check-'));
  const snippetsDir = join(tmpDir, 'snippets');
  mkdirSync(snippetsDir, { recursive: true });

  const nameByFile = new Map<string, Snippet>();
  compiled.forEach((snippet, ordinal) => {
    const name = `${snippetBaseName(snippet.file)}-${ordinal}`;
    nameByFile.set(name, snippet);
    writeFileSync(join(snippetsDir, `${name}.ts`), `${snippet.code}\n`, 'utf8');
  });

  const tsconfig = {
    extends: toPosix(join(repoRoot, 'tsconfig.json')),
    compilerOptions: {
      noEmit: true,
      // Snippets (temp dir) and path-mapped `src/index.ts` share no common
      // ancestor under `/tmp`; '/' contains both on POSIX and rootDir is
      // inert with noEmit anyway.
      rootDir: '/',
      // Root config enables these for src; doc snippets intentionally declare
      // sample values that are read nowhere.
      noUnusedLocals: false,
      noUnusedParameters: false,
      // Resolve `bun`/`node` types from the repo even though the tsconfig
      // lives in a temp directory.
      typeRoots: [toPosix(join(repoRoot, 'node_modules', '@types'))],
      paths: {
        'vector-framework': [toPosix(join(repoRoot, 'src', 'index.ts'))],
        'vector-framework/*': [toPosix(join(repoRoot, 'src', '*', 'index.ts'))],
        // `static` and `cache/redis` are file subpath exports, not directory indexes.
        'vector-framework/static': [toPosix(join(repoRoot, 'src', 'static.ts'))],
        'vector-framework/cache/redis': [toPosix(join(repoRoot, 'src', 'cache', 'redis.ts'))],
      },
    },
    include: ['snippets/**/*.ts'],
    // Root config excludes `node_modules`, which would match the temp dir
    // under `<repo>/node_modules/.cache/`; the snippets must be included.
    exclude: [],
  };

  const tsconfigPath = join(tmpDir, 'tsconfig.json');
  writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`, 'utf8');

  const proc = Bun.spawnSync({
    cmd: ['bun', 'x', 'tsc', '-p', tsconfigPath],
    cwd: repoRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const output = `${proc.stdout.toString()}${proc.stderr.toString()}`;
  const errors: string[] = [];
  for (const [name, messages] of parseTscOutput(output)) {
    const snippet = nameByFile.get(name);
    if (!snippet) {
      continue;
    }
    for (const message of messages) {
      errors.push(`${snippet.file}:${snippet.line}: ${message}`);
    }
  }

  if (errors.length === 0 && proc.exitCode !== 0) {
    errors.push(`${tsconfigPath}:0: tsc exited ${String(proc.exitCode)} without a parseable diagnostic:\n${output}`);
  }

  return { errors, checked: compiled.length, skipped, tmpDir };
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, '..');
  const result = checkDocSnippets({ repoRoot });

  try {
    for (const error of result.errors) {
      console.error(error);
    }

    if (result.errors.length > 0) {
      console.error(
        `docs:check failed: ${String(result.errors.length)} error(s) in ${String(result.checked)} snippet(s)`
      );
      process.exit(1);
    }

    console.log(`docs:check ok: ${String(result.checked)} snippet(s) compiled, ${String(result.skipped)} skipped`);
  } finally {
    rmSync(result.tmpDir, { recursive: true, force: true });
  }
}
