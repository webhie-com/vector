import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseBuildCliArgs, runBuildCli, runGenerateCli } from '../../../src/cli/generate-build';
import { main } from '../../../src/cli/main';
import {
  extractStaticConfigMetadata,
  extractStaticRouteExcludePatterns,
  extractStaticRoutesDir,
  readStaticConfigMetadata,
  shouldIncludeCheckpointGateway,
} from '../../../src/cli/static-config-extract';
import { makeTempDir, tempDir } from '../../helpers/tmp';

describe('static-config-extract', () => {
  it('extracts static routesDir and routeExcludePatterns without executing config code', () => {
    const source = `
      throw new Error('must never run');
      // routesDir: './commented'
      /* routeExcludePatterns: ['*.commented.ts'] */
      export default {
        routesDir: './src/controllers',
        routeExcludePatterns: ['*.spec.ts', "*.skip.ts", \`**/fixtures/**\`,],
      };
    `;

    expect(extractStaticRoutesDir(source)).toBe('./src/controllers');
    expect(extractStaticRouteExcludePatterns(source)).toEqual(['*.spec.ts', '*.skip.ts', '**/fixtures/**']);
    expect(extractStaticConfigMetadata(source)).toEqual({
      routesDir: './src/controllers',
      routesDirDynamic: false,
      routeExcludePatterns: ['*.spec.ts', '*.skip.ts', '**/fixtures/**'],
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
  });

  it('marks dynamic expressions as dynamic instead of returning bogus values', () => {
    const dynamicSource = `
      const dir = './dynamic';
      export default {
        routesDir: dir,
        routeExcludePatterns: [...extraPatterns],
      };
    `;
    expect(extractStaticConfigMetadata(dynamicSource)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
  });

  it('ignores nested properties and TS interfaces, detects compound/shorthand/spread expressions, and handles regex literals', () => {
    // Nested property + TS interface before export default
    const nestedAndInterface = `
      interface Helper {
        routesDir: string;
        routeExcludePatterns: string[];
        checkpoint: { enabled: boolean };
      }
      function helper() {
        const routesDir = './local-only';
        return routesDir;
      }
      const quoteRegex = /'/;
      export default {
        meta: { routesDir: './wrong', routeExcludePatterns: ['*.wrong.ts'], checkpoint: { enabled: true } },
        routesDir: './real',
        routeExcludePatterns: ['*.real.ts'],
      };
    `;
    expect(extractStaticConfigMetadata(nestedAndInterface)).toEqual({
      routesDir: './real',
      routesDirDynamic: false,
      routeExcludePatterns: ['*.real.ts'],
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });

    // Compound expressions after string/array literals must be flagged dynamic, never truncated
    expect(
      extractStaticConfigMetadata(`
        export default {
          routesDir: './src' + '/controllers',
          routeExcludePatterns: ['*.skip.ts'].concat(extra),
        };
      `)
    ).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });

    // Shorthand properties and spreads must be flagged dynamic
    expect(extractStaticConfigMetadata(`import { routesDir } from './env'; export default { routesDir };`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
    expect(extractStaticConfigMetadata(`export default { ...baseConfig };`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });

    // Variable + wrapper helper + `satisfies`
    expect(
      extractStaticConfigMetadata(`
        const config: VectorConfigSchema<AppTypes> = { routesDir: './typed-routes' };
        export default config;
      `)
    ).toEqual({
      routesDir: './typed-routes',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
    expect(
      extractStaticConfigMetadata(`
        export default defineConfig({ routesDir: './wrapped', routeExcludePatterns: ['*.x.ts'] }) satisfies Config;
      `)
    ).toEqual({
      routesDir: './wrapped',
      routesDirDynamic: false,
      routeExcludePatterns: ['*.x.ts'],
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });

    // Spread AFTER static keys invalidates earlier keys; static key AFTER spread overrides spread
    expect(
      extractStaticConfigMetadata(
        `export default { routesDir: './default', routeExcludePatterns: ['*.a.ts'], ...overrides };`
      )
    ).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });
    expect(extractStaticConfigMetadata(`export default { ...base, routesDir: './after-spread' };`)).toEqual({
      routesDir: './after-spread',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });

    // Multi-arg or arbitrary wrappers (Object.assign, withDefaults) must be marked dynamic
    expect(extractStaticConfigMetadata(`export default Object.assign({ routesDir: './base' }, overrides);`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });
    expect(extractStaticConfigMetadata(`export default withDefaults({ port: 3000 });`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });

    // Parenthesized, angle-bracketed, ternary, IIFE, and CJS module.exports
    expect(extractStaticConfigMetadata(`const cfg = { routesDir: './paren' }; export default (cfg);`)).toEqual({
      routesDir: './paren',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
    expect(extractStaticConfigMetadata(`export default <VectorConfigSchema>{ routesDir: './angle' };`)).toEqual({
      routesDir: './angle',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
    expect(extractStaticConfigMetadata(`export default (isProd ? prodConfig : devConfig);`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });
    expect(extractStaticConfigMetadata(`export default (() => ({ routesDir: './iife' }))();`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });
    expect(extractStaticConfigMetadata(`const cfg = { routesDir: './cjs' }; module.exports = cfg;`)).toEqual({
      routesDir: './cjs',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
    expect(extractStaticConfigMetadata(`const cfg = { routesDir: './cjs' }\nmodule.exports = cfg`)).toEqual({
      routesDir: './cjs',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
    expect(extractStaticConfigMetadata(`module.exports = createConfig();`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });
  });

  it('detects static checkpoint.enabled accurately and falls back conservatively for dynamic/spread configs', () => {
    // Enabled explicitly, implicitly via storageDir/empty object, or with `enabled: undefined`
    for (const src of [
      `export default { checkpoint: { enabled: true } };`,
      `export default { checkpoint: { storageDir: './.vector/checkpoints' } };`,
      `export default { checkpoint: {} };`,
      `export default { checkpoint: { enabled: undefined } };`,
      `export default { checkpoint: { enabled: false, enabled: true } };`,
      `export default { checkpoint: { ...base, enabled: true } };`,
      `const ckpt = { storageDir: './ckpts' }; export default { checkpoint: ckpt };`,
    ]) {
      const meta = extractStaticConfigMetadata(src);
      expect(meta.checkpointEnabled, src).toBe(true);
      expect(meta.checkpointDynamic, src).toBe(false);
      expect(shouldIncludeCheckpointGateway(meta), src).toBe(true);
    }

    // Explicitly disabled or absent
    for (const src of [
      `export default { port: 3000 };`,
      `export default { checkpoint: undefined };`,
      `export default { checkpoint: null };`,
      `export default { checkpoint: false };`,
      `export default { checkpoint: { enabled: false } };`,
      `export default { checkpoint: { enabled: false, storageDir: './ckpts' } };`,
      `export default { checkpoint: { enabled: true, enabled: false } };`,
      `export default { checkpoint: { ...base, enabled: false } };`,
      `export default { ...base, checkpoint: { enabled: false } };`,
      `const ckpt = { enabled: false }; export default { checkpoint: ckpt };`,
    ]) {
      const meta = extractStaticConfigMetadata(src);
      expect(meta.checkpointEnabled, src).toBe(false);
      expect(meta.checkpointDynamic, src).toBe(false);
      expect(shouldIncludeCheckpointGateway(meta), src).toBe(false);
    }

    // Dynamic / spread / shorthand -> conservative fallback (`checkpointDynamic: true`)
    for (const src of [
      `export default { checkpoint: { enabled: isProd } };`,
      `export default { checkpoint: { enabled } };`,
      `export default { checkpoint: { enabled: false || isProd } };`,
      `export default { checkpoint: { enabled: false, ...extra } };`,
      `export default { checkpoint: { ...extra } };`,
      `export default { checkpoint };`,
      `export default { checkpoint: getCheckpoint() };`,
      `export default { ...baseConfig };`,
      `export default createConfig();`,
      `export { checkpoint };`,
      `export * from './base-config';`,
    ]) {
      const meta = extractStaticConfigMetadata(src);
      expect(meta.checkpointEnabled, src).toBeUndefined();
      expect(meta.checkpointDynamic, src).toBe(true);
      expect(shouldIncludeCheckpointGateway(meta), src).toBe(true);
    }
  });

  // VEC-90: only the default export is the config, as in `ConfigLoader`. When there is no static
  // default-exported object, everything is dynamic, so `generate`/`build` import the config and
  // `ConfigLoader` rejects it ("must default-export a config object").
  it('does not read ES named exports as the config: without a default-exported object everything is dynamic', () => {
    for (const src of [
      `export const routesDir = './api';`,
      `export const checkpoint = { enabled: true };`,
      `export const checkpoint = { enabled: false };`,
      `export const port = 3000;`,
      `export const config = { routesDir: './api', checkpoint: { enabled: false } };`,
      `export const routesDir = './api';\nexport default null;`,
      `export { default as helper } from './helper';`,
      `export { default as checkpoint } from './ckpt';`,
      `export const checkpoint = { enabled: false }; checkpoint.enabled = true;`,
      '',
    ]) {
      expect(extractStaticConfigMetadata(src), src).toEqual({
        routesDir: undefined,
        routesDirDynamic: true,
        routeExcludePatterns: undefined,
        routeExcludePatternsDynamic: true,
        checkpointEnabled: undefined,
        checkpointDynamic: true,
      });
    }
  });

  it('handles export-default re-exports, inline object type annotations with semicolons, CJS property exports, computed keys/getters, and mutated config variables', () => {
    // 1. `export { default } from ...` and `export { config as default }`
    for (const src of [
      `export { default } from './base.config';`,
      `const config = { port: 3000 }; export { config as default };`,
      `export { default, port } from './base.config';`,
      `export { config as 'default' };`,
    ]) {
      expect(extractStaticConfigMetadata(src), src).toEqual({
        routesDir: undefined,
        routesDirDynamic: true,
        routeExcludePatterns: undefined,
        routeExcludePatternsDynamic: true,
        checkpointEnabled: undefined,
        checkpointDynamic: true,
      });
    }

    // 2. Config variables with inline object type annotations containing `;`
    expect(
      extractStaticConfigMetadata(
        `const ckpt: { enabled: boolean; storageDir?: string } = { enabled: true }; export default { checkpoint: ckpt };`
      )
    ).toMatchObject({ checkpointEnabled: true, checkpointDynamic: false });
    expect(
      extractStaticConfigMetadata(
        `const ckpt: { enabled: boolean; storageDir?: string } = { enabled: false }; export default { checkpoint: ckpt };`
      )
    ).toMatchObject({ checkpointEnabled: false, checkpointDynamic: false });
    expect(
      extractStaticConfigMetadata(
        `const cfg: { routesDir: string; checkpoint?: { enabled: boolean } } = { routesDir: './typed' }; export default cfg;`
      )
    ).toMatchObject({ routesDir: './typed', routesDirDynamic: false, checkpointEnabled: false });
    expect(
      extractStaticConfigMetadata(`let ckpt: { enabled: boolean; }; export default { checkpoint: ckpt };`)
    ).toMatchObject({
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });

    // 3. CommonJS property exports (`exports.<key> = ...` and `module.exports.<key> = ...`)
    expect(
      extractStaticConfigMetadata(`
        exports.routesDir = './cjs-routes';
        exports.routeExcludePatterns = ['*.draft.ts'];
        exports.checkpoint = { enabled: true };
      `)
    ).toEqual({
      routesDir: './cjs-routes',
      routesDirDynamic: false,
      routeExcludePatterns: ['*.draft.ts'],
      routeExcludePatternsDynamic: false,
      checkpointEnabled: true,
      checkpointDynamic: false,
    });
    expect(
      extractStaticConfigMetadata(`
        module.exports = { port: 3000, routesDir: './base-routes' };
        module.exports.checkpoint = { storageDir: './.vector/checkpoints' };
      `)
    ).toEqual({
      routesDir: './base-routes',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: true,
      checkpointDynamic: false,
    });
    expect(extractStaticConfigMetadata(`module.exports.checkpoint = { enabled: false };`)).toMatchObject({
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
    expect(extractStaticConfigMetadata(`module.exports['checkpoint'] = { enabled: true };`)).toMatchObject({
      checkpointEnabled: true,
      checkpointDynamic: false,
    });
    expect(extractStaticConfigMetadata(`exports[dynamicKey] = { enabled: true };`)).toMatchObject({
      routesDirDynamic: true,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });

    // 4. Computed property keys & getter accessors in object literals
    for (const src of [
      `export default { [key]: { enabled: true } };`,
      `export default { ['checkpoint']: { enabled: true } };`,
      `export default { [fn(a, b)]: true };`,
      `export default { get [k]() { return { enabled: true }; } };`,
    ]) {
      expect(extractStaticConfigMetadata(src), src).toEqual({
        routesDir: undefined,
        routesDirDynamic: true,
        routeExcludePatterns: undefined,
        routeExcludePatternsDynamic: true,
        checkpointEnabled: undefined,
        checkpointDynamic: true,
      });
    }
    for (const src of [
      `export default { checkpoint: { enabled: false, [k]: true } };`,
      `export default { get checkpoint() { return { enabled: true }; } };`,
      `export default { checkpoint: { enabled: false, get enabled() { return true; } } };`,
      `export default { checkpoint: { enabled: false, get [k]() { return true; } } };`,
    ]) {
      const meta = extractStaticConfigMetadata(src);
      expect(meta.checkpointEnabled, src).toBeUndefined();
      expect(meta.checkpointDynamic, src).toBe(true);
    }
    expect(extractStaticConfigMetadata(`export default { get routesDir() { return './api'; }, port: 3000 };`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });
    // A regular property named `get` must NOT trigger getter handling.
    expect(extractStaticConfigMetadata(`export default { get: 'value', port: 3000 };`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });

    // 5. Reassigned or mutated top-level config variables
    for (const src of [
      `const cfg = { port: 3000 }; cfg.checkpoint = { enabled: true }; export default cfg;`,
      `const cfg = { port: 3000 }; if (process.env.CKPT) { cfg.checkpoint = { enabled: true }; } export default cfg;`,
      `const cfg = { port: 3000 }; cfg['checkpoint'] = { enabled: true }; export default cfg;`,
      `const cfg = { port: 3000 }; Object.assign(cfg, { checkpoint: { enabled: true } }); export default cfg;`,
      `const cfg = { port: 3000 }; Object.defineProperty(cfg, 'checkpoint', { value: { enabled: true } }); export default cfg;`,
      `const cfg = { port: 3000 }; Reflect.set(cfg, 'checkpoint', { enabled: true }); export default cfg;`,
      `let cfg = { port: 3000 }; cfg = { port: 3000, checkpoint: { enabled: true } }; export default cfg;`,
      `const cfg = { port: 3000, checkpoint: { enabled: false } }; cfg.checkpoint.enabled = true; export default cfg;`,
      `const cfg = { port: 3000, checkpoint: { enabled: false } }; delete cfg.checkpoint.enabled; export default cfg;`,
    ]) {
      const meta = extractStaticConfigMetadata(src);
      expect(meta.checkpointEnabled, src).toBeUndefined();
      expect(meta.checkpointDynamic, src).toBe(true);
      expect(shouldIncludeCheckpointGateway(meta), src).toBe(true);
    }
    expect(
      extractStaticConfigMetadata(
        `const ckpt = { enabled: false }; ckpt.enabled = true; export default { checkpoint: ckpt };`
      )
    ).toMatchObject({ checkpointEnabled: undefined, checkpointDynamic: true });
    // VEC-101: any other use of the config variable, even passing a value read from it to a function,
    // may change it, so the extractor does not trust the literal (the command imports the config).
    expect(
      extractStaticConfigMetadata(
        `const cfg = { port: 3000, routesDir: './ok' }; console.log(cfg.port); export default cfg;`
      )
    ).toEqual({
      routesDirDynamic: true,
      routeExcludePatternsDynamic: true,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    });
  });

  it('reads JSON configs and missing files cleanly', async () => {
    await using tmp = await tempDir('vec-static-extract-');
    const dir = tmp.path;
    const jsonPath = join(dir, 'vector.config.json');
    await writeFile(jsonPath, JSON.stringify({ routesDir: './api', routeExcludePatterns: ['*.draft.ts'] }));

    expect(readStaticConfigMetadata(jsonPath, dir)).toMatchObject({
      exists: true,
      routesDir: './api',
      routeExcludePatterns: ['*.draft.ts'],
      routesDirDynamic: false,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });

    const jsonWithCheckpointPath = join(dir, 'checkpoint.config.json');
    await writeFile(jsonWithCheckpointPath, JSON.stringify({ checkpoint: { storageDir: './ckpts' } }));
    expect(readStaticConfigMetadata(jsonWithCheckpointPath, dir)).toMatchObject({
      exists: true,
      checkpointEnabled: true,
      checkpointDynamic: false,
    });

    const jsonCheckpointDisabledPath = join(dir, 'checkpoint-off.config.json');
    await writeFile(jsonCheckpointDisabledPath, JSON.stringify({ checkpoint: { enabled: false } }));
    expect(readStaticConfigMetadata(jsonCheckpointDisabledPath, dir)).toMatchObject({
      exists: true,
      checkpointEnabled: false,
      checkpointDynamic: false,
    });

    const missing = readStaticConfigMetadata(join(dir, 'missing.ts'), dir);
    expect(missing.exists).toBe(false);
    expect(missing.routesDir).toBeUndefined();
    expect(missing.routeExcludePatterns).toBeUndefined();
    expect(missing.checkpointEnabled).toBe(false);
    expect(missing.checkpointDynamic).toBe(false);
  });
});

describe('vector generate CLI', () => {
  it('reads routesDir and routeExcludePatterns statically without requiring runtime env vars', async () => {
    await using tmp = await tempDir('vec-cli-gen-');
    const root = tmp.path;
    await mkdir(join(root, 'src', 'controllers'), { recursive: true });
    await writeFile(
      join(root, 'vector.config.ts'),
      `
      if (!process.env.DATABASE_URL) {
        throw new Error('DATABASE_URL must not be required during vector generate');
      }
      export default {
        routesDir: './src/controllers',
        routeExcludePatterns: ['*.pause.ts'],
      };
      `
    );
    await writeFile(
      join(root, 'src', 'controllers', 'health.ts'),
      `if (!process.env.REDIS_HOST) { throw new Error('REDIS_HOST'); }\nexport default () => 'ok';\n`
    );
    await writeFile(join(root, 'src', 'controllers', 'ignored.pause.ts'), `export default () => 'no';\n`);
    await writeFile(join(root, 'src', 'controllers', 'cli-excluded.draft.ts'), `export default () => 'no';\n`);

    const logs: Array<{ message: string; level: string }> = [];
    const exitCode = await main(
      ['generate', '--exclude', '*.draft.ts', '--out', '.vector/routes.generated.ts', '--entry'],
      {
        cwd: root,
        log: (message, level = 'info') => {
          logs.push({ message, level });
        },
      }
    );

    expect(exitCode).toBe(0);
    const routesOut = await readFile(join(root, '.vector', 'routes.generated.ts'), 'utf8');
    expect(routesOut).toContain('src/controllers/health');
    expect(routesOut).not.toContain('ignored.pause');
    expect(routesOut).not.toContain('cli-excluded.draft');
    expect(existsSync(join(root, '.vector', 'entry.generated.ts'))).toBe(true);
    const entryOut = await readFile(join(root, '.vector', 'entry.generated.ts'), 'utf8');
    expect(entryOut).not.toContain('createCheckpointGateway');
    expect(entryOut).not.toContain('vector-framework/checkpoint');
    expect(logs.some((l) => l.message.includes('1 route module'))).toBe(true);
  });

  it('wires createCheckpointGateway in generated entrypoints via vector generate --entry when checkpoints are configured', async () => {
    await using tmp = await tempDir('vec-cli-gen-ckpt-');
    const root = tmp.path;
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(
      join(root, 'vector.config.ts'),
      `
      if (!process.env.DATABASE_URL) {
        throw new Error('DATABASE_URL must not be required during vector generate');
      }
      export default {
        routesDir: './routes',
        checkpoint: { enabled: true, storageDir: './.vector/checkpoints' },
      };
      `
    );
    await writeFile(join(root, 'routes', 'ok.ts'), `export default () => 'ok';\n`);

    const code = await runGenerateCli(['--entry'], { cwd: root, log: () => {} });
    expect(code).toBe(0);
    const entryOut = await readFile(join(root, '.vector', 'entry.generated.ts'), 'utf8');
    expect(entryOut).toContain('import { createCheckpointGateway } from "vector-framework/checkpoint";');
    expect(entryOut).toContain('checkpointGateway: createCheckpointGateway,');
  });

  it('supports --help, --entry <path>, --routes override, and rejects invalid flags with exit 2', async () => {
    await using tmp = await tempDir('vec-cli-gen-opts-');
    const root = tmp.path;
    await mkdir(join(root, 'custom-routes'), { recursive: true });
    await writeFile(join(root, 'custom-routes', 'ping.ts'), `export default () => 'pong';\n`);

    const helpLogs: string[] = [];
    expect(await runGenerateCli(['--help'], { cwd: root, log: (m) => helpLogs.push(m) })).toBe(0);
    expect(helpLogs.join('\n')).toContain('Usage: vector generate');

    expect(await runGenerateCli(['--bogus'], { cwd: root, log: () => {} })).toBe(2);
    expect(await runGenerateCli(['unexpected-positional'], { cwd: root, log: () => {} })).toBe(2);

    const code = await runGenerateCli(
      ['--routes', './custom-routes', '--out', '.vector/custom.routes.ts', '--entry', '.vector/custom.entry.ts'],
      { cwd: root, log: () => {} }
    );
    expect(code).toBe(0);
    expect(existsSync(join(root, '.vector', 'custom.routes.ts'))).toBe(true);
    expect(existsSync(join(root, '.vector', 'custom.entry.ts'))).toBe(true);
  });

  it('falls back to dynamic config loading only when routesDir or routeExcludePatterns is a dynamic expression', async () => {
    await using tmp = await tempDir('vec-cli-gen-dyn-');
    const root = tmp.path;
    await mkdir(join(root, 'dyn-routes'), { recursive: true });
    await writeFile(join(root, 'dyn-routes', 'a.ts'), `export default () => 'a';\n`);
    await writeFile(join(root, 'dyn-routes', 'b.skip.ts'), `export default () => 'b';\n`);
    await writeFile(
      join(root, 'vector.config.mjs'),
      `const dir = './dyn-routes'; const ex = ['*.skip.ts']; export default { routesDir: dir, routeExcludePatterns: ex };\n`
    );

    const code = await runGenerateCli(['--config', 'vector.config.mjs'], { cwd: root, log: () => {} });
    expect(code).toBe(0);
    const content = await readFile(join(root, '.vector', 'routes.generated.ts'), 'utf8');
    expect(content).toContain('dyn-routes/a');
    expect(content).not.toContain('b.skip');

    // When a dynamic config throws on import, vector generate must fail loudly (exit 1) instead of silently succeeding.
    await writeFile(
      join(root, 'broken-dyn.config.mjs'),
      `throw new Error('DATABASE_URL missing');\nconst dir = './dyn-routes';\nexport default { routesDir: dir };\n`
    );
    const errLogs: string[] = [];
    const failCode = await runGenerateCli(['--config', 'broken-dyn.config.mjs'], {
      cwd: root,
      log: (m) => errLogs.push(m),
    });
    expect(failCode).toBe(1);
    // The error names the config file and the cause, and points at the flags that skip the import.
    expect(errLogs).toContain(
      `Error: Failed to load config from ${join(root, 'broken-dyn.config.mjs')}: DATABASE_URL missing (fix the config error, or pass --routes <dir> explicitly)`
    );

    // Following the error message's recovery hint (`--routes`) bypasses dynamic evaluation cleanly.
    const recoverCode = await runGenerateCli(['--config', 'broken-dyn.config.mjs', '--routes', './dyn-routes'], {
      cwd: root,
      log: () => {},
    });
    expect(recoverCode).toBe(0);
    const recoveredContent = await readFile(join(root, '.vector', 'routes.generated.ts'), 'utf8');
    expect(recoveredContent).toContain('dyn-routes/a');

    // VEC-101: `--exclude` adds to the config's patterns, so it cannot stand in for them: a config whose
    // patterns are not static is imported even with `--routes` and `--exclude`, and no flag is suggested.
    await writeFile(
      join(root, 'broken-factory.config.mjs'),
      `throw new Error('DATABASE_URL missing');\nexport default createConfig();\n`
    );
    const factoryLogs: string[] = [];
    const factoryCode = await runGenerateCli(
      ['--config', 'broken-factory.config.mjs', '--routes', './dyn-routes', '--exclude', '*.skip.ts'],
      { cwd: root, log: (m) => factoryLogs.push(m) }
    );
    expect(factoryCode).toBe(1);
    expect(factoryLogs).toContain(
      `Error: Failed to load config from ${join(root, 'broken-factory.config.mjs')}: DATABASE_URL missing`
    );
  });

  // VEC-90: named exports are not a config, so generate/build fail at build time instead of producing
  // an artifact that refuses to start.
  it('fails generate and build for a config without a default-exported object, naming the file', async () => {
    const root = await makeTempDir('vec-cli-gen-no-default-');
    try {
      await mkdir(join(root, 'routes'), { recursive: true });
      await writeFile(join(root, 'routes', 'a.ts'), `export default () => 'a';\n`);
      await writeFile(
        join(root, 'vector.config.mjs'),
        `export const routesDir = './routes';\nexport const port = 3000;\n`
      );
      const expected = `Error: Config file ${join(root, 'vector.config.mjs')} must default-export a config object`;

      const generateLogs: string[] = [];
      const generateCode = await runGenerateCli(['--config', 'vector.config.mjs'], {
        cwd: root,
        log: (m) => generateLogs.push(m),
      });
      const buildLogs: string[] = [];
      let builds = 0;
      const buildCode = await runBuildCli(['--config', 'vector.config.mjs'], {
        cwd: root,
        log: (m) => buildLogs.push(m),
        spawn: () => {
          builds += 1;
          return { exitCode: 0 };
        },
      });

      expect(generateCode).toBe(1);
      expect(generateLogs.some((m) => m.startsWith(expected))).toBe(true);
      expect(buildCode).toBe(1);
      expect(buildLogs.some((m) => m.startsWith(expected))).toBe(true);
      expect(builds).toBe(0);
      expect(existsSync(join(root, '.vector', 'routes.generated.ts'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('vector build CLI', () => {
  it('generates manifest + entrypoint and invokes bun build --compile with forwarded flags', async () => {
    await using tmp = await tempDir('vec-cli-build-');
    const root = tmp.path;
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(join(root, 'vector.config.ts'), `export default { port: 3000 };\n`);
    await writeFile(join(root, 'routes', 'hello.ts'), `export default () => 'hi';\n`);

    const spawned: Array<{ cmd: string[]; cwd: string }> = [];
    const code = await main(
      [
        'build',
        '--aot',
        '--trim',
        '--disallow-code-generation-from-strings',
        '--outfile',
        'dist/my-api',
        '--external',
        'sharp',
        '--aot-allow-code-from-disk',
        '--asset',
        './public',
      ],
      {
        cwd: root,
        log: () => {},
        spawn: (cmd, options) => {
          spawned.push({ cmd, cwd: options.cwd });
          return { exitCode: 0 };
        },
      }
    );

    expect(code).toBe(0);
    expect(existsSync(join(root, '.vector', 'routes.generated.ts'))).toBe(true);
    expect(existsSync(join(root, '.vector', 'entry.generated.ts'))).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.cmd).toEqual([
      process.execPath,
      'build',
      '--compile',
      '--aot',
      '--trim',
      '--disallow-code-generation-from-strings',
      '--outfile',
      'dist/my-api',
      '--define',
      'process.env.NODE_ENV=process.env.NODE_ENV',
      '--external',
      'sharp',
      '--aot-allow-code-from-disk',
      '--asset',
      './public',
      join(root, '.vector', 'entry.generated.ts'),
    ]);
  });

  it('supports custom user entrypoint (e.g. ./src/api.ts) without overwriting entry.generated.ts', async () => {
    await using tmp = await tempDir('vec-cli-build-custom-');
    const root = tmp.path;
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(join(root, 'src', 'api.ts'), `console.log('custom');\n`);
    await writeFile(join(root, 'routes', 'hello.ts'), `export default () => 'hi';\n`);

    const spawned: string[][] = [];
    const code = await runBuildCli(['./src/api.ts', '--no-compile', '--outfile', 'dist/api.js', '--', '--minify'], {
      cwd: root,
      log: () => {},
      spawn: (cmd) => {
        spawned.push(cmd);
        return { exitCode: 0 };
      },
    });

    expect(code).toBe(0);
    expect(existsSync(join(root, '.vector', 'routes.generated.ts'))).toBe(true);
    expect(existsSync(join(root, '.vector', 'entry.generated.ts'))).toBe(false);
    expect(spawned[0]).toEqual([
      process.execPath,
      'build',
      '--target',
      'bun',
      '--outfile',
      'dist/api.js',
      '--define',
      'process.env.NODE_ENV=process.env.NODE_ENV',
      '--minify',
      './src/api.ts',
    ]);
  });

  it('returns clear exit codes for --help, missing option value, and missing custom entry', async () => {
    await using tmp = await tempDir('vec-cli-build-err-');
    const root = tmp.path;
    const logs: string[] = [];

    expect(await runBuildCli(['--help'], { cwd: root, log: (m) => logs.push(m) })).toBe(0);
    expect(logs.join('\n')).toContain('Usage: vector build');

    expect(parseBuildCliArgs(['--outfile'])).toEqual({
      ok: false,
      message: "Option '--outfile' requires a non-empty value",
    });
    expect(await runBuildCli(['--outfile'], { cwd: root, log: () => {} })).toBe(2);
    expect(await runBuildCli(['./does-not-exist.ts'], { cwd: root, log: () => {} })).toBe(1);
  });

  it('handles forwarded boolean/value flags before positional entry, --compile=false, --outdir, empty values, and missing explicit --config', async () => {
    await using tmp = await tempDir('vec-cli-build-flags-');
    const root = tmp.path;
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(join(root, 'src', 'api.ts'), `console.log('api');\n`);
    await writeFile(join(root, 'routes', 'ok.ts'), `export default () => 'ok';\n`);

    // Boolean flag (--minify), `=`-attached flag (--define=FOO=bar), and value flag (--external sharp)
    // before positional `./src/api.ts` must still recognize `./src/api.ts` as customEntry.
    const cmds: string[][] = [];
    const code1 = await runBuildCli(
      [
        '--compile=false',
        '--minify',
        '--define=FOO=bar',
        '--external',
        'sharp',
        '--allow-unresolved',
        '*.json',
        '--min-chunk-size',
        '16384',
        '--outdir',
        'dist/out',
        './src/api.ts',
      ],
      {
        cwd: root,
        log: () => {},
        spawn: (cmd) => {
          cmds.push(cmd);
          return { exitCode: 0 };
        },
      }
    );
    expect(code1).toBe(0);
    expect(existsSync(join(root, '.vector', 'entry.generated.ts'))).toBe(false);
    expect(cmds[0]).toEqual([
      process.execPath,
      'build',
      '--target',
      'bun',
      '--define',
      'process.env.NODE_ENV=process.env.NODE_ENV',
      '--minify',
      '--define=FOO=bar',
      '--external',
      'sharp',
      '--allow-unresolved',
      '*.json',
      '--min-chunk-size',
      '16384',
      '--outdir',
      'dist/out',
      './src/api.ts',
    ]);

    // Empty `--flag=` and invalid boolean values fail with exit code 2.
    expect(await runBuildCli(['--entry='], { cwd: root, log: () => {} })).toBe(2);
    expect(await runBuildCli(['--outfile='], { cwd: root, log: () => {} })).toBe(2);
    expect(await runBuildCli(['--compile=maybe'], { cwd: root, log: () => {} })).toBe(2);

    // Explicit missing `--config` fails loudly on both `generate` and `build`.
    const errLogs: string[] = [];
    expect(
      await runGenerateCli(['--config', './does-not-exist.config.ts'], {
        cwd: root,
        log: (m) => errLogs.push(m),
      })
    ).toBe(1);
    expect(errLogs).toContain(`Error: Config file not found: ${join(root, 'does-not-exist.config.ts')}`);

    const buildErrLogs: string[] = [];
    expect(
      await runBuildCli(['--config', './does-not-exist.config.ts'], {
        cwd: root,
        log: (m) => buildErrLogs.push(m),
        spawn: () => ({ exitCode: 0 }),
      })
    ).toBe(1);
    expect(buildErrLogs).toContain(`Error: Config file not found: ${join(root, 'does-not-exist.config.ts')}`);
  });
});
