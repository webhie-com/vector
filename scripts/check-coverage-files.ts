import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

// Blocking (VEC-41): lists `src/**/*.ts` files (excluding pure type modules) that never
// appear as an `SF:` record in the unit layer's coverage/unit/lcov.info (VEC-113), and
// fails with exit 1 when any runtime source file is missing from the report.
function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      files.push(...walk(fullPath));
    } else if (fullPath.endsWith('.ts') && !fullPath.endsWith('.d.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * Returns true when TypeScript source contains only compile-time declarations
 * (no runtime exports such as functions, classes, constants, enums, or value re-exports).
 */
export function isTypeOnlySource(source: string): boolean {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  if (/\bexport\s+(async\s+)?(function|class|const|let|var|enum|default)\b/.test(stripped)) {
    return false;
  }
  // Value re-exports (`export { x }`, `export * from`) emit runtime bindings;
  // `export type { x }` and `export type * from` do not.
  if (/\bexport\s+\{/.test(stripped) || /\bexport\s+\*/.test(stripped)) {
    return false;
  }
  return /\bexport\s+(interface|type|declare\s+namespace)\b/.test(stripped);
}

export function isTypeOnlyModule(relativePath: string, root: string = resolve(process.cwd())): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  const fullPath = normalized.startsWith('src/') ? join(root, normalized) : join(root, 'src', normalized);

  try {
    return isTypeOnlySource(readFileSync(fullPath, 'utf8'));
  } catch {
    return false;
  }
}

export interface CheckCoverageFilesOptions {
  root?: string;
  srcDir?: string;
  lcovFile?: string;
}

export interface CheckCoverageFilesResult {
  missing: string[];
  error?: string;
}

export function checkCoverageFiles(options: CheckCoverageFilesOptions = {}): CheckCoverageFilesResult {
  const root = resolve(options.root ?? process.cwd());
  const srcDir = resolve(root, options.srcDir ?? 'src');
  const lcovFile = resolve(root, options.lcovFile ?? join('coverage', 'unit', 'lcov.info'));

  if (!existsSync(lcovFile)) {
    return {
      missing: [],
      error: `Missing "${lcovFile}". Run \`bun run test:coverage:unit\` first.`,
    };
  }

  const normalizedRootPrefix = `${root.replace(/\\/g, '/')}/`;
  const covered = new Set<string>();
  for (const line of readFileSync(lcovFile, 'utf8').split('\n')) {
    if (line.startsWith('SF:')) {
      const raw = line.slice(3).trim().replace(/\\/g, '/');
      const normalized = raw.startsWith(normalizedRootPrefix) ? relative(root, raw).split(sep).join('/') : raw;
      covered.add(normalized);
    }
  }

  const missing: string[] = [];
  for (const file of walk(srcDir).sort()) {
    const normalized = relative(root, file).split(sep).join('/');
    if (isTypeOnlyModule(normalized, root) || covered.has(normalized)) {
      continue;
    }
    missing.push(normalized);
  }

  return { missing };
}

if (import.meta.main) {
  const result = checkCoverageFiles();

  if (result.error) {
    console.error(`[check-coverage-files] ${result.error}`);
    process.exit(1);
  }

  if (result.missing.length === 0) {
    console.log('[check-coverage-files] All runtime src files appear in coverage/unit/lcov.info.');
    process.exit(0);
  }

  console.error(`[check-coverage-files] ${result.missing.length} src file(s) missing from coverage/unit/lcov.info:`);
  for (const file of result.missing) {
    console.error(`  - ${file}`);
  }
  process.exit(1);
}
