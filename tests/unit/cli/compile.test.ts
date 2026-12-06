import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ParsedCompileArgs, parseCompileCliArgs, runCompileCli } from '../../../src/cli/generate-build';
import { main } from '../../../src/cli/main';
import {
  type BunCompilerCapabilities,
  buildCompileArgs,
  detectBunAotSupport,
  resetBunAotSupportCache,
} from '../../../src/utils/bun-compiler';
import { makeTempDir } from '../../helpers/tmp';

const STABLE_BUN_CAPS: BunCompilerCapabilities = {
  hasAotCompile: false,
  hasCompileSubcommand: false,
  hasBytecodeOrder: true,
  recordOrderFlag: '--aot-record-order',
  aotOrderFlag: '--order',
};

const AOT_SUBCOMMAND_CAPS: BunCompilerCapabilities = {
  hasAotCompile: true,
  hasCompileSubcommand: true,
  hasBytecodeOrder: true,
  recordOrderFlag: '--aot-record-order',
  aotOrderFlag: '--order',
};

const AOT_BUILD_FLAG_CAPS: BunCompilerCapabilities = {
  hasAotCompile: true,
  hasCompileSubcommand: false,
  hasBytecodeOrder: true,
  recordOrderFlag: '--aot-record-order',
  aotOrderFlag: '--aot-order',
};

