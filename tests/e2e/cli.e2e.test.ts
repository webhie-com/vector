import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '..', '..');
// VEC-41: exercises the BUILT CLI (`bun run build` produces `dist/cli.js`),
// unlike tests/cli-args.e2e.test.ts which runs `src/cli/index.ts` directly.
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.js');

// Shared CI runners can starve a cold `bun dist/cli.js` boot; match the
// other CLI e2e suites' generous startup budget.
const STARTUP_DEADLINE_MS = 45000;

interface SpawnHandle {
  proc: ReturnType<typeof Bun.spawn>;
  stdout: Promise<string>;
  stderr: Promise<string>;
}

function spawnCli(args: string[], cwd?: string): SpawnHandle {
  const proc = Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env },
  });

  return {
    proc,
    stdout: new Response(proc.stdout).text(),
    stderr: new Response(proc.stderr).text(),
  };
}

/** Pick a free port by binding `:0` and closing (the CLI cannot report one). */
async function getFreePort(): Promise<number> {
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data: () => {}, open: () => {}, close: () => {}, error: () => {} },
  });
  const port = server.port;
  server.stop();
  return port;
}

async function pollUntil(condition: () => Promise<boolean>, deadlineMs: number, message: string): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await condition()) {
      return;
    }
    if (Date.now() - start > deadlineMs) {
      throw new Error(`pollUntil: deadline (${deadlineMs}ms) exceeded: ${message}`);
    }
    await Bun.sleep(50);
  }
}

describe('vector CLI (built dist/cli.js, e2e)', () => {
  let handle: SpawnHandle | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (handle) {
      const target = handle;
      handle = null;
      try {
        target.proc.kill('SIGKILL');
        await target.proc.exited;
      } catch {
        // Already exited.
      }
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('start --port <free>: serves /health, SIGTERM exits 143 and the shutdown hook ran', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vector-cli-e2e-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'routes'), { recursive: true });

    const markerPath = join(dir, 'shutdown.log');
    writeFileSync(
      join(dir, 'vector.config.ts'),
      `import { writeFileSync } from 'node:fs';
export default {
  shutdown: () => {
    writeFileSync(${JSON.stringify(markerPath)}, 'shutdown-hook-ran');
  },
};\n`
    );
    writeFileSync(join(dir, 'routes', 'health.ts'), `export default async () => Response.json({ status: 'ok' });\n`);

    const port = await getFreePort();
    handle = spawnCli([
      'start',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--routes',
      join(dir, 'routes'),
      '--config',
      join(dir, 'vector.config.ts'),
    ]);

    await pollUntil(
      async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/health`);
          return res.status === 200;
        } catch {
          return false;
        }
      },
      STARTUP_DEADLINE_MS,
      `GET /health on port ${port}`
    );

    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });

    // VEC-32 convention: a signal-driven graceful shutdown exits 128 + 15.
    handle.proc.kill('SIGTERM');
    const exitCode = await handle.proc.exited;
    handle = null;

    expect(exitCode).toBe(143);
    expect(readFileSync(markerPath, 'utf8')).toBe('shutdown-hook-ran');
  });

  it('--version from the built bundle prints the package version and exits 0', async () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
    handle = spawnCli(['--version']);

    const [stdout, stderr, exitCode] = await Promise.all([handle.stdout, handle.stderr, handle.proc.exited]);
    handle = null;

    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe(pkg.version);
    expect(stderr).toBe('');
  });
});
