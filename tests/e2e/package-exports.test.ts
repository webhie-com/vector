import { beforeAll, describe, expect, it } from 'bun:test';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const DIST_EXISTS = existsSync(join(PACKAGE_ROOT, 'dist'));

type ExportConditions = Record<string, string | ExportConditions>;

function flattenConditions(conditions: ExportConditions): Array<[string, string]> {
  const flattened: Array<[string, string]> = [];
  for (const [condition, value] of Object.entries(conditions)) {
    if (typeof value === 'string') {
      flattened.push([condition, value]);
    } else {
      flattened.push(...flattenConditions(value));
    }
  }
  return flattened;
}

describe.skipIf(!DIST_EXISTS)('Package exports', () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'vector-exports-'));
  });

  /**
   * Verify every path declared in package.json exports actually exists in dist/.
   */
  it('all exported paths resolve to existing files', async () => {
    const pkg = await Bun.file(join(PACKAGE_ROOT, 'package.json')).json();
    const missing: string[] = [];

    for (const [entrypoint, conditions] of Object.entries(pkg.exports)) {
      if (typeof conditions === 'string') {
        const abs = join(PACKAGE_ROOT, conditions);
        if (!(await Bun.file(abs).exists())) {
          missing.push(`${entrypoint} → ${conditions}`);
        }
        continue;
      }
      for (const [condition, filePath] of flattenConditions(conditions)) {
        const abs = join(PACKAGE_ROOT, filePath);
        const exists = await Bun.file(abs).exists();
        if (!exists) {
          missing.push(`${entrypoint} [${condition}] → ${filePath}`);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  /**
   * Verify CJS entry points use .cjs extension (unambiguous CommonJS
   * regardless of "type": "module").
   */
  it('require conditions use .cjs extension', async () => {
    const pkg = await Bun.file(join(PACKAGE_ROOT, 'package.json')).json();
    const violations: string[] = [];

    for (const [entrypoint, conditions] of Object.entries(pkg.exports)) {
      if (typeof conditions === 'string') continue;
      for (const [condition, filePath] of flattenConditions(conditions)) {
        if (condition === 'require' && !filePath.endsWith('.cjs')) {
          violations.push(`${entrypoint} require → ${filePath} (expected .cjs)`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  /**
   * Verify import conditions use .mjs or .js extension (both valid ESM
   * under "type": "module").
   */
  it('import conditions use ESM-compatible extension', async () => {
    const pkg = await Bun.file(join(PACKAGE_ROOT, 'package.json')).json();
    const violations: string[] = [];

    for (const [entrypoint, conditions] of Object.entries(pkg.exports)) {
      if (typeof conditions === 'string') continue;
      for (const [condition, filePath] of flattenConditions(conditions)) {
        if (condition === 'import' && !filePath.endsWith('.mjs') && !filePath.endsWith('.js')) {
          violations.push(`${entrypoint} import → ${filePath} (expected .mjs or .js)`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  /**
   * Verify .cjs files contain actual CJS syntax, not ESM.
   */
  it('.cjs files contain CJS module syntax', async () => {
    const pkg = await Bun.file(join(PACKAGE_ROOT, 'package.json')).json();
    const failures: string[] = [];

    for (const [entrypoint, conditions] of Object.entries(pkg.exports)) {
      if (typeof conditions === 'string') continue;
      for (const [condition, filePath] of flattenConditions(conditions)) {
        if (condition !== 'require') continue;

        const abs = join(PACKAGE_ROOT, filePath);
        const content = await Bun.file(abs).text();

        const isCJS =
          content.includes('@bun-cjs') || content.includes('module.exports') || content.includes('exports.');

        if (!isCJS) {
          failures.push(`${entrypoint} require → ${filePath} does not contain CJS syntax`);
        }
      }
    }

    expect(failures).toEqual([]);
  });

  /**
   * Verify ESM entry points don't contain CJS syntax (module.exports wrapper).
   */
  it('ESM entry points contain ESM syntax', async () => {
    const pkg = await Bun.file(join(PACKAGE_ROOT, 'package.json')).json();
    const failures: string[] = [];

    for (const [entrypoint, conditions] of Object.entries(pkg.exports)) {
      if (typeof conditions === 'string') continue;
      for (const [condition, filePath] of flattenConditions(conditions)) {
        if (condition !== 'import' && condition !== 'default') continue;

        const abs = join(PACKAGE_ROOT, filePath);
        const content = await Bun.file(abs).text();

        if (content.includes('@bun-cjs')) {
          failures.push(`${entrypoint} ESM entry → ${filePath} contains CJS wrapper`);
        }
      }
    }

    expect(failures).toEqual([]);
  });

  /**
   * Simulate a consumer importing the package via Bun's resolver to verify
   * the exports map works end-to-end.
   */
  it('Bun can resolve and import the main entry', async () => {
    const consumerDir = join(tempDir, 'test-import-main');
    await mkdir(consumerDir, { recursive: true });

    await writeFile(
      join(consumerDir, 'package.json'),
      JSON.stringify({
        name: 'test-consumer',
        dependencies: { 'vector-framework': `file:${PACKAGE_ROOT}` },
      })
    );

    const install = Bun.spawnSync(['bun', 'install'], { cwd: consumerDir });
    expect(install.exitCode).toBe(0);

    await writeFile(
      join(consumerDir, 'test.ts'),
      `import { route, createResponse, APIError } from 'vector-framework';
if (!route || !createResponse || !APIError) {
  process.exit(1);
}
console.log('OK');`
    );

    const result = Bun.spawnSync(['bun', 'run', 'test.ts'], {
      cwd: consumerDir,
    });
    expect(result.stdout.toString().trim()).toBe('OK');
    expect(result.exitCode).toBe(0);
  });

  it('Bun can resolve and import the errors sub-entry', async () => {
    const consumerDir = join(tempDir, 'test-import-errors');
    await mkdir(consumerDir, { recursive: true });

    await writeFile(
      join(consumerDir, 'package.json'),
      JSON.stringify({
        name: 'test-consumer',
        dependencies: { 'vector-framework': `file:${PACKAGE_ROOT}` },
      })
    );

    const install = Bun.spawnSync(['bun', 'install'], { cwd: consumerDir });
    expect(install.exitCode).toBe(0);

    await writeFile(
      join(consumerDir, 'test.ts'),
      `import { VectorError, isVectorError } from 'vector-framework/errors';
if (!VectorError || !isVectorError) {
  process.exit(1);
}
console.log('OK');`
    );

    const result = Bun.spawnSync(['bun', 'run', 'test.ts'], {
      cwd: consumerDir,
    });
    expect(result.stdout.toString().trim()).toBe('OK');
    expect(result.exitCode).toBe(0);
  });

  it('Bun can resolve and import the types sub-entry', async () => {
    const consumerDir = join(tempDir, 'test-import-types');
    await mkdir(consumerDir, { recursive: true });

    await writeFile(
      join(consumerDir, 'package.json'),
      JSON.stringify({
        name: 'test-consumer',
        dependencies: { 'vector-framework': `file:${PACKAGE_ROOT}` },
      })
    );

    const install = Bun.spawnSync(['bun', 'install'], { cwd: consumerDir });
    expect(install.exitCode).toBe(0);

    // Type-only import — just verify it resolves without error
    await writeFile(
      join(consumerDir, 'test.ts'),
      `import type { VectorRequest } from 'vector-framework/types';
const x: VectorRequest = {} as any;
console.log('OK');`
    );

    const result = Bun.spawnSync(['bun', 'run', 'test.ts'], {
      cwd: consumerDir,
    });
    expect(result.stdout.toString().trim()).toBe('OK');
    expect(result.exitCode).toBe(0);
  });
});
