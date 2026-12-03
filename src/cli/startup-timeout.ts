export interface StartWithTimeoutOptions<T> {
  setTimeoutImpl?: (handler: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutImpl?: (timer: ReturnType<typeof setTimeout>) => void;
  // Called when `start()` finishes AFTER the timeout already fired, so the
  // late start can be torn down (e.g. `result.app.shutdown()`).
  onLateStart?: (result: T) => unknown;
}

export async function startWithTimeout<T>(
  start: () => Promise<T>,
  timeoutMs: number,
  options: StartWithTimeoutOptions<T> = {}
): Promise<T> {
  const setTimeoutImpl = options.setTimeoutImpl ?? ((handler, ms) => setTimeout(handler, ms));
  const clearTimeoutImpl = options.clearTimeoutImpl ?? ((timer) => clearTimeout(timer));

  if (!Number.isFinite(timeoutMs)) {
    return await start();
  }

  const startPromise = start();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeoutImpl(() => {
      reject(new Error(`Server startup timed out (${timeoutMs}ms)`));
    }, timeoutMs);
  });

  try {
    // The resolved race result is the ONLY source for the started app; nothing
    // is assigned from inside `start()` on the timeout path.
    return await Promise.race([startPromise, timeoutPromise]);
  } catch (error) {
    // A start that finishes AFTER the timeout must not keep the port bound.
    void startPromise
      .then((late) => {
        void options.onLateStart?.(late);
      })
      .catch(() => {
        // The late start failed; nothing to tear down.
      });
    throw error;
  } finally {
    // Never leave a pending timer behind on the success path either.
    if (timer !== undefined) {
      clearTimeoutImpl(timer);
    }
  }
}
