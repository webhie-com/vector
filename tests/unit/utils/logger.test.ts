import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { type LogSink, logger, setLogSink } from '../../../src/utils/logger';

function capturingSink(): LogSink & { calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  return {
    calls,
    debug: (message, ...args) => calls.push(['debug', [message, ...args]]),
    info: (message, ...args) => calls.push(['info', [message, ...args]]),
    warn: (message, ...args) => calls.push(['warn', [message, ...args]]),
    error: (message, ...args) => calls.push(['error', [message, ...args]]),
  };
}

describe('logger', () => {
  const previousLevel = process.env.VECTOR_LOG_LEVEL;

  afterEach(() => {
    setLogSink(null);
    if (previousLevel === undefined) {
      delete process.env.VECTOR_LOG_LEVEL;
    } else {
      process.env.VECTOR_LOG_LEVEL = previousLevel;
    }
  });

  it('silent suppresses all levels', () => {
    process.env.VECTOR_LOG_LEVEL = 'silent';
    const sink = capturingSink();
    setLogSink(sink);

    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');

    expect(sink.calls).toEqual([]);
  });

  it('warn level suppresses info and debug but keeps warn and error', () => {
    process.env.VECTOR_LOG_LEVEL = 'warn';
    const sink = capturingSink();
    setLogSink(sink);

    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');

    expect(sink.calls.map(([level]) => level)).toEqual(['warn', 'error']);
  });

  it('defaults to info level when VECTOR_LOG_LEVEL is unset or invalid', () => {
    delete process.env.VECTOR_LOG_LEVEL;
    const sink = capturingSink();
    setLogSink(sink);

    logger.debug('d');
    logger.info('i');

    expect(sink.calls.map(([level]) => level)).toEqual(['info']);

    process.env.VECTOR_LOG_LEVEL = 'not-a-level';
    sink.calls.length = 0;
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');
    expect(sink.calls.map(([level]) => level)).toEqual(['info', 'warn', 'error']);
  });

  it('debug level emits everything and forwards extra args', () => {
    process.env.VECTOR_LOG_LEVEL = 'debug';
    const sink = capturingSink();
    setLogSink(sink);
    const detail = { code: 'EBOOM' };

    logger.debug('d', detail);
    logger.info('i', 1, 2);

    expect(sink.calls).toEqual([
      ['debug', ['d', detail]],
      ['info', ['i', 1, 2]],
    ]);
  });

  it('restores the console-backed sink when setLogSink(null) is called', () => {
    expect.hasAssertions();
    process.env.VECTOR_LOG_LEVEL = 'error';
    const originalError = console.error;
    const seen: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      seen.push(args);
    };

    try {
      setLogSink(capturingSink());
      logger.error('swallowed');
      setLogSink(null);
      logger.error('visible', { a: 1 });
    } finally {
      console.error = originalError;
    }

    expect(seen).toEqual([['visible', { a: 1 }]]);
  });

  it('the default sink writes debug and info to console.log, warn to console.warn and error to console.error', () => {
    process.env.VECTOR_LOG_LEVEL = 'debug';
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    try {
      logger.debug('d', 1);
      logger.info('i', { two: 2 });
      logger.warn('w');
      logger.error('e', 'x', 'y');

      expect(log.mock.calls).toEqual([
        ['d', 1],
        ['i', { two: 2 }],
      ]);
      expect(warn.mock.calls).toEqual([['w']]);
      expect(error.mock.calls).toEqual([['e', 'x', 'y']]);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('reads VECTOR_LOG_LEVEL case-insensitively, ignoring surrounding whitespace, on every call', () => {
    const sink = capturingSink();
    setLogSink(sink);
    const emitAll = () => {
      sink.calls.length = 0;
      logger.debug('d');
      logger.info('i');
      logger.warn('w');
      logger.error('e');
      return sink.calls.map(([level]) => level);
    };

    process.env.VECTOR_LOG_LEVEL = ' ERROR ';
    expect(emitAll()).toEqual(['error']);
    process.env.VECTOR_LOG_LEVEL = 'Debug';
    expect(emitAll()).toEqual(['debug', 'info', 'warn', 'error']);
    process.env.VECTOR_LOG_LEVEL = 'SILENT';
    expect(emitAll()).toEqual([]);
    process.env.VECTOR_LOG_LEVEL = '';
    expect(emitAll()).toEqual(['info', 'warn', 'error']);
  });
});
