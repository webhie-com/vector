import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { main } from '../../../src/cli/main';
import { makeTempDir } from '../../helpers/tmp';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const SRC_STATIC_ENTRY = join(REPO_ROOT, 'src', 'static.ts');
const BUN_HAS_BYTECODE_ORDER = Bun.spawnSync([process.execPath, 'build', '--help'])
  .stdout.toString()
  .includes('--bytecode-order');

function reserveFreePort(): number {
  const probe = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('ok'),
  });
  const port = probe.port;
  void probe.stop(true);
  if (!port) {
    throw new Error('Could not allocate an ephemeral port');
  }
  return port;
}

async function waitForServerReady(proc: ReturnType<typeof Bun.spawn>, url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Compiled binary exited prematurely with code ${proc.exitCode}`);
    }
    try {
      const response = await fetch(url);
      if (response.status === 200) {
        return;
      }
    } catch {
      // Server not bound yet
    }
    await Bun.sleep(50);
  }
  throw new Error(`Compiled binary did not become ready at ${url} within ${timeoutMs}ms`);
}

describe('vector compile integration', () => {
  it('compiles a fixture Vector app to a standalone binary and serves HTTP routes from an isolated directory', async () => {
    const projectDir = await makeTempDir('vec-int-compile-src-');
    let isolatedDir: string | undefined;

    try {
      const routesDir = join(projectDir, 'routes');
      await mkdir(routesDir, { recursive: true });

      const port = reserveFreePort();
      await writeFile(
        join(projectDir, 'vector.config.ts'),
        `
        export default {
          port: process.env.PORT ? Number(process.env.PORT) : ${port},
          hostname: '127.0.0.1',
          routesDir: './routes',
          auth: async (ctx: any) => {
            if (ctx.request.headers.get('authorization') !== 'Bearer compile-token') {
              throw new Error('Unauthorized');
            }
            return { id: 'user-compile', role: 'ops' };
          },
        };
        `,
        'utf-8'
      );

      await writeFile(
        join(routesDir, 'health.ts'),
        `
        import { route } from ${JSON.stringify(SRC_STATIC_ENTRY)};
        export const health = route({ method: 'GET', path: '/health' }, () => ({ ok: true, mode: 'compiled' }));
        `,
        'utf-8'
      );

      await writeFile(
        join(routesDir, 'items.ts'),
        `
        import { route } from ${JSON.stringify(SRC_STATIC_ENTRY)};
        export const getItem = route({ method: 'GET', path: '/items/:id', auth: true }, (ctx) => ({
          id: ctx.params.id,
          user: ctx.authUser?.id,
        }));
        export const echo = route({ method: 'POST', path: '/echo' }, (ctx) => ({
          received: ctx.content,
        }));
        `,
        'utf-8'
      );

      const binaryName = process.platform === 'win32' ? 'app.exe' : 'app';
      const binaryOut = join(projectDir, 'dist', binaryName);

      const exitCode = await main(
        [
          'compile',
          '--config',
          'vector.config.ts',
          '--out',
          '.vector/routes.generated.ts',
          '--entry-out',
          '.vector/entry.generated.ts',
          '--outfile',
          binaryOut,
          '--vector-import',
          SRC_STATIC_ENTRY,
        ],
        {
          cwd: projectDir,
          log: () => {},
        }
      );

      expect(exitCode).toBe(0);
      expect(existsSync(binaryOut)).toBe(true);

      // Move the compiled executable into an isolated empty temp directory and delete
      // the source project so we prove zero runtime dependency on source or config files.
      isolatedDir = await makeTempDir('vec-int-compile-run-');
      const isolatedBinary = join(isolatedDir, binaryName);
      await rename(binaryOut, isolatedBinary);
      await rm(projectDir, { recursive: true, force: true });

      const proc = Bun.spawn([isolatedBinary], {
        cwd: isolatedDir,
        env: { ...process.env, PORT: String(port) },
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        await waitForServerReady(proc, `${baseUrl}/health`);

        const healthRes = await fetch(`${baseUrl}/health`);
        expect(healthRes.status).toBe(200);
        expect(await healthRes.json()).toEqual({ ok: true, mode: 'compiled' });

        const unauthRes = await fetch(`${baseUrl}/items/42`);
        expect(unauthRes.status).toBe(401);

        const authRes = await fetch(`${baseUrl}/items/42`, {
          headers: { authorization: 'Bearer compile-token' },
        });
        expect(authRes.status).toBe(200);
        expect(await authRes.json()).toEqual({ id: '42', user: 'user-compile' });

        const postRes = await fetch(`${baseUrl}/echo`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hello: 'world' }),
        });
        expect(postRes.status).toBe(200);
        expect(await postRes.json()).toEqual({ received: { hello: 'world' } });

        const missingRes = await fetch(`${baseUrl}/not-found`);
        expect(missingRes.status).toBe(404);
      } finally {
        proc.kill('SIGTERM');
        await proc.exited;
      }
    } finally {
      await rm(projectDir, { recursive: true, force: true }).catch(() => {});
      if (isolatedDir) {
        await rm(isolatedDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }, 60_000);

  // `--order` needs `bun build --bytecode-order`, which Bun 1.4.0 (the engines floor) lacks; there
  // `vector compile --order` exits with an error naming the missing support (unit-tested).
  it.skipIf(!BUN_HAS_BYTECODE_ORDER)(
    'compiles with --order <file> using --bytecode --format esm --bytecode-order on stable Bun',
    async () => {
      const projectDir = await makeTempDir('vec-int-compile-order-src-');
      let isolatedDir: string | undefined;

      try {
        const routesDir = join(projectDir, 'routes');
        await mkdir(routesDir, { recursive: true });

        const port = reserveFreePort();
        await writeFile(
          join(projectDir, 'vector.config.ts'),
          `export default { port: process.env.PORT ? Number(process.env.PORT) : ${port}, hostname: '127.0.0.1', routesDir: './routes' };\n`,
          'utf-8'
        );
        await writeFile(
          join(routesDir, 'ping.ts'),
          `
        import { route } from ${JSON.stringify(SRC_STATIC_ENTRY)};
        export const ping = route({ method: 'GET', path: '/ping' }, () => ({ ok: true, bytecodeOrder: true }));
        `,
          'utf-8'
        );

        // An order file exercises the `--bytecode --format esm --bytecode-order <file>` path
        // against the generated static entrypoint (which uses top-level `await`).
        const orderFile = join(projectDir, 'startup.order');
        await writeFile(orderFile, '', 'utf-8');

        const binaryName = process.platform === 'win32' ? 'ordered.exe' : 'ordered';
        const binaryOut = join(projectDir, 'dist', binaryName);

        const exitCode = await main(
          ['compile', '-o', binaryOut, '--order', orderFile, '--vector-import', SRC_STATIC_ENTRY],
          {
            cwd: projectDir,
            log: () => {},
          }
        );

        expect(exitCode).toBe(0);
        expect(existsSync(binaryOut)).toBe(true);

        isolatedDir = await makeTempDir('vec-int-compile-order-run-');
        const isolatedBinary = join(isolatedDir, binaryName);
        await rename(binaryOut, isolatedBinary);
        await rm(projectDir, { recursive: true, force: true });

        const proc = Bun.spawn([isolatedBinary], {
          cwd: isolatedDir,
          env: { ...process.env, PORT: String(port) },
          stdout: 'pipe',
          stderr: 'pipe',
        });

        const baseUrl = `http://127.0.0.1:${port}`;
        try {
          await waitForServerReady(proc, `${baseUrl}/ping`);
          const res = await fetch(`${baseUrl}/ping`);
          expect(res.status).toBe(200);
          expect(await res.json()).toEqual({ ok: true, bytecodeOrder: true });
        } finally {
          proc.kill('SIGTERM');
          await proc.exited;
        }
      } finally {
        await rm(projectDir, { recursive: true, force: true }).catch(() => {});
        if (isolatedDir) {
          await rm(isolatedDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
    60_000
  );
});
