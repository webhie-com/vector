import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseBuildCliArgs, runBuildCli, runGenerateCli } from '../../../src/cli/generate-build';
import { main } from '../../../src/cli/main';
import {
  extractStaticConfigMetadata,
  extractStaticRouteExcludePatterns,
  extractStaticRoutesDir,
  readStaticConfigMetadata,
} from '../../../src/cli/static-config-extract';
import { makeTempDir } from '../../helpers/tmp';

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
    });
  });

  it('ignores nested properties and TS interfaces, detects compound/shorthand/spread expressions, and handles regex literals', () => {
    // Nested property + TS interface before export default
    const nestedAndInterface = `
      interface Helper {
        routesDir: string;
        routeExcludePatterns: string[];
      }
      function helper() {
        const routesDir = './local-only';
        return routesDir;
      }
      const quoteRegex = /'/;
      export default {
        meta: { routesDir: './wrong', routeExcludePatterns: ['*.wrong.ts'] },
        routesDir: './real',
        routeExcludePatterns: ['*.real.ts'],
      };
    `;
    expect(extractStaticConfigMetadata(nestedAndInterface)).toEqual({
      routesDir: './real',
      routesDirDynamic: false,
      routeExcludePatterns: ['*.real.ts'],
      routeExcludePatternsDynamic: false,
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
    });

    // Shorthand properties and spreads must be flagged dynamic
    expect(extractStaticConfigMetadata(`import { routesDir } from './env'; export default { routesDir };`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
    });
    expect(extractStaticConfigMetadata(`export default { ...baseConfig };`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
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
    });
    expect(extractStaticConfigMetadata(`export default { ...base, routesDir: './after-spread' };`)).toEqual({
      routesDir: './after-spread',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
    });

    // Multi-arg or arbitrary wrappers (Object.assign, withDefaults) must be marked dynamic
    expect(extractStaticConfigMetadata(`export default Object.assign({ routesDir: './base' }, overrides);`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
    });
    expect(extractStaticConfigMetadata(`export default withDefaults({ port: 3000 });`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
    });

    // Parenthesized, angle-bracketed, ternary, IIFE, and CJS module.exports
    expect(extractStaticConfigMetadata(`const cfg = { routesDir: './paren' }; export default (cfg);`)).toEqual({
      routesDir: './paren',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
    });
    expect(extractStaticConfigMetadata(`export default <VectorConfigSchema>{ routesDir: './angle' };`)).toEqual({
      routesDir: './angle',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
    });
    expect(extractStaticConfigMetadata(`export default (isProd ? prodConfig : devConfig);`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
    });
    expect(extractStaticConfigMetadata(`export default (() => ({ routesDir: './iife' }))();`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
    });
    expect(extractStaticConfigMetadata(`const cfg = { routesDir: './cjs' }; module.exports = cfg;`)).toEqual({
      routesDir: './cjs',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
    });
    expect(extractStaticConfigMetadata(`const cfg = { routesDir: './cjs' }\nmodule.exports = cfg`)).toEqual({
      routesDir: './cjs',
      routesDirDynamic: false,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: false,
    });
    expect(extractStaticConfigMetadata(`module.exports = createConfig();`)).toEqual({
      routesDir: undefined,
      routesDirDynamic: true,
      routeExcludePatterns: undefined,
      routeExcludePatternsDynamic: true,
    });
  });

  it('reads JSON configs and missing files cleanly', async () => {
    const dir = await makeTempDir('vec-static-extract-');
    const jsonPath = join(dir, 'vector.config.json');
    await writeFile(jsonPath, JSON.stringify({ routesDir: './api', routeExcludePatterns: ['*.draft.ts'] }));

    expect(readStaticConfigMetadata(jsonPath, dir)).toMatchObject({
      exists: true,
      routesDir: './api',
      routeExcludePatterns: ['*.draft.ts'],
      routesDirDynamic: false,
      routeExcludePatternsDynamic: false,
    });
    const missing = readStaticConfigMetadata(join(dir, 'missing.ts'), dir);
    expect(missing.exists).toBe(false);
    expect(missing.routesDir).toBeUndefined();
    expect(missing.routeExcludePatterns).toBeUndefined();
  });
});

describe('vector generate CLI', () => {
  it('reads routesDir and routeExcludePatterns statically without requiring runtime env vars', async () => {
    const root = await makeTempDir('vec-cli-gen-');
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
    expect(logs.some((l) => l.message.includes('1 route module'))).toBe(true);
  });

  it('supports --help, --entry <path>, --routes override, and rejects invalid flags with exit 2', async () => {
    const root = await makeTempDir('vec-cli-gen-opts-');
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
    const root = await makeTempDir('vec-cli-gen-dyn-');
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
    expect(errLogs.some((m) => m.includes('Failed to evaluate dynamic config'))).toBe(true);

    // Following the error message's recovery hint (`--routes` + `--exclude`) bypasses dynamic evaluation cleanly.
    await writeFile(
      join(root, 'broken-factory.config.mjs'),
      `throw new Error('DATABASE_URL missing');\nexport default createConfig();\n`
    );
    const recoverCode = await runGenerateCli(
      ['--config', 'broken-factory.config.mjs', '--routes', './dyn-routes', '--exclude', '*.skip.ts'],
      { cwd: root, log: () => {} }
    );
    expect(recoverCode).toBe(0);
    const recoveredContent = await readFile(join(root, '.vector', 'routes.generated.ts'), 'utf8');
    expect(recoveredContent).toContain('dyn-routes/a');
    expect(recoveredContent).not.toContain('b.skip');
  });
});

describe('vector build CLI', () => {
  it('generates manifest + entrypoint and invokes bun build --compile with forwarded flags', async () => {
    const root = await makeTempDir('vec-cli-build-');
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
      '--external',
      'sharp',
      '--aot-allow-code-from-disk',
      '--asset',
      './public',
      join(root, '.vector', 'entry.generated.ts'),
    ]);
  });

  it('supports custom user entrypoint (e.g. ./src/api.ts) without overwriting entry.generated.ts', async () => {
    const root = await makeTempDir('vec-cli-build-custom-');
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
      '--minify',
      './src/api.ts',
    ]);
  });

  it('returns clear exit codes for --help, missing option value, and missing custom entry', async () => {
    const root = await makeTempDir('vec-cli-build-err-');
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
    const root = await makeTempDir('vec-cli-build-flags-');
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
    expect(errLogs.some((m) => m.includes('Config file not found'))).toBe(true);

    const buildErrLogs: string[] = [];
    expect(
      await runBuildCli(['--config', './does-not-exist.config.ts'], {
        cwd: root,
        log: (m) => buildErrLogs.push(m),
        spawn: () => ({ exitCode: 0 }),
      })
    ).toBe(1);
    expect(buildErrLogs.some((m) => m.includes('Config file not found'))).toBe(true);
  });
});
