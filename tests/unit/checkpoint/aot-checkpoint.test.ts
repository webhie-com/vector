import { describe, expect, it, spyOn } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointPackager } from '../../../src/checkpoint/artifacts/packager';
import { CheckpointBundler, defaultCheckpointEntrypoint } from '../../../src/checkpoint/bundler';
import { type CheckpointCliManager, runCheckpointCli } from '../../../src/checkpoint/cli';
import { parseManifest } from '../../../src/checkpoint/manager';
import {
  assertCheckpointPlatformCompatibility,
  buildCheckpointSpawnCommand,
  CheckpointProcessManager,
} from '../../../src/checkpoint/process-manager';
import type { CheckpointManifest, CheckpointPublishOptions } from '../../../src/checkpoint/types';
import { type BunCompilerCapabilities, buildCheckpointAotCompileArgs } from '../../../src/utils/bun-compiler';
import { makeTempDir } from '../../helpers/tmp';

const VALID_HASH = sha256Hex(new TextEncoder().encode('placeholder'));

function makeAotManifest(overrides: Partial<CheckpointManifest> = {}): CheckpointManifest {
  return {
    formatVersion: 1,
    version: '1.0.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    entrypoint: 'checkpoint',
    compileMode: 'aot',
    platform: process.platform,
    arch: process.arch,
    routes: [],
    assets: [],
    bundleHash: VALID_HASH,
    bundleSize: 11,
    readyProtocol: 4,
    ...overrides,
  };
}

describe('AOT checkpoint manifest parsing & validation', () => {
  it('round-trips compileMode, platform, and arch in parseManifest()', () => {
    const parsed = parseManifest({
      version: '2.0.0',
      entrypoint: 'checkpoint',
      compileMode: 'aot',
      platform: 'linux',
      arch: 'x64',
      bundleHash: VALID_HASH,
      bundleSize: 1024,
    });

    expect(parsed.entrypoint).toBe('checkpoint');
    expect(parsed.compileMode).toBe('aot');
    expect(parsed.platform).toBe('linux');
    expect(parsed.arch).toBe('x64');
  });

  it('keeps backwards compatibility with legacy manifests omitting compileMode/platform/arch', () => {
    const parsed = parseManifest({
      version: '1.0.0',
      entrypoint: 'checkpoint.js',
      bundleHash: VALID_HASH,
      bundleSize: 128,
    });

    expect(parsed.entrypoint).toBe('checkpoint.js');
    expect(parsed.compileMode).toBeUndefined();
    expect(parsed.platform).toBeUndefined();
    expect(parsed.arch).toBeUndefined();
  });

  it('rejects invalid compileMode, empty platform, or empty arch in parseManifest()', () => {
    expect(() =>
      parseManifest({
        version: '1.0.0',
        entrypoint: 'checkpoint',
        compileMode: 'wasm',
        bundleHash: VALID_HASH,
      })
    ).toThrow(/compileMode must be "js" or "aot"/);

    expect(() =>
      parseManifest({
        version: '1.0.0',
        entrypoint: 'checkpoint',
        compileMode: 'aot',
        platform: '',
        arch: 'x64',
        bundleHash: VALID_HASH,
      })
    ).toThrow(/platform must be a non-empty string/);

    expect(() =>
      parseManifest({
        version: '1.0.0',
        entrypoint: 'checkpoint',
        compileMode: 'aot',
        platform: 'linux',
        arch: '   ',
        bundleHash: VALID_HASH,
      })
    ).toThrow(/arch must be a non-empty string/);
  });
});

