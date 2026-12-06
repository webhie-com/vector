type SignalEvent = 'SIGINT' | 'SIGTERM';

interface ShutdownTarget {
  shutdown?: () => Promise<void> | void;
  stop?: () => void;
}

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

// Convention: a process that terminates due to a signal exits with 128 + N.
const SIGNAL_EXIT_CODES: Record<SignalEvent, number> = {
  SIGINT: 130,
  SIGTERM: 143,
};

interface GracefulShutdownOptions {
  getTarget: () => ShutdownTarget | null | undefined;
  on?: (event: SignalEvent, listener: () => void) => void;
  off?: (event: SignalEvent, listener: () => void) => void;
  exit?: (code: number) => void;
  logError?: (message?: unknown, ...optionalParams: unknown[]) => void;
  timeoutMs?: number;
  setTimeoutImpl?: (handler: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutImpl?: (timer: ReturnType<typeof setTimeout>) => void;
}

export function installGracefulShutdownHandlers(options: GracefulShutdownOptions): () => void {
  const on = options.on ?? ((event: SignalEvent, listener: () => void) => process.on(event, listener));
  const off = options.off ?? ((event: SignalEvent, listener: () => void) => process.off(event, listener));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const logError = options.logError ?? console.error;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const setTimeoutImpl = options.setTimeoutImpl ?? ((handler, ms) => setTimeout(handler, ms));
  const clearTimeoutImpl = options.clearTimeoutImpl ?? ((timer) => clearTimeout(timer));

  let shuttingDown = false;
  let receivedSignal: SignalEvent | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  const handleSignal = async (signal: SignalEvent): Promise<void> => {
    if (shuttingDown) {
      // Second signal while a shutdown is still in flight: give up waiting
      // and terminate immediately with the conventional signal exit code.
      exit(SIGNAL_EXIT_CODES[signal]);
      return;
    }
    shuttingDown = true;
    receivedSignal = signal;

    timeoutTimer = setTimeoutImpl(() => {
      logError(`[vector] Graceful shutdown did not finish within ${timeoutMs}ms; forcing exit`);
      exit(1);
    }, timeoutMs);

    try {
      const target = options.getTarget();
      if (target) {
        if (typeof target.shutdown === 'function') {
          await target.shutdown();
        } else if (typeof target.stop === 'function') {
          target.stop();
        }
      }
      // Signal-initiated shutdown succeeded: exit with 128 + N.
      exit(SIGNAL_EXIT_CODES[receivedSignal]);
    } catch (error) {
      logError(`[vector] Graceful shutdown failed after ${signal}:`, error);
      exit(1);
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeoutImpl(timeoutTimer);
      }
    }
  };

  const onSigint = () => {
    void handleSignal('SIGINT');
  };

  const onSigterm = () => {
    void handleSignal('SIGTERM');
  };

  on('SIGINT', onSigint);
  on('SIGTERM', onSigterm);

  return () => {
    if (timeoutTimer !== undefined) {
      clearTimeoutImpl(timeoutTimer);
    }
    off('SIGINT', onSigint);
    off('SIGTERM', onSigterm);
  };
}
