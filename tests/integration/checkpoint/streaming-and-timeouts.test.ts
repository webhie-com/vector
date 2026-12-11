// Checkpoint streaming, SSE, redirects, compression passthrough, forwardTimeoutMs,
// idle-timeout protection during streaming, and client disconnect abort propagation
// — in both js and aot modes through the public API.
import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createCheckpointGateway } from '../../../src/checkpoint/index';
import { route } from '../../../src/index';
import { startApp } from '../../harness';
import {
  CHECKPOINT_MODES,
  type CheckpointMode,
  isPidAlive,
  publishModePair,
  VECTOR_IMPORT,
} from '../../helpers/checkpoint-integration';
import { withTempDir } from '../../helpers/tmp';
import { waitFor } from '../../helpers/wait';
import { wireHeader, wireRequest } from '../../helpers/wire';

const GZIP_PAYLOAD = 'compressed checkpoint body ✓ '.repeat(30);
const workDir = await withTempDir('vec-ckpt-stream-');
const storageDir = join(workDir, 'storage');
let versions: Record<CheckpointMode, string>;

beforeAll(async () => {
  const routesDir = join(workDir, 'routes');
  await mkdir(routesDir, { recursive: true });

  await writeFile(
    join(routesDir, 'stream.ts'),
    `import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { route } from ${VECTOR_IMPORT};

export const pidRoute = route({ method: 'GET', path: '/pid' }, () => ({ pid: process.pid }));

export const redirect302 = route({ method: 'GET', path: '/redirect', rawResponse: true }, () =>
  new Response(null, { status: 302, headers: { location: '/destination?from=ckpt' } })
);

export const gzipRoute = route({ method: 'GET', path: '/gzip', rawResponse: true }, () => {
  const bytes = gzipSync(${JSON.stringify(GZIP_PAYLOAD)});
  return new Response(bytes, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-encoding': 'gzip',
      'content-length': String(bytes.byteLength),
    },
  });
});

export const slowHeaders = route({ method: 'GET', path: '/slow-headers' }, async (ctx) => {
  const delay = Number(ctx.query.ms ?? '300');
  await Bun.sleep(delay);
  return { slow: true, delay };
});

export const slowUpload = route({ method: 'POST', path: '/slow-upload', rawRequest: true }, async (ctx) => {
  const text = await ctx.request.text();
  return { received: text.length };
});

export const bigUpload = route({ method: 'POST', path: '/big-upload', rawRequest: true }, async (ctx) => {
  let received = 0;
  if (ctx.request.body) {
    for await (const chunk of ctx.request.body as AsyncIterable<Uint8Array>) {
      received += chunk.byteLength;
    }
  }
  return { received };
});

export const sseRoute = route({ method: 'GET', path: '/sse', rawResponse: true }, (ctx) => {
  const delay = Number(ctx.query.delay ?? '120');
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode('data: chunk-1\\n\\n'));
      await Bun.sleep(delay);
      controller.enqueue(encoder.encode('data: chunk-2\\n\\n'));
      await Bun.sleep(delay);
      controller.enqueue(encoder.encode('data: chunk-3\\n\\n'));
      controller.close();
    },
  });
  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'x-child-pid': String(process.pid),
    },
  });
});

export const abortWatch = route({ method: 'GET', path: '/abort-watch', rawResponse: true }, (ctx) => {
  const marker = ctx.query.marker;
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      ctx.request.signal.addEventListener('abort', () => {
        if (timer !== undefined) clearInterval(timer);
        if (typeof marker === 'string' && marker) writeFileSync(marker, 'aborted');
        try {
          controller.close();
        } catch {}
      });
      controller.enqueue(encoder.encode('ready\\n'));
      timer = setInterval(() => {
        try {
          controller.enqueue(encoder.encode('tick\\n'));
        } catch {
          if (timer !== undefined) clearInterval(timer);
        }
      }, 50);
    },
    cancel() {
      if (timer !== undefined) clearInterval(timer);
      if (typeof marker === 'string' && marker) writeFileSync(marker, 'aborted');
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
});
`
  );

  versions = await publishModePair({ routesDir, storageDir, baseVersion: '1.0.0', cwd: workDir });
}, 120_000);

