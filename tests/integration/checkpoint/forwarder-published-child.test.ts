import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { CHECKPOINT_AUTH_HEADER, CheckpointForwarder } from '../../../src/checkpoint/forwarder';
import { CheckpointGateway } from '../../../src/checkpoint/gateway';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { CheckpointResolver } from '../../../src/checkpoint/resolver';
import { withTempDir } from '../../helpers/tmp';

const TEST_DIR = await withTempDir('vec-test-forwarder-');
const SOCKET_PATH = join(TEST_DIR, 'test.sock');

describe('CheckpointForwarder integration (published child)', async () => {
  const STORAGE_DIR = await withTempDir('vec-test-forwarder-integration-');
  const ROUTES_DIR = join(process.cwd(), 'tests/fixtures/checkpoint-forwarder');
  const VERSION = '1.0.0';

  let manager: CheckpointManager;
  let processManager: CheckpointProcessManager;
  let gateway: CheckpointGateway;
  let socketPath: string;
  let secret: string;

  beforeAll(async () => {
    await fs.rm(STORAGE_DIR, { recursive: true, force: true });
    manager = new CheckpointManager({ storageDir: STORAGE_DIR });
    const manifest = await manager.publish({ version: VERSION, routesDir: ROUTES_DIR });
    processManager = new CheckpointProcessManager({ readyTimeoutMs: 15000, idleTimeoutMs: 600_000 });
    const resolver = new CheckpointResolver(manager, processManager);
    gateway = new CheckpointGateway(resolver, new CheckpointForwarder());
    const spawned = await processManager.spawn(manifest, manager.getStorageDir());
    socketPath = spawned.socketPath;
    secret = spawned.secret;
  });

  afterAll(async () => {
    await processManager.stopAll();
    await fs.rm(STORAGE_DIR, { recursive: true, force: true });
  });

  function tagged(headers: Record<string, string> = {}): Headers {
    const merged = new Headers(headers);
    merged.set('x-vector-checkpoint-version', VERSION);
    return merged;
  }

  it('forwards a 1 MB JSON body; child ctx.content deep-equals the parsed body', async () => {
    const payload = { blob: 'x'.repeat(1024 * 1024), nested: { list: Array.from({ length: 100 }, (_, i) => i) } };

    const response = await gateway.handle(
      new Request('http://localhost/big', {
        method: 'POST',
        headers: tagged({ 'content-type': 'application/json' }),
        body: JSON.stringify(payload),
      })
    );

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    const body = (await response!.json()) as { received: unknown };
    expect(body.received).toEqual(payload);
  });

  it('passes gzip responses through: headers and bytes stay consistent (fetch + curl --compressed)', async () => {
    const response = await gateway.handle(new Request('http://localhost/gzip', { headers: tagged() }));

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(response!.headers.get('content-encoding')).toBe('gzip');
    expect(response!.headers.get('content-type')).toBe('text/plain');

    const rawBytes = new Uint8Array(await response!.arrayBuffer());
    expect(response!.headers.get('content-length')).toBe(String(rawBytes.byteLength));
    // Gzip magic bytes survive (no double-decompression with stale headers).
    expect(rawBytes[0]).toBe(0x1f);
    expect(rawBytes[1]).toBe(0x8b);
    expect(new TextDecoder().decode(Bun.gunzipSync(rawBytes))).toBe('hello gzip');

    // fetch with default (auto) decompression decodes transparently.
    const decoded = await fetch('http://localhost/gzip', {
      unix: socketPath,
      headers: tagged({ [CHECKPOINT_AUTH_HEADER]: secret }),
    } as any);
    expect(await decoded.text()).toBe('hello gzip');

    // curl --compressed negotiates and decodes the same bytes (skipped where the image
    // has no curl binary; the ubuntu CI job exercises the real assertion).
    if (Bun.which('curl')) {
      const curl = Bun.spawnSync([
        'curl',
        '--silent',
        '--compressed',
        '--unix-socket',
        socketPath,
        '--header',
        `${CHECKPOINT_AUTH_HEADER}: ${secret}`,
        'http://localhost/gzip',
      ]);
      expect(curl.exitCode).toBe(0);
      expect(curl.stdout.toString()).toBe('hello gzip');
    }
  });

  it('returns 504 JSON when the child does not send response headers within forwardTimeoutMs', async () => {
    const impatient = new CheckpointForwarder({ forwardTimeoutMs: 200 });
    const started = Date.now();

    const response = await impatient.forward(
      new Request('http://localhost/hang', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
      socketPath,
      undefined,
      { contextProtocol: 3, secret }
    );
    const elapsed = Date.now() - started;

    expect(response.status).toBe(504);
    expect(response.headers.get('content-type')).toContain('application/json');
    const body = await response.json();
    expect(body).toEqual({ error: true, message: 'Checkpoint timed out', statusCode: 504 });
    expect(elapsed).toBeLessThan(5000);
  });

  it('cancels the upstream fetch (child req.signal aborts) when the client disconnects', async () => {
    expect.hasAssertions();
    const bundlePath = join(STORAGE_DIR, VERSION, 'checkpoint.js');
    const abortSocketPath = join(STORAGE_DIR, 'abort-test.sock');
    if (existsSync(abortSocketPath)) {
      unlinkSync(abortSocketPath);
    }

    const child = Bun.spawn(['bun', 'run', bundlePath], {
      env: { ...process.env, VECTOR_CHECKPOINT_SOCKET: abortSocketPath },
      // VEC-20 children treat stdin EOF as parent death; a direct-spawn test
      // runner must hold the pipe open like CheckpointProcessManager does.
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
    });

    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let stdout = '';
    const collect = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
        if (stdout.includes('CLIENT_ABORTED')) return;
      }
    })();

    try {
      // Wait for the legacy READY line before forwarding.
      const readyDeadline = Date.now() + 15000;
      while (!stdout.includes('READY') && Date.now() < readyDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(stdout).toContain('READY');

      const controller = new AbortController();
      const forwarded = new CheckpointForwarder().forward(
        new Request('http://localhost/abort', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal: controller.signal,
        }),
        abortSocketPath,
        undefined,
        { contextProtocol: 3 }
      );

      await new Promise((resolve) => setTimeout(resolve, 150));
      controller.abort();

      await Promise.race([collect, new Promise((resolve) => setTimeout(resolve, 10000))]);
      expect(stdout).toContain('CLIENT_ABORTED');

      await forwarded.catch(() => undefined);
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      if (existsSync(abortSocketPath)) {
        unlinkSync(abortSocketPath);
      }
    }
  });

  it('returns 413 JSON (not bare 431) for legacy bundles when the encoded context header exceeds 12 KiB', async () => {
    const forwarder = new CheckpointForwarder();
    const hugePayload = { metadata: { blob: 'x'.repeat(20000) } };

    const legacyResponse = await forwarder.forward(new Request('http://localhost/test'), SOCKET_PATH, hugePayload);
    expect(legacyResponse.status).toBe(413);
    expect(legacyResponse.headers.get('content-type')).toContain('application/json');
    expect(await legacyResponse.json()).toEqual({
      error: true,
      message: 'Checkpoint context too large',
      statusCode: 413,
    });

    // New bundles keep GET/HEAD on the header transport, so the guard applies there too.
    const frameResponse = await forwarder.forward(new Request('http://localhost/test'), SOCKET_PATH, hugePayload, {
      contextProtocol: 3,
    });
    expect(frameResponse.status).toBe(413);
  });
});
