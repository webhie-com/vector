import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkDist, hasAbsoluteBuildPathLeak, REQUIRED_DIST_FILES } from '../../../scripts/check-dist';

function createValidDistFixture(distDir: string): void {
  for (const relFile of REQUIRED_DIST_FILES) {
    const fullPath = join(distDir, relFile);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, 'export {};\n', 'utf8');
  }
  // Include substrings that previously triggered false positives on short build dirs like `/app` or `/vector`.
  writeFileSync(
    join(distDir, 'index.mjs'),
    'export const icon = "favicon/apple-touch-icon.png"; export const sock = "/vector-checkpoints/v1";\n',
    'utf8'
  );
}

describe('hasAbsoluteBuildPathLeak', () => {
  test('does not false-positive on short container workdirs like /app or /vector', () => {
    expect(hasAbsoluteBuildPathLeak('favicon/apple-touch-icon.png', '/app')).toBe(false);
    expect(hasAbsoluteBuildPathLeak('application/json', '/app')).toBe(false);
    expect(hasAbsoluteBuildPathLeak('/vector-checkpoints/v1.sock', '/vector')).toBe(false);
    expect(hasAbsoluteBuildPathLeak('/_vector/openapi/abc/docs.js', '/vector')).toBe(false);
  });

  test('detects genuine absolute workspace path leaks', () => {
    expect(hasAbsoluteBuildPathLeak('const p = "/app/src/index.ts";', '/app')).toBe(true);
    expect(hasAbsoluteBuildPathLeak('import "/app/node_modules/pkg/index.js";', '/app')).toBe(true);
    expect(hasAbsoluteBuildPathLeak('file:///app/src/openapi/assets/docs.js', '/app')).toBe(true);
    expect(hasAbsoluteBuildPathLeak('"/vector/dist/cli.js"', '/vector')).toBe(true);
    expect(
      hasAbsoluteBuildPathLeak('"/home/runner/work/vector/scripts/bundle-dts.ts"', '/home/runner/work/vector')
    ).toBe(true);
  });
});

describe('checkDist', () => {
  test('passes on a valid dist fixture even with short buildDir (/app or /vector)', () => {
    const root = mkdtempSync(join(tmpdir(), 'vector-check-dist-'));
    try {
      const distDir = join(root, 'dist');
      createValidDistFixture(distDir);

      expect(checkDist({ distDir, buildDir: '/app' }).failures).toEqual([]);
      expect(checkDist({ distDir, buildDir: '/vector' }).failures).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails when dist/cli.js or OpenAPI SVG/favicon/webmanifest assets are missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'vector-check-dist-'));
    try {
      const distDir = join(root, 'dist');
      createValidDistFixture(distDir);
      unlinkSync(join(distDir, 'cli.js'));
      unlinkSync(join(distDir, 'openapi/assets/logo_dark.svg'));
      unlinkSync(join(distDir, 'openapi/assets/favicon/favicon.ico'));
      unlinkSync(join(distDir, 'openapi/assets/favicon/site.webmanifest'));

      const result = checkDist({ distDir, buildDir: '/source' });
      expect(result.failures).toEqual(
        expect.arrayContaining([
          expect.stringContaining('Missing required file:'),
          expect.stringContaining('cli.js'),
          expect.stringContaining('logo_dark.svg'),
          expect.stringContaining('favicon.ico'),
          expect.stringContaining('site.webmanifest'),
        ])
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails when orphaned internal declaration files or internal directories exist in dist', () => {
    const root = mkdtempSync(join(tmpdir(), 'vector-check-dist-'));
    try {
      const distDir = join(root, 'dist');
      createValidDistFixture(distDir);
      mkdirSync(join(distDir, 'core'), { recursive: true });
      mkdirSync(join(distDir, 'checkpoint/artifacts'), { recursive: true });
      writeFileSync(join(distDir, 'core/router.d.ts'), 'export {};\n', 'utf8');
      writeFileSync(join(distDir, 'checkpoint/manager.d.ts'), 'export {};\n', 'utf8');
      writeFileSync(join(distDir, 'http.d.ts'), 'export {};\n', 'utf8');

      const result = checkDist({ distDir, buildDir: '/source' });
      expect(result.failures.some((f) => f.includes('unexpected internal directory') && f.includes('core'))).toBe(true);
      expect(
        result.failures.some((f) => f.includes('unexpected internal directory') && f.includes('checkpoint/artifacts'))
      ).toBe(true);
      expect(
        result.failures.some((f) => f.includes('unexpected internal declaration file') && f.includes('router.d.ts'))
      ).toBe(true);
      expect(
        result.failures.some((f) => f.includes('unexpected internal declaration file') && f.includes('manager.d.ts'))
      ).toBe(true);
      expect(
        result.failures.some((f) => f.includes('unexpected internal declaration file') && f.includes('http.d.ts'))
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails on absolute build path leaks, source maps, import.meta in .cjs, and stale worker refs', () => {
    const root = mkdtempSync(join(tmpdir(), 'vector-check-dist-'));
    try {
      const distDir = join(root, 'dist');
      createValidDistFixture(distDir);
      writeFileSync(join(distDir, 'index.mjs'), 'const leaked = "/app/src/index.ts";\n', 'utf8');
      writeFileSync(join(distDir, 'index.cjs'), 'const u = import.meta.url;\n', 'utf8');
      writeFileSync(join(distDir, 'cli.js'), 'new Worker("./decompress-worker.js");\n', 'utf8');
      writeFileSync(join(distDir, 'index.mjs.map'), '{}', 'utf8');

      const result = checkDist({ distDir, buildDir: '/app' });
      expect(result.failures.some((f) => f.includes('Found absolute build path'))).toBe(true);
      expect(result.failures.some((f) => f.includes('Found import.meta'))).toBe(true);
      expect(result.failures.some((f) => f.includes('Found stale worker reference'))).toBe(true);
      expect(result.failures.some((f) => f.includes('Found source map'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
