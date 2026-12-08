// VEC-108: checkpoints are experimental and start only with `experimental: { checkpoints: true }`.
// Written against the public surface: `vector-framework` (src/index.ts), `vector-framework/static`,
// `vector-framework/checkpoint`, and the `vector` CLI run as a real process.
import { afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCheckpointGateway } from '../../../src/checkpoint/index';
import {
  type CheckpointGatewayLike,
  route,
  type StartedVectorApp,
  type StartVectorOptions,
  startVector,
} from '../../../src/index';
import { startVector as startStaticVector } from '../../../src/static';
import { withTempDir } from '../../helpers/tmp';

const REPO_ROOT = join(import.meta.dir, '../../..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const VECTOR_IMPORT = JSON.stringify(join(REPO_ROOT, 'src', 'index.ts'));
const VERSION = '1.0.0';
const FLAG_HINT = 'experimental: { checkpoints: true }';
// The published checkpoint appends its pid here whenever a checkpoint child process loads it.
const SPAWN_MARKER_ENV = 'VEC108_CHECKPOINT_SPAWN_MARKER';

const workDir = await withTempDir('vec-ckpt-exp-');
const storageDir = join(workDir, 'storage');
const optedInCwd = join(workDir, 'opted-in');

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], cwd: string, env: Record<string, string> = {}): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
    // Guard only: a server that starts instead of failing would otherwise never exit.
    timeout: 20_000,
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode: await proc.exited, stdout, stderr };
}

let markerCount = 0;
function newSpawnMarker(): string {
  markerCount += 1;
  return join(workDir, `spawn-${markerCount}.marker`);
}

function spawnedChildPids(marker: string): number[] {
  if (!existsSync(marker)) {
    return [];
  }
  return readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).map(Number);
}

/** Directory holding a `vector.config.ts` with the given body. */
async function configDir(name: string, configBody: string): Promise<string> {
  const dir = join(workDir, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'vector.config.ts'), `export default ${configBody};\n`);
  return dir;
}

beforeAll(async () => {
  const ckptRoutesDir = join(workDir, 'checkpoint-routes');
  await mkdir(ckptRoutesDir, { recursive: true });
  await writeFile(
    join(ckptRoutesDir, 'info.ts'),
    `import { appendFileSync } from 'node:fs';
import { route } from ${VECTOR_IMPORT};

const marker = process.env.${SPAWN_MARKER_ENV};
if (marker) appendFileSync(marker, process.pid + '\\n');

export const info = route({ method: 'GET', path: '/api/info' }, () => ({ source: 'checkpoint', pid: process.pid }));
`
  );

  // Publish + activate through the CLI, opted in via the config file in its cwd. The active
  // version is pre-started on every server start that enables checkpoints.
  await configDir('opted-in', '{ experimental: { checkpoints: true } }');
  const publish = await runCli(
    ['checkpoint', 'publish', '--version', VERSION, '--routes', ckptRoutesDir, '--storage', storageDir],
    optedInCwd
  );
  expect(publish.stderr).toBe('');
  expect(publish.exitCode).toBe(0);
  const activate = await runCli(['checkpoint', 'activate', VERSION, '--storage', storageDir], optedInCwd);
  expect(activate.exitCode).toBe(0);
}, 60_000);

const liveRoutes = [route({ method: 'GET', path: '/api/info' }, () => ({ source: 'live', pid: process.pid }))];
const baseConfig = { port: 0, hostname: '127.0.0.1', openapi: false } as const;

type Starter = (options: StartVectorOptions) => Promise<StartedVectorApp>;
const entrypoints: [string, Starter][] = [
  ['vector-framework', startVector],
  ['vector-framework/static', startStaticVector],
];

function fakeGateway(): CheckpointGatewayLike & { startCalls: number } {
  return {
    startCalls: 0,
    getRequestedVersion: () => null,
    handle: async () => null,
    start() {
      this.startCalls += 1;
    },
  };
}

/** Runs `start` with a fresh spawn marker exported to checkpoint children; returns the app or the rejection. */
async function startWithMarker(
  start: () => Promise<StartedVectorApp>
): Promise<{ app?: StartedVectorApp; error?: unknown; marker: string }> {
  const marker = newSpawnMarker();
  process.env[SPAWN_MARKER_ENV] = marker;
  try {
    return { app: await start(), marker };
  } catch (error) {
    return { error, marker };
  } finally {
    delete process.env[SPAWN_MARKER_ENV];
  }
}

async function expectRejectedWithoutChild(start: () => Promise<StartedVectorApp>): Promise<void> {
  const { app, error, marker } = await startWithMarker(start);
  await app?.shutdown();
  expect(app).toBeUndefined();
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(FLAG_HINT);
  expect(spawnedChildPids(marker)).toEqual([]);
}