describe('detectBunAotSupport()', () => {
  it('detects stable Bun 1.4.5 without AOT support and with --bytecode-order', () => {
    const caps = detectBunAotSupport('/fake/bun-1.4.5', (cmd) => {
      if (cmd[1] === 'compile') {
        return { exitCode: 1, stdout: '', stderr: 'error: Script not found "compile"' };
      }
      return {
        exitCode: 0,
        stdout: 'bun build [flags] <entrypoint>\n  --compile\n  --bytecode\n  --bytecode-order=<val>\n',
        stderr: '',
      };
    });

    expect(caps).toEqual({
      hasAotCompile: false,
      hasCompileSubcommand: false,
      hasBytecodeOrder: true,
      recordOrderFlag: '--aot-record-order',
      aotOrderFlag: '--order',
    });
  });

  it('detects Bun canary supporting standalone `bun compile` subcommand', () => {
    const caps = detectBunAotSupport('/fake/bun-aot-subcmd', (cmd) => {
      if (cmd[1] === 'compile') {
        return {
          exitCode: 0,
          stdout:
            'Usage: bun compile [flags] <entrypoint>\n  --outfile=<val>\n  --aot-record-order\n  --order=<val>\n  --explain\n',
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'bun build --compile --bytecode-order=<val>\n', stderr: '' };
    });

    expect(caps).toEqual({
      hasAotCompile: true,
      hasCompileSubcommand: true,
      hasBytecodeOrder: true,
      recordOrderFlag: '--aot-record-order',
      aotOrderFlag: '--order',
    });
  });

  it('detects Bun canary supporting `bun build --compile --aot` with --aot-order', () => {
    const caps = detectBunAotSupport('/fake/bun-aot-flag', (cmd) => {
      if (cmd[1] === 'compile') {
        return { exitCode: 1, stdout: '', stderr: 'error: Script not found "compile"' };
      }
      return {
        exitCode: 0,
        stdout: 'bun build\n  --compile\n  --aot\n  --aot-record-order\n  --aot-order=<val>\n  --explain\n',
        stderr: '',
      };
    });

    expect(caps).toEqual({
      hasAotCompile: true,
      hasCompileSubcommand: false,
      hasBytecodeOrder: false,
      recordOrderFlag: '--aot-record-order',
      aotOrderFlag: '--aot-order',
    });
  });

  it('detects --record-order when --aot-record-order is absent from AOT help', () => {
    const caps = detectBunAotSupport('/fake/bun-record-order', (cmd) => {
      if (cmd[1] === 'compile') {
        return {
          exitCode: 0,
          stdout: 'Usage: bun compile\n  --outfile=<val>\n  --record-order\n  --order=<val>\n',
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'bun build --compile\n', stderr: '' };
    });

    expect(caps.hasAotCompile).toBe(true);
    expect(caps.recordOrderFlag).toBe('--record-order');
    expect(caps.aotOrderFlag).toBe('--order');
  });

  it('probes and caches the live Bun runtime capabilities', () => {
    resetBunAotSupportCache();
    const first = detectBunAotSupport(process.execPath);
    const second = detectBunAotSupport(process.execPath);
    expect(first).toBe(second);
    expect(typeof first.hasAotCompile).toBe('boolean');
    expect(typeof first.hasBytecodeOrder).toBe('boolean');
  });
});

describe('buildCompileArgs()', () => {
  it('emits `bun compile` with AOT flags when hasCompileSubcommand is true', () => {
    const args = buildCompileArgs(
      {
        bunExecPath: '/bin/bun',
        entrypoint: '.vector/entry.generated.ts',
        outfile: 'dist/api',
        recordOrder: true,
        explain: 'verbose',
        forwardedFlags: ['--external', 'sharp', '--minify'],
      },
      AOT_SUBCOMMAND_CAPS
    );

    expect(args).toEqual([
      '/bin/bun',
      'compile',
      '--outfile',
      'dist/api',
      '--aot-record-order',
      '--explain=verbose',
      '--external',
      'sharp',
      '--minify',
      '.vector/entry.generated.ts',
    ]);
  });

  it('emits `bun build --compile --aot` with --aot-order and bare --explain when AOT uses build flag', () => {
    const args = buildCompileArgs(
      {
        bunExecPath: '/bin/bun',
        entrypoint: '.vector/entry.generated.ts',
        outfile: 'dist/api',
        orderFile: './startup.order',
        explain: true,
      },
      AOT_BUILD_FLAG_CAPS
    );

    expect(args).toEqual([
      '/bin/bun',
      'build',
      '--compile',
      '--aot',
      '--outfile',
      'dist/api',
      '--aot-order',
      './startup.order',
      '--explain',
      '.vector/entry.generated.ts',
    ]);
  });

  it('emits `bun build --compile` on stable Bun 1.4.5 and maps --order to --bytecode --bytecode-order', () => {
    const basic = buildCompileArgs(
      {
        bunExecPath: '/bin/bun',
        entrypoint: '.vector/entry.generated.ts',
        outfile: 'dist/server',
        forwardedFlags: ['--minify', '--asset', './public'],
      },
      STABLE_BUN_CAPS
    );

    expect(basic).toEqual([
      '/bin/bun',
      'build',
      '--compile',
      '--outfile',
      'dist/server',
      '--minify',
      '--asset',
      './public',
      '.vector/entry.generated.ts',
    ]);

    const withOrder = buildCompileArgs(
      {
        bunExecPath: '/bin/bun',
        entrypoint: '.vector/entry.generated.ts',
        outfile: 'dist/server',
        orderFile: './profile.order',
      },
      STABLE_BUN_CAPS
    );

    expect(withOrder).toEqual([
      '/bin/bun',
      'build',
      '--compile',
      '--bytecode',
      '--bytecode-order',
      './profile.order',
      '--outfile',
      'dist/server',
      '.vector/entry.generated.ts',
    ]);

    // Does not duplicate --bytecode when user already passed it.
    const withExistingBytecode = buildCompileArgs(
      {
        bunExecPath: '/bin/bun',
        entrypoint: '.vector/entry.generated.ts',
        outfile: 'dist/server',
        orderFile: './profile.order',
        forwardedFlags: ['--bytecode'],
      },
      STABLE_BUN_CAPS
    );
    expect(withExistingBytecode.filter((flag) => flag === '--bytecode')).toHaveLength(1);
  });

  it('fails fast with clear errors on AOT-only flags under non-AOT Bun and on conflicting flags', () => {
    expect(() =>
      buildCompileArgs(
        { entrypoint: 'entry.ts', outfile: 'dist/app', recordOrder: true, orderFile: 'a.order' },
        AOT_SUBCOMMAND_CAPS
      )
    ).toThrow(/Cannot combine '--record-order' with '--order'/);

    expect(() =>
      buildCompileArgs({ entrypoint: 'entry.ts', outfile: 'dist/app', recordOrder: true }, STABLE_BUN_CAPS)
    ).toThrow(/--record-order.*requires an AOT-capable Bun binary/);

    expect(() =>
      buildCompileArgs({ entrypoint: 'entry.ts', outfile: 'dist/app', explain: true }, STABLE_BUN_CAPS)
    ).toThrow(/--explain.*requires an AOT-capable Bun binary/);

    expect(() =>
      buildCompileArgs({ entrypoint: 'entry.ts', outfile: 'dist/app', explain: 'json' }, STABLE_BUN_CAPS)
    ).toThrow(/--explain.*requires an AOT-capable Bun binary/);

    expect(() => buildCompileArgs({ entrypoint: 'entry.ts', outfile: 'dist/app', aot: true }, STABLE_BUN_CAPS)).toThrow(
      /--aot.*requires an AOT-capable Bun binary/
    );

    expect(() =>
      buildCompileArgs(
        { entrypoint: 'entry.ts', outfile: 'dist/app', orderFile: 'a.order' },
        { ...STABLE_BUN_CAPS, hasBytecodeOrder: false }
      )
    ).toThrow(/--order.*requires Bun `--bytecode-order` or AOT support/);
  });
});

describe('parseCompileCliArgs()', () => {
  it('parses all compile flags, aliases, and forwarded flags', () => {
    const res = parseCompileCliArgs([
      '-c',
      './vector.config.ts',
      '-r',
      './src/routes',
      '-e',
      '*.skip.ts',
      '--out',
      '.vector/custom.routes.ts',
      '--entry-out',
      '.vector/custom.entry.ts',
      '-o',
      'dist/app',
      '--order',
      './startup.order',
      '--explain=json',
      '--external',
      'sharp',
      '--asset',
      './public',
      '--minify',
      '--target',
      'bun-linux-x64',
    ]);

    expect(res.ok).toBe(true);
    const args = (res as { ok: true; args: ParsedCompileArgs }).args;
    expect(args).toEqual({
      help: false,
      configPath: './vector.config.ts',
      routesDir: './src/routes',
      outfile: 'dist/app',
      outfileExplicit: true,
      routesOut: '.vector/custom.routes.ts',
      entryOut: '.vector/custom.entry.ts',
      exclude: ['*.skip.ts'],
      aot: false,
      recordOrder: false,
      orderFile: './startup.order',
      explain: 'json',
      forwardedFlags: ['--external', 'sharp', '--asset', './public', '--minify', '--target', 'bun-linux-x64'],
    });
  });

  it('supports --aot-record-order, bare --explain, -- passthrough, and custom positional entry', () => {
    const res = parseCompileCliArgs([
      '--aot',
      '--aot-record-order',
      '--explain',
      '--outfile=dist/bin',
      './src/custom-entry.ts',
      '--',
      '--define',
      'FOO=bar',
    ]);

    expect(res.ok).toBe(true);
    const args = (res as { ok: true; args: ParsedCompileArgs }).args;
    expect(args.aot).toBe(true);
    expect(args.recordOrder).toBe(true);
    expect(args.explain).toBe(true);
    expect(args.outfile).toBe('dist/bin');
    expect(args.customEntry).toBe('./src/custom-entry.ts');
    expect(args.forwardedFlags).toEqual(['--define', 'FOO=bar']);
  });

  it('rejects missing values, empty = values, and conflicting --record-order + --order', () => {
    expect(parseCompileCliArgs(['--outfile'])).toEqual({
      ok: false,
      message: "Option '--outfile' requires a non-empty value",
    });
    expect(parseCompileCliArgs(['-o', '--minify'])).toEqual({
      ok: false,
      message: "Option '-o' requires a non-empty value",
    });
    expect(parseCompileCliArgs(['--order'])).toEqual({
      ok: false,
      message: "Option '--order' requires a non-empty value",
    });
    expect(parseCompileCliArgs(['--order='])).toEqual({
      ok: false,
      message: "Option '--order' requires a non-empty value",
    });
    expect(parseCompileCliArgs(['--explain='])).toEqual({
      ok: false,
      message: "Option '--explain' requires a non-empty value",
    });
    expect(parseCompileCliArgs(['--record-order', '--order', 'app.order'])).toEqual({
      ok: false,
      message:
        "Cannot combine '--record-order' with '--order': record an order file first with '--record-order', then recompile with '--order <file>'.",
    });
    // --help bypasses the conflict check so usage is always accessible.
    const helpWithConflict = parseCompileCliArgs(['--record-order', '--order', 'app.order', '--help']);
    expect(helpWithConflict.ok).toBe(true);
  });
});

describe('vector compile CLI dispatch', () => {
  it('prints compile in top-level --help and handles `vector compile --help` with exit 0', async () => {
    const topHelp: string[] = [];
    expect(await main(['--help'], { log: (m) => topHelp.push(m) })).toBe(0);
    expect(topHelp.join('\n')).toContain('compile');

    const compileHelp: string[] = [];
    expect(await main(['compile', '--help'], { log: (m) => compileHelp.push(m) })).toBe(0);
    const helpText = compileHelp.join('\n');
    expect(helpText).toContain('Usage: vector compile');
    expect(helpText).toContain('--outfile');
    expect(helpText).toContain('--record-order');
    expect(helpText).toContain('--order');
    expect(helpText).toContain('--explain');
  });

  it('generates manifest + entrypoint and invokes `bun compile` on AOT-capable Bun', async () => {
    const root = await makeTempDir('vec-cli-compile-aot-');
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(join(root, 'vector.config.ts'), `export default { port: 3000 };\n`);
    await writeFile(join(root, 'routes', 'hello.ts'), `export default () => 'hi';\n`);

    const spawned: Array<{ cmd: string[]; cwd: string }> = [];
    const code = await main(
      ['compile', '-o', 'dist/my-server', '--record-order', '--explain=summary', '--external', 'sharp'],
      {
        cwd: root,
        compilerCapabilities: AOT_SUBCOMMAND_CAPS,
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
      'compile',
      '--outfile',
      'dist/my-server',
      '--aot-record-order',
      '--explain=summary',
      '--external',
      'sharp',
      join(root, '.vector', 'entry.generated.ts'),
    ]);
  });

  it('falls back to `bun build --compile` on stable Bun 1.4.5 and fails fast on AOT-only flags without generating files', async () => {
    const root = await makeTempDir('vec-cli-compile-stable-');
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(join(root, 'routes', 'ping.ts'), `export default () => 'pong';\n`);

    const errLogs: string[] = [];
    const failSpawned: string[][] = [];
    const failCode = await runCompileCli(['--record-order', '-o', 'dist/app'], {
      cwd: root,
      capabilities: STABLE_BUN_CAPS,
      log: (m) => errLogs.push(m),
      spawn: (cmd) => {
        failSpawned.push(cmd);
        return { exitCode: 0 };
      },
    });
    expect(failCode).toBe(1);
    expect(failSpawned).toHaveLength(0);
    expect(existsSync(join(root, '.vector', 'routes.generated.ts'))).toBe(false);
    expect(errLogs.some((line) => line.includes('--record-order') && line.includes('AOT-capable Bun'))).toBe(true);

    const spawned: string[][] = [];
    const okCode = await runCompileCli(['-o', 'dist/app', '--order', './app.order', '--minify'], {
      cwd: root,
      capabilities: STABLE_BUN_CAPS,
      log: () => {},
      spawn: (cmd) => {
        spawned.push(cmd);
        return { exitCode: 0 };
      },
    });
    expect(okCode).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toEqual([
      process.execPath,
      'build',
      '--compile',
      '--bytecode',
      '--bytecode-order',
      './app.order',
      '--outfile',
      'dist/app',
      '--minify',
      join(root, '.vector', 'entry.generated.ts'),
    ]);
  });

  it('returns exit 2 on invalid args and exit 1 on missing custom entry or missing --config', async () => {
    const root = await makeTempDir('vec-cli-compile-err-');
    expect(await runCompileCli(['--outfile'], { cwd: root, log: () => {} })).toBe(2);
    expect(await runCompileCli(['--record-order', '--order', 'x.order'], { cwd: root, log: () => {} })).toBe(2);
    expect(
      await runCompileCli(['./does-not-exist.ts'], { cwd: root, capabilities: STABLE_BUN_CAPS, log: () => {} })
    ).toBe(1);
    expect(
      await runCompileCli(['--config', './missing.config.ts'], {
        cwd: root,
        capabilities: STABLE_BUN_CAPS,
        log: () => {},
      })
    ).toBe(1);
  });
});
