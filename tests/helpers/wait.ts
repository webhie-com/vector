export interface WaitForOptions {
  /** Maximum time to keep polling, in milliseconds. */
  timeoutMs?: number;
  /** Delay between condition checks, in milliseconds. */
  intervalMs?: number;
}

/**
 * Poll `cond` until it returns true (or throws), replacing fixed `Bun.sleep()`
 * waits with bounded polling. Throws a descriptive error when `timeoutMs` elapses.
 */
export async function waitFor(
  cond: () => boolean | Promise<boolean>,
  { timeoutMs = 2000, intervalMs = 5 } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  for (;;) {
    try {
      if (await cond()) {
        return;
      }
    } catch (error) {
      lastError = error;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const reason = lastError === undefined ? '' : `; last condition error: ${String(lastError)}`;
      throw new Error(`waitFor: condition was not met within ${timeoutMs}ms${reason}`);
    }
    await Bun.sleep(Math.min(intervalMs, remaining));
  }
}
