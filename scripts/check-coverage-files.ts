import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const LCOV_FILE = join('coverage', 'lcov.info');
const SRC_DIR = 'src';
const ROOT = process.env.PWD ?? process.cwd();

// Report-only: lists `src/**/*.ts` files (excluding pure type modules) that never
// appear as an `SF:` record in coverage/lcov.info. Never fails on missing files.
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
  return relativePath.split(sep)[0] === 'types';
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
} else {
  console.log(`[check-coverage-files] ${missing.length} src file(s) missing from ${LCOV_FILE}:`);
  for (const file of missing) {
    console.log(`  - ${file}`);
  }
}

process.exit(0);