function captureExperimentalWarnings(): { warnings: string[]; restore: () => void } {
  const previousLevel = process.env.VECTOR_LOG_LEVEL;
  process.env.VECTOR_LOG_LEVEL = 'warn';
  const warnings: string[] = [];
  const spy = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    const message = args.map(String).join(' ');
    if (/experimental/i.test(message)) {
      warnings.push(message);
    }
  });
  return {
    warnings,
    restore: () => {
      spy.mockRestore();
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    },
  };
}

describe('startVector() without experimental.checkpoints', () => {
  // Enabled checkpoint blocks crossed with each way of not opting in (only the literal `true` opts in).
  const checkpointBlocks = [{}, { enabled: true }, { idleTimeoutMs: 60_000 }];
  const missingFlags = [
    {},
    { experimental: {} },
    { experimental: { checkpoints: false } },
    { experimental: { checkpoints: 'true' as unknown as boolean } },
  ];

  for (const block of checkpointBlocks) {
    for (const flag of missingFlags) {
      it(`rejects checkpoint: ${JSON.stringify(block)} with ${JSON.stringify(flag)} and spawns no child`, async () => {
        await expectRejectedWithoutChild(() =>
          startVector({
            config: { ...baseConfig, ...flag, checkpoint: { ...block, storageDir } },
            routes: liveRoutes,
          })
        );
      }, 20_000);
    }
  }

  it('rejects a checkpoint block on vector-framework/static with the createCheckpointGateway factory', async () => {
    await expectRejectedWithoutChild(() =>
      startStaticVector({
        config: { ...baseConfig, checkpoint: { storageDir } },
        routes: liveRoutes,
        checkpointGateway: createCheckpointGateway,
      })
    );
  }, 20_000);

  for (const [name, start] of entrypoints) {
    it(`${name}: rejects an explicit checkpointGateway instance and never starts it`, async () => {
      const gateway = fakeGateway();
      await expectRejectedWithoutChild(() =>
        start({ config: { ...baseConfig }, routes: liveRoutes, checkpointGateway: gateway })
      );
      expect(gateway.startCalls).toBe(0);
    }, 20_000);

    it(`${name}: rejects an explicit createCheckpointGateway() instance and spawns no child`, async () => {
      await expectRejectedWithoutChild(() =>
        start({
          config: { ...baseConfig },
          routes: liveRoutes,
          checkpointGateway: createCheckpointGateway({ storageDir }),
        })
      );
    }, 20_000);
  }
});

describe('startVector() with experimental.checkpoints: true', () => {
  let capture: ReturnType<typeof captureExperimentalWarnings> | undefined;

  afterEach(() => {
    capture?.restore();
    capture = undefined;
  });

  const optedInStarts: [string, () => Promise<StartedVectorApp>][] = [
    [
      'vector-framework with a checkpoint block',
      () =>
        startVector({
          config: { ...baseConfig, experimental: { checkpoints: true }, checkpoint: { storageDir } },
          routes: liveRoutes,
        }),
    ],
    [
      'vector-framework/static with an explicit gateway',
      () =>
        startStaticVector({
          config: { ...baseConfig, experimental: { checkpoints: true } },
          routes: liveRoutes,
          checkpointGateway: createCheckpointGateway({ storageDir }),
        }),
    ],
  ];

  for (const [name, start] of optedInStarts) {
    it(`${name}: starts checkpoints and logs exactly one experimental warning`, async () => {
      capture = captureExperimentalWarnings();
      const { app, error, marker } = await startWithMarker(start);
      expect(error).toBeUndefined();
      if (!app) {
        throw new Error('server did not start');
      }

      try {
        // The active version was pre-started in its own process.
        const [childPid] = spawnedChildPids(marker);
        expect(childPid).toBeGreaterThan(0);
        expect(childPid).not.toBe(process.pid);

        const res = await fetch(`http://127.0.0.1:${app.config.port}/api/info`, {
          headers: { 'x-vector-checkpoint-version': VERSION },
        });
        expect(await res.json()).toEqual({ source: 'checkpoint', pid: childPid });

        expect(capture.warnings).toHaveLength(1);
        expect(capture.warnings[0]).toContain('not covered by the security policy');
      } finally {
        await app.shutdown();
      }
    }, 30_000);
  }
});

