import { describe, expect, it } from 'bun:test';
import { startWithTimeout } from '../../../src/cli/startup-timeout';

describe('startWithTimeout', () => {
  it('resolves with the started app and leaves no pending timer behind', async () => {
    expect.hasAssertions();
    const timers = { created: [] as number[], cleared: [] as ReturnType<typeof setTimeout>[] };
    const app = { shutdown: () => {} };

    const result = await startWithTimeout(async () => app, 1000, {
      setTimeoutImpl: (handler, ms) => {
        timers.created.push(ms);
        return setTimeout(handler, ms);
      },
      clearTimeoutImpl: (timer) => {
        timers.cleared.push(timer);
        clearTimeout(timer);
      },
    });

    expect(result).toBe(app);
    expect(timers.created).toEqual([1000]);
    expect(timers.cleared).toHaveLength(1);
  });

  it('rejects on timeout and tears down the start that finishes late', async () => {
    expect.hasAssertions();
    let shutdownCalls = 0;

    const slowStart = () =>
      new Promise<{ shutdown: () => void }>((resolve) => {
        setTimeout(() => {
          resolve({
            shutdown: () => {
              shutdownCalls += 1;
            },
          });
        }, 30);
      });

    await expect(
      startWithTimeout(slowStart, 5, {
        onLateStart: (late) => {
          late.shutdown();
        },
      })
    ).rejects.toThrow('Server startup timed out (5ms)');
    expect(shutdownCalls).toBe(0);

    // The late start resolves AFTER the timeout; it must be shut down so no
    // port stays bound behind the "[Reload Error]"/exit path.
    await Bun.sleep(80);
    expect(shutdownCalls).toBe(1);
  });

  it('ignores rejections of the late start on the timeout path', async () => {
    expect.hasAssertions();
    const failingSlowStart = () =>
      new Promise<{ shutdown: () => void }>((_, reject) => {
        setTimeout(() => reject(new Error('EADDRINUSE')), 20);
      });

    await expect(startWithTimeout(failingSlowStart, 5, { onLateStart: () => {} })).rejects.toThrow(
      'Server startup timed out (5ms)'
    );
    await Bun.sleep(50);
  });

  it('applies no timeout when timeoutMs is not finite (vector start)', async () => {
    expect.hasAssertions();
    const slowStart = () =>
      new Promise<{ shutdown: () => void }>((resolve) => {
        setTimeout(() => resolve({ shutdown: () => {} }), 30);
      });

    const result = await startWithTimeout(slowStart, Number.POSITIVE_INFINITY);
    expect(result).toBeDefined();
  });

  it('catches async rejections from onLateStart without producing unhandled rejections', async () => {
    expect.hasAssertions();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const slowStart = () =>
        new Promise<{ shutdown: () => Promise<void> }>((resolve) => {
          setTimeout(() => {
            resolve({
              shutdown: async () => {
                throw new Error('late shutdown failed');
              },
            });
          }, 20);
        });

      await expect(
        startWithTimeout(slowStart, 5, {
          onLateStart: (late) => late.shutdown(),
        })
      ).rejects.toThrow('Server startup timed out (5ms)');

      await Bun.sleep(60);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