describe('CheckpointProcessManager AOT platform/arch guards and spawn command', () => {
  it('rejects platform mismatch, arch mismatch, and missing platform/arch metadata before spawning', async () => {
    const storageDir = await makeTempDir('vec-aot-mismatch-');
    const processManager = new CheckpointProcessManager(2000);
    const spawnSpy = spyOn(Bun, 'spawn');

    const otherPlatform: NodeJS.Platform = process.platform === 'linux' ? 'darwin' : 'linux';
    const otherArch = process.arch === 'x64' ? 'arm64' : 'x64';

    try {
      await expect(
        processManager.spawn(makeAotManifest({ version: '1.0.1', platform: otherPlatform }), storageDir)
      ).rejects.toThrow(
        new RegExp(
          `Cannot spawn AOT checkpoint "1\\.0\\.1": built for ${otherPlatform}/${process.arch}, but host is ${process.platform}/${process.arch}`
        )
      );

      await expect(
        processManager.spawn(makeAotManifest({ version: '1.0.2', arch: otherArch }), storageDir)
      ).rejects.toThrow(
        new RegExp(
          `Cannot spawn AOT checkpoint "1\\.0\\.2": built for ${process.platform}/${otherArch}, but host is ${process.platform}/${process.arch}`
        )
      );

      await expect(
        processManager.spawn(makeAotManifest({ version: '1.0.3', platform: undefined }), storageDir)
      ).rejects.toThrow(
        new RegExp(
          `Cannot spawn AOT checkpoint "1\\.0\\.3": built for unknown/${process.arch}, but host is ${process.platform}/${process.arch}`
        )
      );

      await expect(
        processManager.spawn(makeAotManifest({ version: '1.0.4', arch: undefined }), storageDir)
      ).rejects.toThrow(
        new RegExp(
          `Cannot spawn AOT checkpoint "1\\.0\\.4": built for ${process.platform}/unknown, but host is ${process.platform}/${process.arch}`
        )
      );

      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
      await processManager.stopAll();
      await fs.rm(storageDir, { recursive: true, force: true });
    }
  });

  it('assertCheckpointPlatformCompatibility allows matching AOT hosts and ignores js/legacy manifests', () => {
    expect(() =>
      assertCheckpointPlatformCompatibility(makeAotManifest(), process.platform, process.arch)
    ).not.toThrow();
    expect(() =>
      assertCheckpointPlatformCompatibility(
        makeAotManifest({ compileMode: 'js', platform: 'darwin', arch: 'arm64' }),
        'linux',
        'x64'
      )
    ).not.toThrow();
    expect(() =>
      assertCheckpointPlatformCompatibility(
        makeAotManifest({ compileMode: undefined, platform: undefined, arch: undefined }),
        'linux',
        'x64'
      )
    ).not.toThrow();
  });

  it('buildCheckpointSpawnCommand uses direct binary execution for aot and `[execPath, run, bundlePath]` for js/omitted', () => {
    expect(
      buildCheckpointSpawnCommand(makeAotManifest({ compileMode: 'aot' }), '/store/1.0.0/checkpoint', '/bin/bun')
    ).toEqual(['/store/1.0.0/checkpoint']);
    expect(
      buildCheckpointSpawnCommand(
        makeAotManifest({ compileMode: 'js', entrypoint: 'checkpoint.js' }),
        '/store/1.0.0/checkpoint.js',
        '/bin/bun'
      )
    ).toEqual(['/bin/bun', 'run', '/store/1.0.0/checkpoint.js']);
    expect(
      buildCheckpointSpawnCommand(
        makeAotManifest({ compileMode: undefined, entrypoint: 'checkpoint.js' }),
        '/store/1.0.0/checkpoint.js',
        '/bin/bun'
      )
    ).toEqual(['/bin/bun', 'run', '/store/1.0.0/checkpoint.js']);
  });
});

