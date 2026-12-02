export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface LogSink {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

// Resolved at call time so `spyOn(console, 'error')` (or manual `console.error`
// replacement) keeps capturing output in tests.
const consoleSink: LogSink = {
  debug: (message, ...args) => console.log(message, ...args),
  info: (message, ...args) => console.log(message, ...args),
  warn: (message, ...args) => console.warn(message, ...args),
  error: (message, ...args) => console.error(message, ...args),
};

let sink: LogSink = consoleSink;

const VALID_LEVELS = new Set<string>(['debug', 'info', 'warn', 'error', 'silent']);

function resolveLevel(): LogLevel {
  const raw = process.env.VECTOR_LOG_LEVEL?.toLowerCase().trim();
  if (raw && VALID_LEVELS.has(raw)) {
    return raw as LogLevel;
  }
  return 'info';
}

/**
 * Override the sink for the process-wide `logger` (tests may capture messages).
 * Pass `null` to restore the default console-backed sink.
 */
export function setLogSink(next: LogSink | null): void {
  sink = next ?? consoleSink;
}

export function getLevel(): LogLevel {
  return resolveLevel();
}

function enabled(messageLevel: LogLevel): boolean {
  return LEVEL_WEIGHT[resolveLevel()] <= LEVEL_WEIGHT[messageLevel];
}

export const logger = {
  debug(message: string, ...args: unknown[]): void {
    if (enabled('debug')) sink.debug(message, ...args);
  },

  info(message: string, ...args: unknown[]): void {
    if (enabled('info')) sink.info(message, ...args);
  },

  warn(message: string, ...args: unknown[]): void {
    if (enabled('warn')) sink.warn(message, ...args);
  },

  error(message: string, ...args: unknown[]): void {
    if (enabled('error')) sink.error(message, ...args);
  },
};