describe.each(CHECKPOINT_MODES)('checkpoint streaming, redirects, compression & timeouts (%s)', (mode) => {
  // @behaviour CKPT-STREAM-001 CKPT-STREAM-002
  test('passes 3xx redirects and compressed gzip responses through untouched', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/redirect' }, () => ({ live: true })),
        route({ method: 'GET', path: '/gzip' }, () => ({ live: true })),
      ],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const verHeader = { 'x-vector-checkpoint-version': versions[mode] };

    // 3xx redirect passed through with Location intact (not followed by parent).
    const redir = await app.fetch('/redirect', { headers: verHeader, redirect: 'manual' });
    expect(redir.status).toBe(302);
    expect(redir.headers.get('location')).toBe('/destination?from=ckpt');

    // Compressed response keeps content-encoding and exact content-length on the wire.
    const wire = await wireRequest(`${app.url}/gzip`, 'GET', {
      ...verHeader,
      'accept-encoding': 'gzip',
    });
    expect(wire.status).toBe(200);
    expect(wireHeader(wire, 'content-encoding')).toBe('gzip');
    expect(wireHeader(wire, 'content-length')).toBe(String(wire.body.length));
    expect(gunzipSync(wire.body).toString('utf8')).toBe(GZIP_PAYLOAD);
  }, 30_000);

  // @behaviour CKPT-CFG-007 CKPT-STREAM-003
  test('returns 504 when headers exceed forwardTimeoutMs, disables timeout when 0, and lets streams flow past forwardTimeoutMs', async () => {
    const routes = [
      route({ method: 'GET', path: '/slow-headers' }, () => ({ live: true })),
      route({ method: 'POST', path: '/slow-upload', rawRequest: true }, () => ({ live: true })),
      route({ method: 'GET', path: '/sse' }, () => ({ live: true })),
    ];

    // 1. Short forwardTimeoutMs (150ms): slow headers -> 504; streaming body past 150ms -> succeeds!
    await using boundedApp = await startApp({
      routes,
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir, forwardTimeoutMs: 150 }),
    });

    const verHeader = { 'x-vector-checkpoint-version': versions[mode] };
    // Warm up the child first so cold-start time does not eat into forwardTimeoutMs.
    const warm = await boundedApp.fetch('/slow-headers?ms=1', { headers: verHeader });
    expect(warm.status).toBe(200);

    const timedOut = await boundedApp.fetch('/slow-headers?ms=450', { headers: verHeader });
    expect(timedOut.status).toBe(504);
    expect(await timedOut.json()).toMatchObject({
      error: true,
      message: 'Checkpoint timed out',
      statusCode: 504,
    });

    // Streaming SSE response returns headers immediately and emits chunks over 240ms (> 150ms forwardTimeoutMs).
    const sseRes = await boundedApp.fetch('/sse?delay=120', { headers: verHeader });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toBe('text/event-stream');
    expect(await sseRes.text()).toBe('data: chunk-1\n\ndata: chunk-2\n\ndata: chunk-3\n\n');

    // Streaming POST body whose upload exceeds forwardTimeoutMs cancels the forwarded body stream cleanly.
    let uploadCancelled = false;
    const stalledUpload = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('part-1'));
      },
      cancel() {
        uploadCancelled = true;
      },
    });
    const uploadTimeout = await boundedApp.fetch('/slow-upload', {
      method: 'POST',
      headers: { ...verHeader, 'content-type': 'text/plain' },
      body: stalledUpload,
    });
    expect(uploadTimeout.status).toBe(504);
    await waitFor(() => uploadCancelled, { timeoutMs: 2_000, intervalMs: 10 });

    // 2. forwardTimeoutMs: 0 disables the header timeout.
    await using unlimitedApp = await startApp({
      routes,
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir, forwardTimeoutMs: 0 }),
    });
    const slowOk = await unlimitedApp.fetch('/slow-headers?ms=220', { headers: verHeader });
    expect(slowOk.status).toBe(200);
    expect(await slowOk.json()).toEqual({ slow: true, delay: 220 });
  }, 30_000);

  // @behaviour CKPT-STREAM-004
  test('does not idle-stop a child while its response body is streaming, then stops it once the stream finishes', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/sse' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir, idleTimeoutMs: 180 }),
    });

    const verHeader = { 'x-vector-checkpoint-version': versions[mode] };
    // Stream spans 2 * 180ms = 360ms, well past idleTimeoutMs (180ms).
    const res = await app.fetch('/sse?delay=180', { headers: verHeader });
    expect(res.status).toBe(200);
    const childPid = Number(res.headers.get('x-child-pid'));
    expect(childPid).toBeGreaterThan(0);

    const text = await res.text();
    expect(text).toBe('data: chunk-1\n\ndata: chunk-2\n\ndata: chunk-3\n\n');
    // Child stayed alive through the stream, then stops after idleTimeoutMs elapses post-stream.
    await waitFor(() => !isPidAlive(childPid), { timeoutMs: 3_000, intervalMs: 25 });
    expect(isPidAlive(childPid)).toBe(false);
  }, 30_000);

  // @behaviour CKPT-STREAM-005
  test('client disconnect aborts ctx.request.signal inside the checkpoint child', async () => {
    const marker = join(workDir, `abort-${mode}-${Date.now()}.marker`);
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/abort-watch' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const controller = new AbortController();
    const res = await app.fetch(`/abort-watch?marker=${encodeURIComponent(marker)}`, {
      headers: { 'x-vector-checkpoint-version': versions[mode] },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    // Abort client request and cancel reader -> child must observe ctx.request.signal abort.
    controller.abort();
    await reader.cancel().catch(() => {});

    await waitFor(() => existsSync(marker), { timeoutMs: 5_000, intervalMs: 20 });
    expect(await readFile(marker, 'utf8')).toBe('aborted');
  }, 30_000);

  // @behaviour CKPT-CFG-010
  test('accepts a request body above Bun 128 MiB default when parent maxRequestBodySize allows it (CKPT-6)', async () => {
    const PAYLOAD_MIB = 129;
    const CHUNK_SIZE = 1024 * 1024;
    const TOTAL_BYTES = PAYLOAD_MIB * CHUNK_SIZE;
    const oneMiB = new Uint8Array(CHUNK_SIZE);
    oneMiB.fill(0x61);

    await using app = await startApp({
      routes: [route({ method: 'POST', path: '/big-upload', rawRequest: true }, () => ({ live: true }))],
      config: {
        experimental: { checkpoints: true },
        maxRequestBodySize: 135 * 1024 * 1024,
      },
      checkpointGateway: createCheckpointGateway({ storageDir, forwardTimeoutMs: 0 }),
    });

    let sentChunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sentChunks >= PAYLOAD_MIB) {
          controller.close();
          return;
        }
        sentChunks += 1;
        controller.enqueue(oneMiB);
      },
    });

    const res = await app.fetch('/big-upload', {
      method: 'POST',
      headers: {
        'x-vector-checkpoint-version': versions[mode],
        'content-type': 'application/octet-stream',
      },
      body: stream,
      duplex: 'half',
    } as RequestInit);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: TOTAL_BYTES });
  }, 30_000);
});
