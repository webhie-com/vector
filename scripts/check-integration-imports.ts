// VEC-116 (test authoring rules, VEC-110 rule 3): integration tests reach Vector only through
// the package's public entry points and never mock Vector's own modules, so a passing
// integration test says something about what users get.
//
//   bun run scripts/check-integration-imports.ts
//
// Every test file under SCANNED_DIRS is checked, together with the files under tests/ it
// imports (transitively, so a helper cannot launder an internal import). A file fails when it:
// - imports a src/ module that is not a public entry point (static and type-only imports,
//   re-exports, `import()` and `require()` all count);
// - calls `mock.module()` on a Vector module (any src/ path, or a `vector-framework` specifier);
// - calls `spyOn()` on a value imported from a Vector module.
// Test files waiting for the ticket that rewrites them are listed in PENDING; an entry whose
// file passes (or no longer exists) fails as stale, so the list only shrinks.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

/** package.json `exports` subpath -> the source file it is built from (scripts/build-bundles.ts). */
export const PUBLIC_ENTRIES: Readonly<Record<string, string>> = {
  '.': 'src/index.ts',
  './static': 'src/static.ts',
  './checkpoint': 'src/checkpoint/index.ts',
  './types': 'src/types/index.ts',
  './errors': 'src/errors/index.ts',
  './cache/redis': 'src/cache/redis.ts',
  './graphql': 'src/graphql/index.ts',
};

/** The directories `bun run test:coverage:integration` runs: the integration layer. */
export const SCANNED_DIRS = ['tests/integration', 'tests/harness'] as const;

export interface PendingEntry {
  file: string;
  ticket: string;
}

const pendingOn = (ticket: string, files: string[]): PendingEntry[] => files.map((file) => ({ file, ticket }));

/** Test files that still break the rule, each with the ticket that rewrites it. */
export const PENDING: readonly PendingEntry[] = [
  // GraphQL-over-HTTP and OpenAPI serving.
  ...pendingOn('VEC-116 part 2', [
    'tests/integration/graphql/compiled-binary.test.ts',
    'tests/integration/graphql/server.test.ts',
    'tests/integration/server/openapi-server-caching.test.ts',
    'tests/integration/server/openapi-server-conflicts.test.ts',
    'tests/integration/server/openapi-server-docs.test.ts',
    'tests/integration/server/openapi-server-openapi.test.ts',
    'tests/integration/server/openapi-server-security.test.ts',
  ]),
  // Checkpoints (experimental), with real child processes.
  ...pendingOn(
    'VEC-117',
    [
      'aot-checkpoint',
      'bundler',
      'cache-key-override',
      'entrypoint',
      'forwarder-published-child',
      'forwarder',
      'gateway',
      'graphql',
      'manager-cli-flows',
      'manager-core',
      'manager-publish',
      'materializer',
      'opt-in-static',
      'parity',
      'process-manager-child-regressions',
      'process-manager-regression',
      'process-manager',
      'resolver-singleflight',
      'resolver',
      'route-groups',
      'version',
    ].map((name) => `tests/integration/checkpoint/${name}.test.ts`)
  ),
];

export interface Violation {
  /** The test file the violation was reached from. */
  file: string;
  /** Files under tests/ between `file` and `at` (empty when `at` is `file`). */
  via: string[];
  /** The file and line that break the rule. */
  at: string;
  line: number;
  message: string;
}

export interface CheckResult {
  checked: number;
  violations: Violation[];
  /** PENDING entries to remove. */
  stale: string[];
}

const toPosix = (path: string): string => path.split(sep).join('/');
const isTestFile = (path: string): boolean => /\.test\.tsx?$/.test(path);
const SOURCE_EXTENSIONS = ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.js'];

type Target =
  | { kind: 'vector'; module: string; isPublic: boolean }
  | { kind: 'tests'; file: string }
  | { kind: 'other' };

/** Where `specifier`, imported from `fromFile` (absolute), points. */
export function resolveTarget(specifier: string, fromFile: string, root: string): Target {
  if (specifier === 'vector-framework' || specifier.startsWith('vector-framework/')) {
    return { kind: 'vector', module: specifier, isPublic: true };
  }
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) return { kind: 'other' };
  const base = resolve(dirname(fromFile), specifier);
  const candidates = SOURCE_EXTENSIONS.map((extension) => base + extension);
  if (base.endsWith('.js')) candidates.push(`${base.slice(0, -3)}.ts`);
  const file = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  const path = toPosix(relative(root, file ?? base));
  if (path.startsWith('src/')) {
    return { kind: 'vector', module: path, isPublic: Object.values(PUBLIC_ENTRIES).includes(path) };
  }
  return file && path.startsWith('tests/') && /\.tsx?$/.test(path) ? { kind: 'tests', file } : { kind: 'other' };
}

interface Finding {
  line: number;
  specifier: string;
  what: 'import' | 'mock' | 'spy';
  /** For `spy`: the identifier spied on. */
  name?: string;
}

