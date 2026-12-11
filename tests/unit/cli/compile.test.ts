import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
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

const TOP_HELP_STABLE = `Usage: bun <command> [...flags] [...args]

Commands:
  run       ./my-script.ts       Execute a file with Bun
  build     ./a.ts ./b.jsx       Bundle TypeScript & JavaScript into a single file

Flags:
  --compile
`;

const TOP_HELP_WITH_COMPILE = `Usage: bun <command> [...flags] [...args]

Commands:
  run       ./my-script.ts       Execute a file with Bun
  build     ./a.ts ./b.jsx       Bundle TypeScript & JavaScript into a single file
  compile   ./a.ts               Compile ahead of time

Flags:
  -h, --help
`;

describe('detectBunAotSupport()', () => {
  it('detects stable Bun 1.4.5 without invoking `bun compile --help`', () => {
    const probed: string[][] = [];
    const caps = detectBunAotSupport('/fake/bun-1.4.5', (cmd) => {
      probed.push(cmd);
      if (cmd[1] === '--help') {
        return { exitCode: 0, stdout: TOP_HELP_STABLE, stderr: '' };
      }
      if (cmd[1] === 'compile') {
        throw new Error('must not invoke `bun compile` when top-level `bun --help` does not list `compile`');
      }
      return {
        exitCode: 0,
        stdout: 'bun build [flags] <entrypoint>\n  --compile\n  --bytecode\n  --bytecode-order=<val>\n',
        stderr: '',
      };
    });

    expect(probed).toEqual([
      ['/fake/bun-1.4.5', '--help'],
      ['/fake/bun-1.4.5', 'build', '--help'],
    ]);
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
      if (cmd[1] === '--help') {
        return { exitCode: 0, stdout: TOP_HELP_WITH_COMPILE, stderr: '' };
      }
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
      if (cmd[1] === '--help') {
        return { exitCode: 0, stdout: TOP_HELP_STABLE, stderr: '' };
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
      if (cmd[1] === '--help') {
        return { exitCode: 0, stdout: TOP_HELP_WITH_COMPILE, stderr: '' };
      }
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

  it('never executes package.json "compile" scripts or ./compile.ts in cwd on Bun 1.4.5', async () => {
    const dir = await makeTempDir('vec-probe-safety-');
    const originalCwd = process.cwd();
    const pwnedScriptPath = join(dir, 'pwned-script.txt');
    const pwnedFilePath = join(dir, 'pwned-file.txt');

    try {
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'probe-safety-fixture',
          scripts: {
            compile: `bun -e "require('node:fs').writeFileSync(${JSON.stringify(pwnedScriptPath)}, 'pwned')"`,
          },
        }),
        'utf-8'
      );
      await writeFile(
        join(dir, 'compile.ts'),
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pwnedFilePath)}, 'pwned');\n`,
        'utf-8'
      );

      process.chdir(dir);
      resetBunAotSupportCache();
      const caps = detectBunAotSupport(process.execPath);

      expect(typeof caps.hasCompileSubcommand).toBe('boolean');
      expect(existsSync(pwnedScriptPath)).toBe(false);
      expect(existsSync(pwnedFilePath)).toBe(false);
    } finally {
      process.chdir(originalCwd);
      resetBunAotSupportCache();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('handles missing/unspawnable bun binaries gracefully without throwing', () => {
    resetBunAotSupportCache();
    const caps = detectBunAotSupport('/nonexistent/vector-fake-bun-binary');
    expect(caps.hasAotCompile).toBe(false);
    expect(caps.hasCompileSubcommand).toBe(false);
    expect(caps.hasBytecodeOrder).toBe(false);
    resetBunAotSupportCache();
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

  it('forces non-AOT `bun build --compile` when aot: false even on AOT-capable Bun', () => {
    const args = buildCompileArgs(
      {
        bunExecPath: '/bin/bun',
        entrypoint: '.vector/entry.generated.ts',
        outfile: 'dist/server',
        aot: false,
        orderFile: './profile.order',
      },
      AOT_SUBCOMMAND_CAPS
    );

    expect(args).toEqual([
      '/bin/bun',
      'build',
      '--compile',
      '--bytecode',
      '--format',
      'esm',
      '--bytecode-order',
      './profile.order',
      '--outfile',
      'dist/server',
      '.vector/entry.generated.ts',
    ]);
  });

  it('emits `bun build --compile` on stable Bun 1.4.5 and maps --order to --bytecode --format esm --bytecode-order', () => {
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
      '--format',
      'esm',
      '--bytecode-order',
      './profile.order',
      '--outfile',
      'dist/server',
      '.vector/entry.generated.ts',
    ]);

    // Does not duplicate --bytecode or --format when explicitly forwarded.
    const withExistingFlags = buildCompileArgs(
      {
        bunExecPath: '/bin/bun',
        entrypoint: '.vector/entry.generated.ts',
        outfile: 'dist/server',
        orderFile: './profile.order',
        forwardedFlags: ['--bytecode=true', '--format=cjs'],
      },
      STABLE_BUN_CAPS
    );
    expect(withExistingFlags).toEqual([
      '/bin/bun',
      'build',
      '--compile',
      '--bytecode-order',
      './profile.order',
      '--outfile',
      'dist/server',
      '--bytecode=true',
      '--format=cjs',
      '.vector/entry.generated.ts',
    ]);
  });

  // @behaviour COMPILE-014
  it('builds ESM for a forwarded --bytecode on stable Bun unless a --format is forwarded', () => {
    const compileArgs = (
      forwardedFlags: string[],
      extra: { aot?: boolean; caps?: BunCompilerCapabilities } = {}
    ): string[] =>
      buildCompileArgs(
        { entrypoint: 'entry.ts', outfile: 'dist/server', aot: extra.aot, forwardedFlags },
        extra.caps ?? STABLE_BUN_CAPS
      );

    /** The module format Bun builds: the last `--format` given before `--`, else `cjs` with `--bytecode` and `esm` without. */
    const formatBunBuilds = (argv: string[]): string => {
      const endOfFlags = argv.indexOf('--');
      const opts = endOfFlags === -1 ? argv : argv.slice(0, endOfFlags);
      let format = opts.some((flag) => flag === '--bytecode' || flag === '--bytecode=true') ? 'cjs' : 'esm';
      for (const [i, flag] of opts.entries()) {
        if (flag === '--format') format = opts[i + 1] ?? format;
        if (flag.startsWith('--format=')) format = flag.slice('--format='.length);
      }
      return format;
    };

    const countFormatFlags = (argv: string[]): number => {
      const endOfFlags = argv.indexOf('--');
      const opts = endOfFlags === -1 ? argv : argv.slice(0, endOfFlags);
      return opts.filter((flag) => flag === '--format' || flag.startsWith('--format=')).length;
    };

    // Injects `--format esm` once when `--bytecode` (or `--bytecode=true`) is forwarded without `--format`.
    for (const flags of [
      ['--bytecode'],
      ['--bytecode=true'],
      ['--bytecode', '--bytecode'],
      ['--minify', '--bytecode', '--asset', './public'],
    ]) {
      const argv = compileArgs(flags);
      expect(formatBunBuilds(argv)).toBe('esm');
      expect(countFormatFlags(argv)).toBe(1);
    }

    // Also applies when `--no-aot` selects `bun build --compile` on an AOT-capable Bun.
    const noAotArgv = compileArgs(['--bytecode'], { aot: false, caps: AOT_SUBCOMMAND_CAPS });
    expect(formatBunBuilds(noAotArgv)).toBe('esm');
    expect(countFormatFlags(noAotArgv)).toBe(1);

    // Honours an explicitly forwarded `--format` (either form, either position, or repeated) without duplicating it.
    for (const [flags, expectedFormat, expectedCount] of [
      [['--bytecode', '--format', 'cjs'], 'cjs', 1],
      [['--format', 'cjs', '--bytecode'], 'cjs', 1],
      [['--bytecode', '--format=cjs'], 'cjs', 1],
      [['--format=cjs', '--bytecode'], 'cjs', 1],
      [['--bytecode', '--format', 'esm'], 'esm', 1],
      [['--bytecode', '--format=esm'], 'esm', 1],
      [['--bytecode', '--format', 'esm', '--format', 'cjs'], 'cjs', 2],
    ] as const) {
      const argv = compileArgs([...flags]);
      expect(formatBunBuilds(argv)).toBe(expectedFormat);
      expect(countFormatFlags(argv)).toBe(expectedCount);
    }

    // Does not inject `--format` when bytecode is disabled or only appears after a `--` separator.
    for (const flags of [['--no-bytecode'], ['--bytecode=false'], ['--', '--bytecode']]) {
      expect(countFormatFlags(compileArgs(flags))).toBe(0);
    }

    // A `--format` token after `--` is not a Bun flag, so `--bytecode` before `--` still gets `--format esm`.
    const afterSeparator = compileArgs(['--bytecode', '--', '--format=cjs']);
    expect(formatBunBuilds(afterSeparator)).toBe('esm');
    expect(countFormatFlags(afterSeparator)).toBe(1);

    // Values of value-taking Bun flags (e.g. `--compile-exec-argv`, `--external`, `-e`, `--outfile`, `--format`)
    // must not be misread as `--format`, `--bytecode`, or `--no-bytecode`.
    const injectedPrefix = (argv: string[]): string[] => argv.slice(0, argv.indexOf('--outfile'));

    for (const flags of [
      ['--bytecode', '--compile-exec-argv', '--format=json'],
      ['--bytecode', '--external', '--format'],
      ['--bytecode', '-e', '--format'],
      ['--outfile', '--format', '--bytecode'],
      ['--compile-exec-argv', '--', '--bytecode'],
      ['--sourcemap', '--bytecode'],
    ]) {
      expect(injectedPrefix(compileArgs(flags))).toEqual([process.execPath, 'build', '--compile', '--format', 'esm']);
    }

    for (const flags of [
      ['--compile-exec-argv', '--bytecode'],
      ['--format', '--bytecode'],
    ]) {
      expect(injectedPrefix(compileArgs(flags))).toEqual([process.execPath, 'build', '--compile']);
    }

    const orderWithExecArgv = buildCompileArgs(
      {
        bunExecPath: '/bin/bun',
        entrypoint: 'entry.ts',
        outfile: 'dist/server',
        orderFile: 'app.order',
        forwardedFlags: ['--compile-exec-argv', '--no-bytecode'],
      },
      STABLE_BUN_CAPS
    );
    expect(orderWithExecArgv).toEqual([
      '/bin/bun',
      'build',
      '--compile',
      '--bytecode',
      '--format',
      'esm',
      '--bytecode-order',
      'app.order',
      '--outfile',
      'dist/server',
      '--compile-exec-argv',
      '--no-bytecode',
      'entry.ts',
    ]);
  });

  it('fails fast with clear errors on AOT-only flags, --no-aot conflicts, and disabled bytecode with --order', () => {
    expect(() =>
      buildCompileArgs(
        { entrypoint: 'entry.ts', outfile: 'dist/app', recordOrder: true, orderFile: 'a.order' },
        AOT_SUBCOMMAND_CAPS
      )
    ).toThrow(/Cannot combine '--record-order' with '--order'/);

    expect(() =>
      buildCompileArgs(
        { entrypoint: 'entry.ts', outfile: 'dist/app', aot: false, recordOrder: true },
        AOT_SUBCOMMAND_CAPS
      )
    ).toThrow(/Cannot combine '--record-order' with '--no-aot'/);

    expect(() =>
      buildCompileArgs({ entrypoint: 'entry.ts', outfile: 'dist/app', aot: false, explain: true }, AOT_SUBCOMMAND_CAPS)
    ).toThrow(/Cannot combine '--explain' with '--no-aot'/);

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
        { entrypoint: 'entry.ts', outfile: 'dist/app', orderFile: 'a.order', forwardedFlags: ['--no-bytecode'] },
        STABLE_BUN_CAPS
      )
    ).toThrow(/Cannot combine '--order' with '--no-bytecode' or '--bytecode=false'/);

    expect(() =>
      buildCompileArgs(
        { entrypoint: 'entry.ts', outfile: 'dist/app', orderFile: 'a.order', forwardedFlags: ['--bytecode=false'] },
        STABLE_BUN_CAPS
      )
    ).toThrow(/Cannot combine '--order' with '--no-bytecode' or '--bytecode=false'/);

    expect(() =>
      buildCompileArgs(
        { entrypoint: 'entry.ts', outfile: 'dist/app', orderFile: 'a.order' },
        { ...STABLE_BUN_CAPS, hasBytecodeOrder: false }
      )
    ).toThrow(/--order.*requires Bun `--bytecode-order` or AOT support/);
  });
});

describe('parseCompileCliArgs()', () => {
  it('parses all compile flags, short = forms, aliases, and forwarded flags', () => {
    const res = parseCompileCliArgs([
      '-c=./vector.config.ts',
      '-r=./src/routes',
      '-e=*.skip.ts',
      '--out',
      '.vector/custom.routes.ts',
      '--entry-out',
      '.vector/custom.entry.ts',
      '-o=dist/app',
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
      routesOut: '.vector/custom.routes.ts',
      entryOut: '.vector/custom.entry.ts',
      exclude: ['*.skip.ts'],
      recordOrder: false,
      orderFile: './startup.order',
      explain: 'json',
      forwardedFlags: ['--external', 'sharp', '--asset', './public', '--minify', '--target', 'bun-linux-x64'],
    });
    expect(args.aot).toBeUndefined();
  });

  it('supports --aot, --no-aot, --aot-record-order, bare --explain, --compile, -- passthrough, and custom positional entry', () => {
    const res = parseCompileCliArgs([
      '--compile',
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

    const noAot = parseCompileCliArgs([
      '--no-aot',
      '--compile=true',
      '--aot-record-order=true',
      '--no-record-order',
      '--record-order=false',
      '--aot-order=./aot.order',
      '--explain=true',
      '--no-explain',
      '--explain=false',
      '-o',
      'dist/no-aot',
    ]);
    expect(noAot.ok).toBe(true);
    const noAotArgs = (noAot as { ok: true; args: ParsedCompileArgs }).args;
    expect(noAotArgs.aot).toBe(false);
    expect(noAotArgs.recordOrder).toBe(false);
    expect(noAotArgs.orderFile).toBe('./aot.order');
    expect(noAotArgs.explain).toBe(false);
  });

  it('rejects missing values, empty = values, --outdir, --no-compile, --compile=false, and conflicting flags', () => {
    expect(parseCompileCliArgs(['--outfile'])).toEqual({
      ok: false,
      message: "Option '--outfile' requires a non-empty value",
    });
    expect(parseCompileCliArgs(['-o', '--minify'])).toEqual({
      ok: false,
      message: "Option '-o' requires a non-empty value",
    });
    expect(parseCompileCliArgs(['-o='])).toEqual({
      ok: false,
      message: "Option '-o' requires a non-empty value",
    });
    expect(parseCompileCliArgs(['-c='])).toEqual({
      ok: false,
      message: "Option '-c' requires a non-empty value",
    });
    expect(parseCompileCliArgs(['-r='])).toEqual({
      ok: false,
      message: "Option '-r' requires a non-empty value",
    });
    expect(parseCompileCliArgs(['-e='])).toEqual({
      ok: false,
      message: "Option '-e' requires a non-empty value",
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
    expect(parseCompileCliArgs(['--outdir', 'dist'])).toEqual({
      ok: false,
      message:
        "Option '--outdir' is not supported by 'vector compile' (standalone compilation outputs a single executable); use '-o, --outfile <path>' instead.",
    });
    expect(parseCompileCliArgs(['--outdir=dist'])).toEqual({
      ok: false,
      message:
        "Option '--outdir' is not supported by 'vector compile' (standalone compilation outputs a single executable); use '-o, --outfile <path>' instead.",
    });
    expect(parseCompileCliArgs(['--no-compile'])).toEqual({
      ok: false,
      message:
        "Option '--no-compile' is not supported by 'vector compile'; use 'vector build --no-compile' to bundle JS without compiling.",
    });
    expect(parseCompileCliArgs(['--compile=false'])).toEqual({
      ok: false,
      message:
        "Option '--compile=false' is not supported by 'vector compile'; use 'vector build --no-compile' to bundle JS without compiling.",
    });
    expect(parseCompileCliArgs(['--record-order', '--order', 'app.order'])).toEqual({
      ok: false,
      message:
        "Cannot combine '--record-order' with '--order': record an order file first with '--record-order', then recompile with '--order <file>'.",
    });
    expect(parseCompileCliArgs(['--no-aot', '--record-order'])).toEqual({
      ok: false,
      message: "Cannot combine '--record-order' with '--no-aot': '--record-order' requires AOT compilation.",
    });
    expect(parseCompileCliArgs(['--aot=false', '--explain'])).toEqual({
      ok: false,
      message: "Cannot combine '--explain' with '--no-aot': '--explain' requires AOT compilation.",
    });

    // --help bypasses conflict checks so usage is always accessible.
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
    try {
      await mkdir(join(root, 'routes'), { recursive: true });
      await writeFile(join(root, 'vector.config.ts'), `export default { port: 3000 };\n`);
      await writeFile(join(root, 'routes', 'hello.ts'), `export default () => 'hi';\n`);

      const spawned: Array<{ cmd: string[]; cwd: string }> = [];
      const code = await main(
        ['compile', '-o=dist/my-server', '--record-order', '--explain=summary', '--external', 'sharp'],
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
        '--define',
        'process.env.NODE_ENV=process.env.NODE_ENV',
        '--external',
        'sharp',
        join(root, '.vector', 'entry.generated.ts'),
      ]);

      // `--no-aot` forces non-AOT `bun build --compile` even on an AOT-capable Bun.
      const noAotSpawned: string[][] = [];
      const noAotCode = await main(['compile', '--no-aot', '-o', 'dist/non-aot'], {
        cwd: root,
        compilerCapabilities: AOT_SUBCOMMAND_CAPS,
        log: () => {},
        spawn: (cmd) => {
          noAotSpawned.push(cmd);
          return { exitCode: 0 };
        },
      });
      expect(noAotCode).toBe(0);
      expect(noAotSpawned[0]).toEqual([
        process.execPath,
        'build',
        '--compile',
        '--outfile',
        'dist/non-aot',
        '--define',
        'process.env.NODE_ENV=process.env.NODE_ENV',
        join(root, '.vector', 'entry.generated.ts'),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('falls back to `bun build --compile` on stable Bun 1.4.5 and fails fast on AOT-only flags without generating files', async () => {
    const root = await makeTempDir('vec-cli-compile-stable-');
    try {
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
        '--format',
        'esm',
        '--bytecode-order',
        './app.order',
        '--outfile',
        'dist/app',
        '--define',
        'process.env.NODE_ENV=process.env.NODE_ENV',
        '--minify',
        join(root, '.vector', 'entry.generated.ts'),
      ]);

      // `vector compile -- --bytecode` (and `-e --format` after `--`) forwards flags and injects `--format esm`.
      const bytecodeSpawned: string[][] = [];
      const bytecodeCode = await runCompileCli(['-o', 'dist/app', '--', '--bytecode', '-e', '--format'], {
        cwd: root,
        capabilities: STABLE_BUN_CAPS,
        log: () => {},
        spawn: (cmd) => {
          bytecodeSpawned.push(cmd);
          return { exitCode: 0 };
        },
      });
      expect(bytecodeCode).toBe(0);
      expect(bytecodeSpawned[0]).toEqual([
        process.execPath,
        'build',
        '--compile',
        '--format',
        'esm',
        '--outfile',
        'dist/app',
        '--define',
        'process.env.NODE_ENV=process.env.NODE_ENV',
        '--bytecode',
        '-e',
        '--format',
        join(root, '.vector', 'entry.generated.ts'),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns exit 2 on invalid/incompatible args and exit 1 on missing custom entry or missing --config', async () => {
    const root = await makeTempDir('vec-cli-compile-err-');
    try {
      expect(await runCompileCli(['--outfile'], { cwd: root, log: () => {} })).toBe(2);
      expect(await runCompileCli(['--outdir', 'dist/out'], { cwd: root, log: () => {} })).toBe(2);
      expect(await runCompileCli(['--no-compile'], { cwd: root, log: () => {} })).toBe(2);
      expect(await runCompileCli(['--compile=false'], { cwd: root, log: () => {} })).toBe(2);
      expect(await runCompileCli(['--record-order', '--order', 'x.order'], { cwd: root, log: () => {} })).toBe(2);
      expect(await runCompileCli(['--no-aot', '--record-order'], { cwd: root, log: () => {} })).toBe(2);
      expect(await runCompileCli(['--no-aot', '--explain'], { cwd: root, log: () => {} })).toBe(2);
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
