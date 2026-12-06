import { describe, expect, it, spyOn } from 'bun:test';
import { monitorCheckpointStdout, parseIpcLine, waitForReady } from '../../../src/checkpoint/ipc';

describe('parseIpcLine', () => {
  it('parses READY signal', () => {
    const msg = parseIpcLine('READY');
    expect(msg).toEqual({ type: 'ready' });
  });

  it('parses READY with whitespace', () => {
    const msg = parseIpcLine('  READY  ');
    expect(msg).toEqual({ type: 'ready' });
  });

  it('parses JSON error message', () => {
    const msg = parseIpcLine('{"type":"error","message":"something broke"}');
    expect(msg).toEqual({ type: 'error', message: 'something broke' });
  });

  it('parses JSON health message', () => {
    const msg = parseIpcLine('{"type":"health","status":"ok"}');
    expect(msg).toEqual({ type: 'health', status: 'ok' });
  });

  it('returns null for empty string', () => {
    expect(parseIpcLine('')).toBeNull();
  });

  it('returns null for whitespace-only string', () => {
    expect(parseIpcLine('   ')).toBeNull();
  });

  it('returns null for unparseable text', () => {
    expect(parseIpcLine('some random log output')).toBeNull();
  });

  it('returns null for invalid JSON', () => {
    expect(parseIpcLine('{invalid json}')).toBeNull();
  });
});

describe('waitForReady', () => {
  it('resolves when READY is received', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('READY\n'));
        controller.close();
      },
    });

    await expect(waitForReady(stream, 1000)).resolves.toBeUndefined();
  });

  it('resolves when READY appears after other output', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('Loading...\nInitializing...\nREADY\n'));
        controller.close();
      },
    });

    await expect(waitForReady(stream, 1000)).resolves.toBeUndefined();
  });

  it('rejects on timeout', async () => {
    const stream = new ReadableStream({
      start(_controller) {
        // Never send READY — stream stays open
      },
    });

    await expect(waitForReady(stream, 50)).rejects.toThrow('did not become ready');
  });

  it('rejects when stream closes without READY', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('some output\n'));
        controller.close();
      },
    });

    await expect(waitForReady(stream, 1000)).rejects.toThrow('closed before READY');
  });

  it('rejects on error IPC message', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"type":"error","message":"startup failed"}\n'));
        controller.close();
      },
    });

    await expect(waitForReady(stream, 1000)).rejects.toThrow('startup failed');
  });

  it('handles chunked READY signal', async () => {
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('REA'));
        // Small delay to simulate chunking
        await new Promise((r) => setTimeout(r, 10));
        controller.enqueue(new TextEncoder().encode('DY\n'));
        controller.close();
      },
    });

    await expect(waitForReady(stream, 1000)).resolves.toBeUndefined();
  });

  it('resolves when READY arrives without trailing newline before close', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('READY'));
        controller.close();
      },
    });

    await expect(waitForReady(stream, 1000)).resolves.toBeUndefined();
  });

  it('ignores non-error JSON messages before READY', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"type":"health","status":"ok"}\nREADY\n'));
        controller.close();
      },
    });

    await expect(waitForReady(stream, 1000)).resolves.toBeUndefined();
  });

  it('rejects with very short timeout', async () => {
    const stream = new ReadableStream({
      async start(controller) {
        await new Promise((r) => setTimeout(r, 60));
        controller.enqueue(new TextEncoder().encode('READY\n'));
        controller.close();
      },
    });

    await expect(waitForReady(stream, 1)).rejects.toThrow('did not become ready');
  });

  it('rejects when startup output grows beyond the pending buffer guard', async () => {
    const oversizedLine = 'x'.repeat(1_048_577);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(oversizedLine));
      },
    });

    await expect(waitForReady(stream, 1000)).rejects.toThrow('stdout exceeded 1048576 chars before READY');
  });
});

describe('parseIpcLine shape validation', () => {
  it('rejects error message without string message field', () => {
    expect(parseIpcLine('{"type":"error"}')).toBeNull();
    expect(parseIpcLine('{"type":"error","message":42}')).toBeNull();
  });
  it('parses ready message with nonce', () => {
    expect(parseIpcLine('{"type":"ready","nonce":"abc-123"}')).toEqual({ type: 'ready', nonce: 'abc-123' });
  });
  it('rejects health message with invalid status', () => {
    expect(parseIpcLine('{"type":"health","status":"bogus"}')).toBeNull();
  });
  it('rejects non-object JSON payloads', () => {
    expect(parseIpcLine('42')).toBeNull();
    expect(parseIpcLine('[]')).toBeNull();
    expect(parseIpcLine('null')).toBeNull();
  });
  it('rejects unknown message types', () => {
    expect(parseIpcLine('{"type":"metrics","count":1}')).toBeNull();
  });
});

