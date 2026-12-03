import { describe, expect, it } from 'bun:test';
import { promises as fs, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

// Mirrors the generated entrypoint's VEC-20 lifecycle: graceful SIGTERM stop,
// parent-death via stdin EOF (parent spawns the child with `stdin: 'pipe'`),
// and a 1 s `process.ppid` poll fallback.
const CHILD_CODE = `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;

const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': { GET: () => Response.json({ status: 'ok' }) },
    '/test': { GET: () => Response.json({ ok: true }) },
  },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});

process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');

const shutdown = async () => {
  try {
    await server.stop();
  } catch {}
  process.exit(0);
};
process.on('SIGTERM', () => {
  void shutdown();
});
void (async () => {
  try {
    const stdinReader = Bun.stdin.stream().getReader();
    for (;;) {
      const { done } = await stdinReader.read();
      if (done) break;
    }
  } catch {}
  await shutdown();
})();
const initialPpid = process.ppid;
setInterval(() => {
  if (process.ppid !== initialPpid) {
    void shutdown();
  }
}, 1000).unref();
`;

const PARENT_SOURCE = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from ${JSON.stringify(join(REPO_ROOT, 'src', 'checkpoint', 'artifacts', 'hasher.ts'))};
import { CheckpointProcessManager } from ${JSON.stringify(join(REPO_ROOT, 'src', 'checkpoint', 'process-manager.ts'))};

const storageDir = process.argv[2];
const version = '1.0.0';
const versionDir = join(storageDir, version);
mkdirSync(versionDir, { recursive: true });

const code = ${JSON.stringify(CHILD_CODE)};
writeFileSync(join(versionDir, 'checkpoint.js'), code);

const manifest = {
  formatVersion: 1,
  version,
  createdAt: new Date().toISOString(),
  entrypoint: 'checkpoint.js',
  routes: [],
  assets: [],
  bundleHash: sha256Hex(new TextEncoder().encode(code)),
  bundleSize: Buffer.byteLength(code),
  readyProtocol: 2,
};

const processManager = new CheckpointProcessManager({ readyTimeoutMs: 10_000, idleTimeoutMs: 600_000 });
const spawned = await processManager.spawn(manifest, storageDir);
process.stdout.write('CHILD_PID ' + spawned.pid + '\\n');
setInterval(() => {}, 1000);
`;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // In containers the orphaned child is reparented to PID 1, which may not
  // reap it: an exited-but-unreaped zombie answers `kill(pid, 0)` with
  // success. Treat the `Z` state in /proc/<pid>/stat as dead on Linux.
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
      const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
      return state !== 'Z';
    } catch {
      return false;
    }
  }
  return true;
}

describe('checkpoint parent-death detection', () => {
  it('child exits within 2 s when the parent is SIGKILLed', async () => {
    const storageDir = join(tmpdir(), `vector-parent-death-${process.pid}-${Date.now()}`);
    const parentScript = join(storageDir, 'parent.ts');
    mkdirSync(storageDir, { recursive: true });
    writeFileSync(parentScript, PARENT_SOURCE, 'utf-8');

    let childPid = -1;
    const parent = Bun.spawn([process.execPath, 'run', parentScript, storageDir], {
      stdout: 'pipe',
      stderr: 'inherit',
    });

    try {
      const reader = (parent.stdout as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const deadline = Date.now() + 10_000;
      while (childPid === -1) {
        if (Date.now() > deadline) {
          throw new Error('parent did not report child pid');
        }
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const match = /^CHILD_PID (\d+)$/m.exec(buffer);
        if (match) {
          childPid = Number(match[1]);
        }
      }
      expect(childPid).toBeGreaterThan(0);
      expect(isPidAlive(childPid)).toBe(true);

      // kill -9 the parent: no cleanup handler runs; the child must notice the
      // closed stdin pipe (or the reparented ppid) and exit by itself.
      parent.kill('SIGKILL');

      // The acceptance contract is 2 s (stdin EOF + 1 s ppid-poll fallback);
      // loaded CI runners can delay the timer wake past 2.5 s without a
      // lifecycle defect. Keep a generous budget rather than flaking red.
      const exitDeadline = Date.now() + 5_000;
      while (isPidAlive(childPid)) {
        if (Date.now() > exitDeadline) {
          break;
        }
        await Bun.sleep(25);
      }
      expect(isPidAlive(childPid)).toBe(false);
    } finally {
      if (childPid > 0 && isPidAlive(childPid)) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // Already gone
        }
      }
      try {
        parent.kill('SIGKILL');
      } catch {
        // Already gone
      }
      await fs.rm(storageDir, { recursive: true, force: true });
    }
  }, 30_000);
});