/** Module references, `mock.module()` calls and `spyOn()` targets in one source file. */
export function scanSource(source: string, fileName = 'source.ts'): Finding[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const findings: Finding[] = [];
  const bindings = new Map<string, string>();
  const spies: { name: string; line: number }[] = [];
  const stringArg = (call: ts.CallExpression): string | undefined => {
    const first = call.arguments[0];
    return first && ts.isStringLiteralLike(first) ? first.text : undefined;
  };

  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const specifier = (node.moduleSpecifier as ts.StringLiteral).text;
      findings.push({ line: lineOf(node), specifier, what: 'import' });
      const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
      if (clause?.name) bindings.set(clause.name.text, specifier);
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) bindings.set(named.name.text, specifier);
      if (named && ts.isNamedImports(named)) for (const el of named.elements) bindings.set(el.name.text, specifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const specifier = (node.moduleReference.expression as ts.StringLiteral).text;
      findings.push({ line: lineOf(node), specifier, what: 'import' });
      bindings.set(node.name.text, specifier);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const specifier = stringArg(node);
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if ((callee.kind === ts.SyntaxKind.ImportKeyword || isRequire) && specifier !== undefined) {
        findings.push({ line: lineOf(node), specifier, what: 'import' });
      }
      const isMockModule =
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'module' &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'mock';
      if (isMockModule && specifier !== undefined) findings.push({ line: lineOf(node), specifier, what: 'mock' });
      const isSpyOn =
        (ts.isIdentifier(callee) && callee.text === 'spyOn') ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'spyOn');
      // `spyOn(Imported.prototype as any, ...)`: the identifier at the root of the target.
      let target = node.arguments[0];
      while (
        target &&
        (ts.isPropertyAccessExpression(target) ||
          ts.isElementAccessExpression(target) ||
          ts.isParenthesizedExpression(target) ||
          ts.isAsExpression(target) ||
          ts.isSatisfiesExpression(target) ||
          ts.isNonNullExpression(target) ||
          ts.isTypeAssertionExpression(target))
      ) {
        target = target.expression;
      }
      if (isSpyOn && target && ts.isIdentifier(target)) spies.push({ name: target.text, line: lineOf(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  for (const spy of spies) {
    const specifier = bindings.get(spy.name);
    if (specifier !== undefined) findings.push({ line: spy.line, specifier, what: 'spy', name: spy.name });
  }
  return findings;
}

function listTestFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((entry) => join(dir, entry))
    .filter((path) => isTestFile(path) && statSync(path).isFile())
    .sort();
}

/** Checks every test file under `root`'s SCANNED_DIRS. */
export function checkIntegrationImports(root: string, pending: readonly PendingEntry[] = PENDING): CheckResult {
  const cache = new Map<string, Finding[]>();
  const findingsOf = (file: string): Finding[] => {
    let findings = cache.get(file);
    if (!findings) {
      findings = scanSource(readFileSync(file, 'utf8'), file);
      cache.set(file, findings);
    }
    return findings;
  };
  const rel = (file: string): string => toPosix(relative(root, file));

  const roots = SCANNED_DIRS.flatMap((dir) => listTestFiles(join(root, dir)));
  const violationsOf = (testFile: string): Violation[] => {
    const found: Violation[] = [];
    const seen = new Set([testFile]);
    const queue: { file: string; via: string[] }[] = [{ file: testFile, via: [] }];
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { file, via } = next;
      for (const finding of findingsOf(file)) {
        const target = resolveTarget(finding.specifier, file, root);
        const report = (message: string) =>
          found.push({ file: rel(testFile), via, at: rel(file), line: finding.line, message });
        if (target.kind === 'tests' && finding.what === 'import' && !seen.has(target.file)) {
          seen.add(target.file);
          queue.push({ file: target.file, via: file === testFile ? [rel(target.file)] : [...via, rel(target.file)] });
        }
        if (target.kind !== 'vector') continue;
        if (finding.what === 'import' && !target.isPublic) {
          report(`imports ${target.module}, which is not a public entry point (package.json "exports")`);
        } else if (finding.what === 'mock') {
          report(`mocks the Vector module ${target.module} with mock.module()`);
        } else if (finding.what === 'spy') {
          report(`spies on \`${finding.name}\`, imported from the Vector module ${target.module}`);
        }
      }
    }
    return found;
  };

  const pendingFiles = new Set(pending.map((entry) => entry.file));
  const violations: Violation[] = [];
  const stale: string[] = [];
  const clean = new Set<string>();
  for (const testFile of roots) {
    const found = violationsOf(testFile);
    if (pendingFiles.has(rel(testFile))) {
      if (found.length === 0) clean.add(rel(testFile));
      continue;
    }
    violations.push(...found);
  }
  for (const entry of pending) {
    if (!roots.some((file) => rel(file) === entry.file)) {
      stale.push(`${entry.file} (${entry.ticket}) is not a test file under ${SCANNED_DIRS.join(' or ')}; remove it`);
    } else if (clean.has(entry.file)) {
      stale.push(`${entry.file} (${entry.ticket}) now follows the rule; remove it from PENDING`);
    }
  }
  return { checked: roots.length, violations, stale };
}

export function formatViolation(violation: Violation): string {
  const chain = violation.via.length > 0 ? ` (via ${violation.via.join(' -> ')})` : '';
  return `${violation.at}:${violation.line}: ${violation.message}${violation.at === violation.file ? '' : `; reached from ${violation.file}${chain}`}`;
}

if (import.meta.main) {
  const prefix = '[check-integration-imports]';
  const result = checkIntegrationImports(resolve(process.cwd()));
  console.log(`${prefix} ${result.checked} test files under ${SCANNED_DIRS.join(', ')} (${PENDING.length} pending)`);
  for (const violation of result.violations) console.error(`${prefix} ${formatViolation(violation)}`);
  for (const message of result.stale) console.error(`${prefix} stale PENDING entry: ${message}`);
  if (result.violations.length > 0 || result.stale.length > 0) {
    console.error(
      `${prefix} FAILED: integration tests import only public entry points (${Object.values(PUBLIC_ENTRIES).join(', ')}) and never mock Vector modules (VEC-110 rule 3).`
    );
    process.exit(1);
  }
  console.log(`${prefix} OK`);
}
