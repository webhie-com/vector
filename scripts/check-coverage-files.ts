import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const LCOV_FILE = join('coverage', 'lcov.info');
const SRC_DIR = 'src';
const ROOT = process.env.PWD ?? process.cwd();

// Blocking (VEC-41): lists `src/**/*.ts` files (excluding pure type modules) that never
// appear as an `SF:` record in coverage/lcov.info, and fails with exit 1 when any
// runtime source file is missing from the report.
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

function isTypeOnlyModule(relativePath: string): boolean {
  // `src/types/**` ships compile-time shapes only (the public `vector-framework/types` subpath).
  if (relativePath.split(sep)[0] === 'types') {
    return true;
  }
  const normalized = relativePath.startsWith('src/') ? relativePath : `src/${relativePath}`;
  if (normalized.split(sep)[1] === 'types') {
    return true;
  }

  // Content check: a module whose exports are all `interface`/`type` declarations
  // has no runtime statements (e.g. `src/checkpoint/artifacts/types.ts`).
  try {
    const source = readFileSync(join(ROOT, normalized), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    if (/\bexport\s+(async\s+)?(function|class|const|let|var|enum|default)\b/.test(source)) {
      return false;
    }
    // Value re-exports (`export { x }`, `export * from`) are runtime statements.
    if (/\bexport\s+\{/.test(source) || /\bexport\s+\*/.test(source)) {
      return false;
    }
    return /\bexport\s+(interface|type)\b/.test(source);
  } catch {
    return false;
  }
}

if (!existsSync(LCOV_FILE)) {
  console.error(`[check-coverage-files] Missing "${LCOV_FILE}". Run \`bun run test:coverage\` first.`);
  process.exit(1);
}

const covered = new Set<string>();
for (const line of readFileSync(LCOV_FILE, 'utf8').split('\n')) {
  if (line.startsWith('SF:')) {
    const raw = line.slice(3).trim();
    const normalized = raw.startsWith(`${ROOT}/`) ? relative(ROOT, raw) : raw.replace(/\\/g, '/');
    covered.add(normalized);
  }
}

const missing: string[] = [];
for (const file of walk(SRC_DIR).sort()) {
  const normalized = relative(ROOT, file).split(sep).join('/');
  if (isTypeOnlyModule(normalized) || covered.has(normalized)) continue;
  missing.push(normalized);
}

if (missing.length === 0) {
  console.log(`[check-coverage-files] All runtime src files appear in ${LCOV_FILE}.`);
  process.exit(0);
}

console.error(`[check-coverage-files] ${missing.length} src file(s) missing from ${LCOV_FILE}:`);
for (const file of missing) {
  console.error(`  - ${file}`);
}
process.exit(1);