describe('checkpoint config that starts nothing needs no flag', () => {
  let capture: ReturnType<typeof captureExperimentalWarnings> | undefined;

  afterEach(() => {
    capture?.restore();
    capture = undefined;
  });

  const inertStarts: [string, () => Promise<StartedVectorApp>][] = [
    [
      'checkpoint.enabled: false',
      () => startVector({ config: { ...baseConfig, checkpoint: { enabled: false, storageDir } }, routes: liveRoutes }),
    ],
    [
      'checkpointGateway: null with a checkpoint block',
      () =>
        startVector({
          config: { ...baseConfig, checkpoint: { storageDir } },
          routes: liveRoutes,
          checkpointGateway: null,
        }),
    ],
    [
      'a gateway factory without a checkpoint block (generated static entrypoints)',
      () =>
        startStaticVector({
          config: { ...baseConfig },
          routes: liveRoutes,
          checkpointGateway: createCheckpointGateway,
        }),
    ],
  ];

  for (const [name, start] of inertStarts) {
    it(`${name}: starts live-only without an experimental warning`, async () => {
      capture = captureExperimentalWarnings();
      const { app, error, marker } = await startWithMarker(start);
      expect(error).toBeUndefined();
      if (!app) {
        throw new Error('server did not start');
      }

      try {
        const res = await fetch(`http://127.0.0.1:${app.config.port}/api/info`, {
          headers: { 'x-vector-checkpoint-version': VERSION },
        });
        expect(await res.json()).toEqual({ source: 'live', pid: process.pid });
        expect(spawnedChildPids(marker)).toEqual([]);
        expect(capture.warnings).toEqual([]);
      } finally {
        await app.shutdown();
      }
    }, 20_000);
  }
});

describe('vector start / vector dev without experimental.checkpoints', () => {
  for (const command of [['start'], ['dev', '--no-watch']]) {
    it(`vector ${command.join(' ')} exits non-zero naming the flag and spawns no child`, async () => {
      const liveRoutesDir = join(workDir, 'live-routes');
      await mkdir(liveRoutesDir, { recursive: true });
      const cwd = await configDir(
        `server-${command[0]}`,
        JSON.stringify({ ...baseConfig, routesDir: liveRoutesDir, checkpoint: { storageDir } })
      );
      const marker = newSpawnMarker();

      const result = await runCli(command, cwd, { [SPAWN_MARKER_ENV]: marker });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(FLAG_HINT);
      expect(spawnedChildPids(marker)).toEqual([]);
    }, 30_000);
  }
});

describe('vector checkpoint requires --experimental or the config flag', () => {
  const commands = [
    ['list'],
    ['publish', '--version', '9.9.9', '--routes', './routes'],
    ['activate', VERSION],
    ['rollback', VERSION],
    ['remove', VERSION],
  ];

  it('every subcommand exits non-zero with the explanation when neither is set', async () => {
    const noConfigCwd = join(workDir, 'no-config');
    const flagFalseCwd = await configDir('flag-false', '{ experimental: { checkpoints: false } }');
    await mkdir(noConfigCwd, { recursive: true });

    for (const cwd of [noConfigCwd, flagFalseCwd]) {
      const results = await Promise.all(
        commands.map((command) => runCli(['checkpoint', ...command, '--storage', storageDir], cwd))
      );
      for (const result of results) {
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain('--experimental');
        expect(result.stderr).toContain(FLAG_HINT);
        expect(result.stdout).not.toContain(VERSION);
      }
    }

    // Nothing was published, activated, or removed.
    const list = await runCli(['checkpoint', 'list', '--experimental', '--storage', storageDir], noConfigCwd);
    expect(list.stdout).toContain(VERSION);
    expect(list.stdout).toContain('● active');
    expect(list.stdout).not.toContain('9.9.9');
  }, 30_000);

  it('list runs with --experimental in any position', async () => {
    const cwd = join(workDir, 'no-config-flag');
    await mkdir(cwd, { recursive: true });

    for (const args of [
      ['checkpoint', 'list', '--experimental', '--storage', storageDir],
      ['checkpoint', '--experimental', 'list', '--storage', storageDir],
    ]) {
      const result = await runCli(args, cwd);
      expect(result.stderr).toBe('');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(VERSION);
    }
  }, 30_000);

  it('list runs when vector.config.ts sets experimental.checkpoints', async () => {
    const result = await runCli(['checkpoint', 'list', '--storage', storageDir], optedInCwd);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(VERSION);
  }, 30_000);

  it('help works without opting in and labels checkpoints experimental', async () => {
    const cwd = join(workDir, 'help');
    await mkdir(cwd, { recursive: true });

    const checkpointHelp = await runCli(['checkpoint', '--help'], cwd);
    expect(checkpointHelp.exitCode).toBe(0);
    expect(checkpointHelp.stdout).toContain('Usage: vector checkpoint <command>');
    expect(checkpointHelp.stdout).toContain('experimental');
    expect(checkpointHelp.stdout).toContain('--experimental');

    const mainHelp = await runCli(['--help'], cwd);
    expect(mainHelp.exitCode).toBe(0);
    expect(mainHelp.stdout).toMatch(/^\s*checkpoint\s.*experimental/im);
  }, 30_000);
});
