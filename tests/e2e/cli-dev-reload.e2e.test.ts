import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const REPO_ROOT = join(import.meta.dir, '../..');
const RELOAD_DEADLINE_MS = 5000;
// Shared CI runners (and busy dev boxes) can starve the supervisor's first
// boot past 15 s; the 120 s test-level budget already bounds the suite.
const STARTUP_DEADLINE_MS = 45000;
const RELOADS = 20;
const RSS_GROWTH_BUDGET_KB = 30 * 1024;

const sleep = promisify(setTimeout);

interface Handles {
  dir: string;
  countersFile: string;
  evalsFile: string;
  depFile: string;
}

function countLines(file: string): number {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0).length;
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

async function pollUntil(
  condition: () => Promise<boolean> | boolean,
  deadlineMs: number,
  message: string
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await condition()) {
      return;
    }
    if (Date.now() - start > deadlineMs) {
      throw new Error(`pollUntil: deadline (${deadlineMs}ms) exceeded: ${message}`);
    }
    await sleep(50);
  }
}

function readRssKb(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
  if (!match?.[1]) {
    throw new Error(`VmRSS not found for pid ${pid}`);
  }
  return Number.parseInt(match[1], 10);
}

function createProject(): Handles {
  const dir = mkdtempSync(join(tmpdir(), 'vector-dev-reload-'));
  const countersFile = join(dir, 'counters.txt');
  const evalsFile = join(dir, 'evals.txt');
  const depFile = join(dir, 'lib', 'dep.ts');

  writeFileSync(countersFile, '');
  writeFileSync(evalsFile, '');
  mkdirSync(join(dir, 'lib'), { recursive: true });
  mkdirSync(join(dir, 'routes'), { recursive: true });

  writeFileSync(
    join(dir, 'vector.config.ts'),
    `
    import { appendFileSync } from 'node:fs';
    const counters = ${JSON.stringify(countersFile)};
    export default {
      startup: () => {
        appendFileSync(counters, 'startup\\n');
      },
      shutdown: () => {
        appendFileSync(counters, 'shutdown\\n');
      },
    };
    `
  );

  writeFileSync(depFile, `export const VERSION = 'v1';\n`);

  writeFileSync(
    join(dir, 'routes', 'index.ts'),
    `
    import { appendFileSync } from 'node:fs';
    import { VERSION } from '../lib/dep.ts';
    appendFileSync(${JSON.stringify(evalsFile)}, 'eval\\n');
    export default async () => Response.json({ version: VERSION });
    `
  );

  return { dir, countersFile, evalsFile, depFile };
}

