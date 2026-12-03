import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DIST_DIR = 'dist';
const BUILD_DIR = process.env.PWD ?? process.cwd();

const failures: string[] = [];

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      files.push(...walk(fullPath));
    } else {
      files.push(fullPath);
    }
  }
  return files;
}

if (!existsSync(DIST_DIR)) {
  console.error(`[check-dist] Missing build output directory "${DIST_DIR}". Run \`bun run build\` first.`);
  process.exit(1);
}

const requiredFiles = [
  'dist/index.mjs',
  'dist/index.cjs',
  'dist/index.d.ts',
  'dist/index.d.cts',
  'dist/errors/index.js',
  'dist/errors/index.cjs',
  'dist/errors/index.d.ts',
  'dist/errors/index.d.cts',
  'dist/types/index.js',
  'dist/types/index.cjs',
  'dist/types/index.d.ts',
  'dist/types/index.d.cts',
  'dist/cache/redis.js',
  'dist/cache/redis.cjs',
  'dist/cache/redis.d.ts',
  'dist/cache/redis.d.cts',
  'dist/openapi/assets/docs.js',
  'dist/openapi/assets/docs.css',
  'dist/openapi/ui/docs.html',
  'dist/checkpoint-child-runtime.js',
];

for (const file of requiredFiles) {
  if (!existsSync(file)) {
    failures.push(`Missing required file: ${file}`);
  }
}

const distFiles = walk(DIST_DIR);

for (const file of distFiles) {
  if (file.endsWith('.map')) {
    failures.push(`Found source map in dist: ${file}`);
  }

  const data = readFileSync(file);
  const text = data.toString('latin1');

  if (text.includes(BUILD_DIR)) {
    failures.push(`Found absolute build path in ${file}: ${BUILD_DIR}`);
  }

  if (file.endsWith('.cjs') && text.includes('import.meta')) {
    failures.push(`Found import.meta in ${file}`);
  }

  if (text.includes('./decompress-worker.js')) {
    failures.push(`Found stale worker reference in ${file}: ./decompress-worker.js`);
  }
}

if (failures.length > 0) {
  console.error('[check-dist] Verification failed:');
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}

console.log(`[check-dist] Verified ${distFiles.length} files in ${DIST_DIR}/.`);
