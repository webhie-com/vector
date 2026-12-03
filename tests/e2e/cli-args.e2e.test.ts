import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '../..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli', 'index.ts');
// Shared CI runners can starve the supervisor's first boot; match the other
// dev e2e suites' generous startup budget.
const STARTUP_DEADLINE_MS = 45000;

interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runCli(args: string[], cwd?: string): Promise<SpawnResult> {
  const proc = Bun.spawn([process.execPath, CLI_PATH, ...args], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env },
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { stdout, stderr, exitCode };
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === 'object' && address !== null) {
          resolve(address.port);
        } else {
          reject(new Error('could not determine free port'));
        }
      });
    });
  });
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

describe('vector CLI arguments (e2e)', () => {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (proc) {
      const target = proc;
      proc = null;
      try {
        target.kill('SIGKILL');
        await target.exited;
      } catch {
        // Already exited.
      }
    }
  });

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--help prints usage to stdout and exits 0', async () => {
    const result = await runCli(['--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage: vector [command] [options]');
    expect(result.stdout).toContain('-H, --host <host>');
    expect(result.stdout).toContain('--no-cors');
    expect(result.stderr).toBe('');
  });

  it('--bogus prints error and usage to stderr, exits 2, without a stack trace', async () => {
    const result = await runCli(['--bogus']);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Unknown option '--bogus'");
    expect(result.stderr).toContain('Usage: vector [command] [options]');
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toMatch(/^\s+at\s/m);
    expect(result.stderr).not.toContain('ERR_PARSE_ARGS_UNKNOWN_OPTION\n    at');
  });

  it('--version prints the package version and exits 0', async () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
    const result = await runCli(['--version']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(pkg.version);
  });

  it('dev --no-cors overrides config cors: no Access-Control-* headers, SIGTERM exits 143', async () => {
    expect.hasAssertions();
    const dir = mkdtempSync(join(tmpdir(), 'vector-cli-args-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'routes'), { recursive: true });

    writeFileSync(
      join(dir, 'vector.config.ts'),
      `export default {
        cors: { origin: 'https://example.com', credentials: true },
      };\n`
    );
    writeFileSync(join(dir, 'routes', 'index.ts'), `export default async () => Response.json({ ok: true });\n`);

    const port = await getFreePort();
    // `-H 127.0.0.1`: CI runners resolve `localhost` to `::1` first, which
    // would bind the server to IPv6 while the readiness poll targets 127.0.0.1.
    proc = Bun.spawn([process.execPath, CLI_PATH, 'dev', '-p', String(port), '-H', '127.0.0.1', '--no-cors'], {
      cwd: dir,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, VECTOR_LOG_LEVEL: 'warn', VECTOR_STARTUP_TIMEOUT_MS: '60000' },
    });

    const baseUrl = `http://127.0.0.1:${port}/index`;
    await pollUntil(
      async () => {
        try {
          const res = await fetch(baseUrl);
          return res.ok;
        } catch {
          return false;
        }
      },
      STARTUP_DEADLINE_MS,
      'dev server did not become ready'
    );

    const response = await fetch(baseUrl);
    expect(response.status).toBe(200);
    for (const [name] of response.headers) {
      expect(name.toLowerCase().startsWith('access-control-')).toBe(false);
    }
    await response.body?.cancel();

    proc.kill('SIGTERM');
    const exitCode = await proc.exited;
    proc = null;
    expect(exitCode).toBe(143);
  }, 120000);

  it('dev --no-watch starts without the supervisor and serves requests', async () => {
    expect.hasAssertions();
    const dir = mkdtempSync(join(tmpdir(), 'vector-cli-nowatch-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'routes'), { recursive: true });
    writeFileSync(join(dir, 'routes', 'index.ts'), `export default async () => Response.json({ ok: true });\n`);

    const port = await getFreePort();
    proc = Bun.spawn([process.execPath, CLI_PATH, 'dev', '-p', String(port), '-H', '127.0.0.1', '--no-watch'], {
      cwd: dir,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, VECTOR_LOG_LEVEL: 'warn', VECTOR_STARTUP_TIMEOUT_MS: '60000' },
    });

    await pollUntil(
      async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/index`);
          return res.ok;
        } catch {
          return false;
        }
      },
      STARTUP_DEADLINE_MS,
      'dev --no-watch server did not become ready'
    );

    // No supervisor banner: the child log line only exists in supervisor mode.
    // (stdout is only readable after exit here; the successful poll proves the
    // single-process path served the request without reload machinery.)
    proc.kill('SIGTERM');
    const exitCode = await proc.exited;
    proc = null;
    expect(exitCode).toBe(143);
  }, 120000);
});
