export type CheckpointIpcMessage =
  | { type: 'ready'; nonce?: string }
  | { type: 'error'; message: string }
  | { type: 'health'; status: 'ok' | 'degraded' };
const MAX_PENDING_STDOUT_CHARS = 1_048_576; // 1 MiB guard against unbounded startup log lines.
export function parseIpcLine(line: string): CheckpointIpcMessage | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (trimmed === 'READY') return { type: 'ready' };
  if (trimmed.charCodeAt(0) !== 123) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  switch (record.type) {
    case 'ready':
      return { type: 'ready', nonce: typeof record.nonce === 'string' ? record.nonce : undefined };
    case 'error':
      if (typeof record.message !== 'string') {
        return null;
      }
      return { type: 'error', message: record.message };
    case 'health':
      if (record.status !== 'ok' && record.status !== 'degraded') {
        return null;
      }
      return { type: 'health', status: record.status };
    default:
      return null;
  }
}
export interface CheckpointStdoutMonitorOptions {
  version: string;
  nonce: string;
  legacyReady: boolean;
  timeoutMs: number;
}
export interface CheckpointStdoutMonitor {
  ready: Promise<void>;
}
/**
 * Owns the child's stdout for the process' whole life: splits lines, resolves
 * `ready` on the handshake, and forwards every other line (before AND after
 * READY) to the parent stdout prefixed with `[checkpoint <version>] `.
 */
export function monitorCheckpointStdout(
  stdout: ReadableStream<Uint8Array>,
  options: CheckpointStdoutMonitorOptions
): CheckpointStdoutMonitor {
  const { version, nonce, legacyReady, timeoutMs } = options;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let readySettled = false;
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    settleReject(new Error(`Checkpoint process did not become ready within ${timeoutMs}ms`));
  }, timeoutMs);
  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
  function settleResolve() {
    if (readySettled) return;
    readySettled = true;
    clearTimer();
    resolveReady();
  }
  function settleReject(err: Error) {
    if (readySettled) return;
    readySettled = true;
    clearTimer();
    rejectReady(err);
  }
  function logLine(line: string) {
    const output =
      line.length > MAX_PENDING_STDOUT_CHARS ? `${line.slice(0, MAX_PENDING_STDOUT_CHARS)}…[truncated]` : line;
    process.stdout.write(`[checkpoint ${version}] ${output}\n`);
  }
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  function handleLine(line: string): 'continue' | 'stop' {
    if (readySettled) {
      logLine(line);
      return 'continue';
    }
    const msg = parseIpcLine(line);
    if (msg?.type === 'ready') {
      const handshakeMatches = msg.nonce !== undefined ? msg.nonce === nonce : legacyReady;
      if (handshakeMatches) {
        // Resolve readiness but KEEP draining stdout for the process' whole life.
        settleResolve();
        return 'continue';
      }
      logLine(line);
      return 'continue';
    }
    if (msg?.type === 'error') {
      settleReject(new Error(`Checkpoint process error: ${msg.message}`));
      return 'stop';
    }
    logLine(line);
    return 'continue';
  }
  function drainBufferedLines(): boolean {
    let start = 0;
    let lineEnd = buffer.indexOf('\n', start);
    while (lineEnd !== -1) {
      const line = buffer.slice(start, lineEnd);
      start = lineEnd + 1;
      if (handleLine(line) === 'stop') {
        buffer = buffer.slice(start);
        return true;
      }
      lineEnd = buffer.indexOf('\n', start);
    }
    if (start > 0) {
      buffer = buffer.slice(start);
    }
    return false;
  }
  // Iterative read loop (not recursive) to avoid stack overflow on large stdout
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (drainBufferedLines()) {
            return;
          }
          const lastLine = buffer.trim();
          buffer = '';
          if (lastLine.length > 0) {
            handleLine(lastLine);
          }
          if (!readySettled) {
            settleReject(new Error('Checkpoint process stdout closed before READY signal'));
          }
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        if (drainBufferedLines()) {
          return;
        }
        if (buffer.length > MAX_PENDING_STDOUT_CHARS) {
          if (!readySettled) {
            settleReject(
              new Error(`Checkpoint process stdout exceeded ${MAX_PENDING_STDOUT_CHARS} chars before READY`)
            );
            return;
          }
          // Post-READY: truncate the oversized pending line instead of failing.
          logLine(buffer);
          buffer = '';
        }
      }
    } catch (err) {
      settleReject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore release failures when the reader is already detached.
      }
    }
  })();
  // Avoid unhandled rejection when the caller only awaits `ready` early and the
  // stream later ends after readiness was already settled.
  ready.catch(() => {});
  return { ready };
}
/**
 * @deprecated Prefer `monitorCheckpointStdout`, which keeps draining stdout
 * after the handshake. Retained for tests that only need the ready signal.
 */
export async function waitForReady(stdout: ReadableStream<Uint8Array>, timeoutMs: number = 10_000): Promise<void> {
  return monitorCheckpointStdout(stdout, {
    version: 'unknown',
    nonce: '',
    legacyReady: true,
    timeoutMs,
  }).ready;
}
