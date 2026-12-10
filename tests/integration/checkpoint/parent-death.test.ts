// Parent-death cleanup with real published js and aot checkpoints started through the public API.
import { beforeAll, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CHECKPOINT_MODES,
  type CheckpointMode,
  isPidAlive,
  publishModePair,
  VECTOR_IMPORT,
} from '../../helpers/checkpoint-integration';
import { withTempDir } from '../../helpers/tmp';
import { waitFor } from '../../helpers/wait';

const workDir = await withTempDir('vec-ckpt-parent-death-');
const storageDir = join(workDir, 'storage');
const parentScript = join(workDir, 'parent.ts');
let versions: Record<CheckpointMode, string>;

beforeAll(async () => {
  const routesDir = join(workDir, 'routes');
  await mkdir(routesDir, { recursive: true });
  await writeFile(
    join(routesDir, 'pid.ts'),
    `import { route } from ${VECTOR_IMPORT};
export const pidRoute = route({ method: 'GET', path: '/pid' }, () => ({ pid: process.pid }));
`
  );
  versions = await publishModePair({ routesDir, storageDir, baseVersion: '1.0.0', cwd: workDir });

  // Public-API parent process: starts Vector, triggers a checkpoint spawn, prints CHILD_PID, and idles.
  await writeFile(
    parentScript,
    `import { route, startVector } from ${VECTOR_IMPORT};

const storageDir = process.argv[2]!;
const version = process.argv[3]!;
const app = await startVector({
  config: {
    port: 0,
    hostname: '127.0.0.1',
    openapi: false,
    experimental: { checkpoints: true },
    checkpoint: { storageDir },
  },
  routes: [route({ method: 'GET', path: '/pid' }, () => ({ pid: process.pid }))],
});
const res = await fetch(\`http://127.0.0.1:\${app.config.port}/pid\`, {
  headers: { 'x-vector-checkpoint-version': version },
});
const data = (await res.json()) as { pid: number };
process.stdout.write('CHILD_PID ' + data.pid + '\\n');
setInterval(() => {}, 1000);
`,
    'utf8'
  );
}, 120_000);

describe.each(CHECKPOINT_MODES)('checkpoint parent-death detection (%s)', (mode) => {
  it('child exits cleanly when the parent is SIGKILLed', async () => {
    const version = versions[mode];
    let childPid = -1;
    const parent = Bun.spawn([process.execPath, 'run', parentScript, storageDir, version], {
      stdout: 'pipe',
      stderr: 'pipe',
    });

    try {
      const reader = (parent.stdout as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const deadline = Date.now() + 15_000;
      while (childPid === -1) {
        if (Date.now() > deadline) {
          throw new Error(`parent did not report child pid (stdout=${buffer})`);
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
      expect(childPid).not.toBe(parent.pid);
      expect(isPidAlive(childPid)).toBe(true);

      // SIGKILL parent: child must detect stdin EOF (or ppid change) and exit by itself.
      parent.kill('SIGKILL');
      await parent.exited;

      await waitFor(() => !isPidAlive(childPid), { timeoutMs: 5_000, intervalMs: 25 });
      expect(isPidAlive(childPid)).toBe(false);
    } finally {
      if (childPid > 0 && isPidAlive(childPid)) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // Already exited
        }
      }
      try {
        parent.kill('SIGKILL');
      } catch {
        // Already exited
      }
    }
  }, 30_000);
});