describe('CheckpointBundler AOT helpers & CheckpointPackager executable permissions', () => {
  it('derives platform-appropriate default checkpoint entrypoint filenames', () => {
    expect(defaultCheckpointEntrypoint('js', 'linux')).toBe('checkpoint.js');
    expect(defaultCheckpointEntrypoint('js', 'win32')).toBe('checkpoint.js');
    expect(defaultCheckpointEntrypoint('aot', 'linux')).toBe('checkpoint');
    expect(defaultCheckpointEntrypoint('aot', 'darwin')).toBe('checkpoint');
    expect(defaultCheckpointEntrypoint('aot', 'win32')).toBe('checkpoint.exe');
  });

  it('builds AOT checkpoint compile args across stable Bun and AOT canary variants', () => {
    const stableCaps: BunCompilerCapabilities = {
      hasAotCompile: false,
      hasCompileSubcommand: false,
      hasBytecodeOrder: true,
      recordOrderFlag: '--aot-record-order',
      aotOrderFlag: '--order',
    };
    const buildFlagCaps: BunCompilerCapabilities = {
      hasAotCompile: true,
      hasCompileSubcommand: false,
      hasBytecodeOrder: true,
      recordOrderFlag: '--aot-record-order',
      aotOrderFlag: '--order',
    };
    const subcmdCaps: BunCompilerCapabilities = {
      hasAotCompile: true,
      hasCompileSubcommand: true,
      hasBytecodeOrder: true,
      recordOrderFlag: '--aot-record-order',
      aotOrderFlag: '--order',
    };

    expect(
      buildCheckpointAotCompileArgs(
        { bunExecPath: '/bin/bun', entrypointPath: '/s/entry.ts', outputPath: '/s/checkpoint' },
        stableCaps
      )
    ).toEqual([
      '/bin/bun',
      'build',
      '--compile',
      '--minify',
      '--outfile',
      '/s/checkpoint',
      '--define',
      'process.env.NODE_ENV=process.env.NODE_ENV',
      '/s/entry.ts',
    ]);

    expect(
      buildCheckpointAotCompileArgs(
        { bunExecPath: '/bin/bun', entrypointPath: '/s/entry.ts', outputPath: '/s/checkpoint' },
        buildFlagCaps
      )
    ).toEqual([
      '/bin/bun',
      'build',
      '--compile',
      '--aot',
      '--minify',
      '--outfile',
      '/s/checkpoint',
      '--define',
      'process.env.NODE_ENV=process.env.NODE_ENV',
      '/s/entry.ts',
    ]);

    expect(
      buildCheckpointAotCompileArgs(
        { bunExecPath: '/bin/bun', entrypointPath: '/s/entry.ts', outputPath: '/s/checkpoint' },
        subcmdCaps
      )
    ).toEqual([
      '/bin/bun',
      'compile',
      '--outfile',
      '/s/checkpoint',
      '--define',
      'process.env.NODE_ENV=process.env.NODE_ENV',
      '/s/entry.ts',
    ]);
  });

  it('preserves 0o755 executable permissions when packaging an AOT checkpoint binary archive', async () => {
    const storageDir = await makeTempDir('vec-packager-exec-');
    try {
      const versionDir = join(storageDir, '1.0.0');
      await fs.mkdir(versionDir, { recursive: true });
      const binPath = join(versionDir, 'checkpoint');
      await fs.writeFile(binPath, '#!/bin/sh\necho ok\n', 'utf-8');
      await fs.chmod(binPath, 0o755);

      const packager = new CheckpointPackager(storageDir, 'gzip');
      const result = await packager.packageVersion('1.0.0');
      const archivePath = join(storageDir, result.archivePath);
      expect(existsSync(archivePath)).toBe(true);
      expect(result.archiveHash).toMatch(/^[a-f0-9]{64}$/);
      expect(result.archiveSize).toBeGreaterThan(0);

      const extractDir = join(storageDir, 'extracted');
      await fs.mkdir(extractDir, { recursive: true });
      const untar = Bun.spawnSync(['tar', '-xzf', archivePath, '-C', extractDir], { stdout: 'pipe', stderr: 'pipe' });
      expect(untar.exitCode).toBe(0);

      const extractedStats = await fs.stat(join(extractDir, 'checkpoint'));
      expect(extractedStats.mode & 0o111).toBeGreaterThan(0);
      expect(extractedStats.size).toBeGreaterThan(0);
    } finally {
      await fs.rm(storageDir, { recursive: true, force: true });
    }
  });

  it('cleans up partial output file when CheckpointBundler AOT compilation fails', async () => {
    const workDir = await makeTempDir('vec-bundler-partial-');
    try {
      const outputPath = join(workDir, 'checkpoint');
      const fakeCompiler = join(workDir, 'fake-bun.sh');
      await fs.writeFile(
        fakeCompiler,
        `#!/bin/sh\nprintf 'partial-bytes' > ${JSON.stringify(outputPath)}\necho 'simulated compiler crash' >&2\nexit 1\n`,
        'utf-8'
      );
      await fs.chmod(fakeCompiler, 0o755);

      const bundler = new CheckpointBundler();
      const stableCaps: BunCompilerCapabilities = {
        hasAotCompile: false,
        hasCompileSubcommand: false,
        hasBytecodeOrder: true,
        recordOrderFlag: '--aot-record-order',
        aotOrderFlag: '--order',
      };

      await expect(
        bundler.bundle({
          entrypointPath: join(workDir, 'entry.ts'),
          outputDir: workDir,
          outputFile: 'checkpoint',
          compileMode: 'aot',
          bunExecPath: fakeCompiler,
          compilerCapabilities: stableCaps,
        })
      ).rejects.toThrow(/Checkpoint AOT bundle failed.*simulated compiler crash/s);

      expect(existsSync(outputPath)).toBe(false);
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  });

  it('bundles default JS checkpoints without baking build-time NODE_ENV', async () => {
    const workDir = await makeTempDir('vec-bundler-js-node-env-');
    const previousNodeEnv = process.env.NODE_ENV;
    const sentinel = 'vec-bundler-build-time-sentinel';

    try {
      const entrypointPath = join(workDir, 'entry.ts');
      const outputDir = join(workDir, 'out');
      await fs.writeFile(
        entrypointPath,
        `export function readNodeEnv() {
  return {
    dot: process.env.NODE_ENV,
    bracket: process.env['NODE_ENV'],
  };
}
`,
        'utf-8'
      );

      process.env.NODE_ENV = sentinel;
      const bundler = new CheckpointBundler();
      const result = await bundler.bundle({ entrypointPath, outputDir });

      expect(result.outputPath).toBe(join(outputDir, 'checkpoint.js'));
      expect(result.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(result.size).toBeGreaterThan(0);

      const emittedCode = await fs.readFile(result.outputPath, 'utf-8');
      expect(emittedCode).not.toContain(sentinel);

      const mod = (await import(pathToFileURL(result.outputPath).href)) as {
        readNodeEnv: () => { dot: string | undefined; bracket: string | undefined };
      };

      process.env.NODE_ENV = 'runtime-staging';
      expect(mod.readNodeEnv()).toEqual({ dot: 'runtime-staging', bracket: 'runtime-staging' });

      delete process.env.NODE_ENV;
      expect(mod.readNodeEnv()).toEqual({ dot: undefined, bracket: undefined });
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
      await fs.rm(workDir, { recursive: true, force: true });
    }
  });
});

describe('vector checkpoint publish --aot CLI parsing', () => {
  it('passes compileMode: "aot" when --aot is set and omits it when not set', async () => {
    const calls: CheckpointPublishOptions[] = [];
    const logs: string[] = [];

    const createManager = (): CheckpointCliManager => ({
      publish: async (options) => {
        calls.push(options);
        return makeAotManifest({
          version: options.version,
          compileMode: options.compileMode ?? 'js',
          entrypoint: options.compileMode === 'aot' ? 'checkpoint' : 'checkpoint.js',
        });
      },
      listVersions: async () => [],
      getActive: async () => null,
      setActive: async () => {},
      remove: async () => {},
    });

    const aotCode = await runCheckpointCli(
      ['publish', '--version', '2.0.0', '--routes', './routes', '--aot', '--experimental'],
      {
        log: (m) => logs.push(m),
        createManager,
      }
    );
    expect(aotCode).toBe(0);
    expect(calls[0]!.compileMode).toBe('aot');
    expect(logs.some((line) => line.includes('Compile mode: aot'))).toBe(true);

    const jsCode = await runCheckpointCli(['publish', '--version', '2.0.1', '--routes', './routes', '--experimental'], {
      log: () => {},
      createManager,
    });
    expect(jsCode).toBe(0);
    expect(calls[1]!.compileMode).toBeUndefined();
  });

  it('documents --aot in `vector checkpoint --help`', async () => {
    const lines: string[] = [];
    expect(await runCheckpointCli(['--help'], { log: (m) => lines.push(m) })).toBe(0);
    expect(lines.join('\n')).toContain('--aot');
  });
});