describe('vector dev reloads (supervisor + child)', () => {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  const tempDirs: string[] = [];

  const stopProcess = async (target: ReturnType<typeof Bun.spawn>): Promise<number> =>
    Promise.race([
      target.exited,
      sleep(10000).then(() => {
        target.kill(9);
        return target.exited;
      }),
    ]);

  afterEach(async () => {
    if (proc) {
      const target = proc;
      proc = null;
      try {
        target.kill('SIGTERM');
        await Promise.race([target.exited, sleep(3000)]);
      } catch {
        // Already exited.
      }
      // Belt and braces: kill the whole (detached) process group so no
      // orphaned dev child keeps the port bound.
      try {
        process.kill(-target.pid, 'SIGKILL');
      } catch {
        // Group already gone.
      }
    }
  });

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restarts the child on transitive edits, balances hooks, keeps RSS flat and exits on SIGINT', async () => {
    expect.hasAssertions();
    const handles = createProject();
    tempDirs.push(handles.dir);

    const port = await getFreePort();
    proc = Bun.spawn(
      [
        process.execPath,
        join(REPO_ROOT, 'src', 'cli', 'index.ts'),
        'dev',
        '-p',
        String(port),
        '--config',
        join(handles.dir, 'vector.config.ts'),
      ],
      {
        cwd: handles.dir,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        detached: true,
        env: { ...process.env, VECTOR_LOG_LEVEL: 'info', VECTOR_DEV_CHILD: '' },
      }
    );

    const baseUrl = `http://localhost:${port}/index`;
    const supervisorOutput: string[] = [];
    const drain = (stream: ReadableStream<Uint8Array> | null) => {
      // `detached` spawns can occasionally hand back a null handle under load;
      // startup is asserted via HTTP, so output draining stays best-effort.
      if (!stream) {
        return;
      }
      const reader = stream.getReader();
      void (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          supervisorOutput.push(new TextDecoder().decode(value));
        }
      })();
    };
    drain(proc.stdout as ReadableStream<Uint8Array>);
    drain(proc.stderr as ReadableStream<Uint8Array>);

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
      `child server did not become ready (supervisor output: ${supervisorOutput.join('')})`
    );

    // First start: exactly one module evaluation, one startup, no shutdown.
    expect(countLines(handles.evalsFile)).toBe(1);
    expect(countLines(handles.countersFile)).toBe(1); // startup

    const rssBefore = process.platform === 'linux' ? readRssKb(proc.pid) : 0;

    // Transitive edit (lib/dep.ts, NOT the route file) is reflected < 5 s.
    writeFileSync(handles.depFile, `export const VERSION = 'v2';\n`);
    await pollUntil(
      async () => {
        try {
          const body = (await (await fetch(baseUrl)).json()) as { version?: string };
          return body.version === 'v2';
        } catch {
          return false;
        }
      },
      RELOAD_DEADLINE_MS,
      'transitive edit not reflected within 5s'
    );

    // One extra startup + one extra shutdown for the replaced child,
    // and one extra route-module evaluation (one per child process).
    expect(
      readFileSync(handles.countersFile, 'utf8')
        .split('\n')
        .filter((l) => l === 'startup').length
    ).toBe(2);
    expect(
      readFileSync(handles.countersFile, 'utf8')
        .split('\n')
        .filter((l) => l === 'shutdown').length
    ).toBe(1);
    expect(countLines(handles.evalsFile)).toBe(2);

    // 20 total reloads: startup == shutdown + 1 while running.
    for (let version = 3; version <= RELOADS + 1; version++) {
      writeFileSync(handles.depFile, `export const VERSION = 'v${version}';\n`);
      await pollUntil(
        async () => {
          try {
            const body = (await (await fetch(baseUrl)).json()) as { version?: string };
            return body.version === `v${version}`;
          } catch {
            return false;
          }
        },
        RELOAD_DEADLINE_MS,
        `edit to v${version} not reflected within 5s`
      );
    }

    const startupCount = readFileSync(handles.countersFile, 'utf8')
      .split('\n')
      .filter((line) => line === 'startup').length;
    const shutdownCount = readFileSync(handles.countersFile, 'utf8')
      .split('\n')
      .filter((line) => line === 'shutdown').length;

    expect(startupCount).toBe(RELOADS + 1);
    expect(shutdownCount).toBe(RELOADS);
    expect(startupCount).toBe(shutdownCount + 1);
    expect(countLines(handles.evalsFile)).toBe(RELOADS + 1);

    // Supervisor RSS stays flat across reloads (fresh children).
    if (process.platform === 'linux') {
      const rssAfter = readRssKb(proc.pid);
      expect(rssAfter - rssBefore).toBeLessThan(RSS_GROWTH_BUDGET_KB);
    }

    // SIGINT: supervisor forwards, child runs shutdown hooks, both exit
    // with the conventional signal code 128 + N (130).
    proc.kill('SIGINT');
    const code = await stopProcess(proc);
    expect(code).toBe(130);
    proc = null;

    const finalStartup = readFileSync(handles.countersFile, 'utf8')
      .split('\n')
      .filter((line) => line === 'startup').length;
    const finalShutdown = readFileSync(handles.countersFile, 'utf8')
      .split('\n')
      .filter((line) => line === 'shutdown').length;

    expect(finalStartup).toBe(finalShutdown);
  }, 120000);
});