describe('monitorCheckpointStdout', () => {
  const encoder = new TextEncoder();
  function streamFrom(lines: string[], end = true): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const line of lines) {
          controller.enqueue(encoder.encode(`${line}\n`));
        }
        if (end) controller.close();
      },
    });
  }

  it('resolves on nonce handshake and ignores bare READY when not legacy', async () => {
    const monitor = monitorCheckpointStdout(streamFrom(['READY', '{"type":"ready","nonce":"n-1"}']), {
      version: 'nonce-ok',
      nonce: 'n-1',
      legacyReady: false,
      timeoutMs: 1000,
    });
    await monitor.ready;
  });

  it('does not resolve on nonce mismatch', async () => {
    const monitor = monitorCheckpointStdout(streamFrom(['{"type":"ready","nonce":"wrong"}'], false), {
      version: 'nonce-mismatch',
      nonce: 'expected',
      legacyReady: false,
      timeoutMs: 60,
    });
    await expect(monitor.ready).rejects.toThrow(/did not become ready/);
  });

  it('resolves on bare READY only for legacy bundles', async () => {
    const legacy = monitorCheckpointStdout(streamFrom(['READY']), {
      version: 'legacy',
      nonce: 'n',
      legacyReady: true,
      timeoutMs: 1000,
    });
    await legacy.ready;

    const modern = monitorCheckpointStdout(streamFrom(['READY'], false), {
      version: 'modern',
      nonce: 'n',
      legacyReady: false,
      timeoutMs: 60,
    });
    await expect(modern.ready).rejects.toThrow(/did not become ready/);
  });

  it('rejects invalid error message shape before READY', async () => {
    const monitor = monitorCheckpointStdout(streamFrom(['{"type":"error"}', 'READY'], false), {
      version: 'bad-error',
      nonce: 'n',
      legacyReady: true,
      timeoutMs: 60,
    });
    // {"type":"error"} is invalid shape -> logged, not a failure; READY resolves.
    await monitor.ready;
  });

  it('drains complete lines before enforcing pending line guard (multi-line chunk > 1 MiB succeeds)', async () => {
    const captured: string[] = [];
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      // Single chunk > 1 MiB composed of 20,000 short lines followed by the READY handshake.
      const line = `${'a'.repeat(60)}\n`;
      const bigChunk = `${line.repeat(20_000)}${JSON.stringify({ type: 'ready', nonce: 'n-big' })}\n`;
      expect(bigChunk.length).toBeGreaterThan(1_048_576);

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(bigChunk));
          controller.close();
        },
      });

      const monitor = monitorCheckpointStdout(stream, {
        version: 'multiline-big',
        nonce: 'n-big',
        legacyReady: false,
        timeoutMs: 5000,
      });
      await monitor.ready;
      expect(captured.length).toBe(20_000);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('bypasses parseIpcLine/JSON.parse after READY and forwards READY lines to stdout', async () => {
    const captured: string[] = [];
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });

    const monitor = monitorCheckpointStdout(stream, {
      version: 'post-ready',
      nonce: 'n-post',
      legacyReady: false,
      timeoutMs: 1000,
    });

    let parseSpy: ReturnType<typeof spyOn> | null = null;
    try {
      streamController.enqueue(encoder.encode(`${JSON.stringify({ type: 'ready', nonce: 'n-post' })}\n`));
      await monitor.ready;

      parseSpy = spyOn(JSON, 'parse');
      streamController.enqueue(
        encoder.encode(
          `READY\n${JSON.stringify({ type: 'ready', nonce: 'n-post' })}\n{"type":"error","message":"ignored"}\nplain log\n`
        )
      );
      streamController.close();

      // Wait briefly for the async reader loop to flush all lines.
      const deadline = Date.now() + 1000;
      while (captured.length < 4 && Date.now() < deadline) {
        await Bun.sleep(5);
      }

      expect(parseSpy).not.toHaveBeenCalled();
      expect(captured).toEqual([
        '[checkpoint post-ready] READY\n',
        `[checkpoint post-ready] ${JSON.stringify({ type: 'ready', nonce: 'n-post' })}\n`,
        '[checkpoint post-ready] {"type":"error","message":"ignored"}\n',
        '[checkpoint post-ready] plain log\n',
      ]);
    } finally {
      parseSpy?.mockRestore();
      writeSpy.mockRestore();
    }
  });
});
