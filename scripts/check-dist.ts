import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

export const REQUIRED_DIST_FILES: readonly string[] = [
  'index.mjs',
  'index.cjs',
  'index.d.ts',
  'index.d.cts',
  'index.aot.ts',
  'static.js',
  'static.cjs',
  'static.d.ts',
  'static.d.cts',
  'static.aot.ts',
  'checkpoint/index.js',
  'checkpoint/index.cjs',
  'checkpoint/index.d.ts',
  'checkpoint/index.d.cts',
  'checkpoint/index.aot.ts',
  'errors/index.js',
  'errors/index.cjs',
  'errors/index.d.ts',
  'errors/index.d.cts',
  'errors/index.aot.ts',
  'types/index.js',
  'types/index.cjs',
  'types/index.d.ts',
  'types/index.d.cts',
  'types/index.aot.ts',
  'cache/redis.js',
  'cache/redis.cjs',
  'cache/redis.d.ts',
  'cache/redis.d.cts',
  'cache/redis.aot.ts',
  'graphql/index.mjs',
  'graphql/index.cjs',
  'graphql/index.d.ts',
  'graphql/index.d.cts',
  'graphql/index.aot.ts',
  'graphql/assets/explorer.js',
  'graphql/assets/explorer.css',
  'graphql/ui/explorer.html',
  'cli.js',
  'checkpoint-child-runtime.js',
  'openapi/ui/docs.html',
  'openapi/assets/docs.js',
  'openapi/assets/docs.css',
  'openapi/assets/logo_dark.svg',
  'openapi/assets/logo_white.svg',
  'openapi/assets/favicon/android-chrome-192x192.png',
  'openapi/assets/favicon/android-chrome-512x512.png',
  'openapi/assets/favicon/apple-touch-icon.png',
  'openapi/assets/favicon/favicon-16x16.png',
  'openapi/assets/favicon/favicon-32x32.png',
  'openapi/assets/favicon/favicon.ico',
  'openapi/assets/favicon/site.webmanifest',
];

export const ALLOWED_DIST_FILES: ReadonlySet<string> = new Set(REQUIRED_DIST_FILES);

export const ALLOWED_DECLARATION_FILES: ReadonlySet<string> = new Set([
  'index.d.ts',
  'index.d.cts',
  'static.d.ts',
  'static.d.cts',
  'checkpoint/index.d.ts',
  'checkpoint/index.d.cts',
  'errors/index.d.ts',
  'errors/index.d.cts',
  'types/index.d.ts',
  'types/index.d.cts',
  'cache/redis.d.ts',
  'cache/redis.d.cts',
  'graphql/index.d.ts',
  'graphql/index.d.cts',
]);

export const FORBIDDEN_INTERNAL_DIRS: readonly string[] = [
  'auth',
  'checkpoint/artifacts',
  'cli',
  'constants',
  'core',
  'dev',
  'middleware',
  'utils',
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toPosix(filePath: string): string {
  return sep === '/' ? filePath : filePath.split(sep).join('/');
}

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

/**
 * Checks for absolute workspace path leaks anchored to the build directory
 * (e.g. `<buildDir>/src/...`, `<buildDir>/node_modules/...`, `file://<buildDir>/...`),
 * avoiding false positives on short container paths like `/app` matching
 * `favicon/apple-touch-icon.png` or `/vector` matching `/vector-checkpoints`.
 */
export function hasAbsoluteBuildPathLeak(text: string, buildDir: string): boolean {
  const normalized = resolve(buildDir).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) {
    return false;
  }
  const escaped = escapeRegex(normalized);
  const leakPattern = new RegExp(
    `file:///?${escaped}[/\\\\]|${escaped}[/\\\\](?:src|node_modules|scripts|dist|\\.build-aot|examples|tests|package\\.json)(?:[/\\\\"'\\s):]|$)`
  );
  return leakPattern.test(text);
}

export interface CheckDistOptions {
  distDir?: string;
  buildDir?: string;
}

export interface CheckDistResult {
  checkedFiles: number;
  failures: string[];
}

export function checkDist(options: CheckDistOptions = {}): CheckDistResult {
  const distDir = options.distDir ?? 'dist';
  const buildDir = resolve(options.buildDir ?? process.cwd());
  const failures: string[] = [];

  if (!existsSync(distDir)) {
    return {
      checkedFiles: 0,
      failures: [`Missing build output directory "${distDir}". Run \`bun run build\` first.`],
    };
  }

  for (const relFile of REQUIRED_DIST_FILES) {
    if (!existsSync(join(distDir, relFile))) {
      failures.push(`Missing required file: ${distDir}/${relFile}`);
    }
  }

  for (const forbiddenDir of FORBIDDEN_INTERNAL_DIRS) {
    if (existsSync(join(distDir, forbiddenDir))) {
      failures.push(`Found unexpected internal directory in dist: ${distDir}/${forbiddenDir}`);
    }
  }

  const distFiles = walk(distDir);

  for (const file of distFiles) {
    const relPath = toPosix(relative(distDir, file));

    if (!ALLOWED_DIST_FILES.has(relPath)) {
      failures.push(`Found unexpected file in dist: ${distDir}/${relPath}`);
    }

    if (relPath.endsWith('.map')) {
      failures.push(`Found source map in dist: ${distDir}/${relPath}`);
    }

    if ((relPath.endsWith('.d.ts') || relPath.endsWith('.d.cts')) && !ALLOWED_DECLARATION_FILES.has(relPath)) {
      failures.push(`Found unexpected internal declaration file in dist: ${distDir}/${relPath}`);
    }

    const data = readFileSync(file);
    const text = data.toString('latin1');

    if (hasAbsoluteBuildPathLeak(text, buildDir)) {
      failures.push(`Found absolute build path in ${distDir}/${relPath}: ${buildDir}`);
    }

    if (relPath.endsWith('.cjs') && text.includes('import.meta')) {
      failures.push(`Found import.meta in ${distDir}/${relPath}`);
    }

    if (text.includes('./decompress-worker.js')) {
      failures.push(`Found stale worker reference in ${distDir}/${relPath}: ./decompress-worker.js`);
    }
  }

  return { checkedFiles: distFiles.length, failures };
}

if (import.meta.main) {
  const result = checkDist();

  if (result.failures.length > 0) {
    console.error('[check-dist] Verification failed:');
    for (const failure of result.failures) {
      console.error(`  - ${failure}`);
    }
    process.exit(1);
  }

  console.log(`[check-dist] Verified ${result.checkedFiles} files in dist/.`);
}
