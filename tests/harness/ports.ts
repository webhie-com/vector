/** The number of a port the OS just handed out for 127.0.0.1, released again so the caller can bind it. */
function releasedPort(): number {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}

/** Bun's own bind errors carry `code: 'EADDRINUSE'`; Vector's say `Port N is already in use`. */
function isAddressInUse(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === 'EADDRINUSE' || /already in use/.test(String(message));
}

/**
 * Runs `use` with a port nothing listened on a moment ago, for tests that must know the port before
 * the server binds it (a numeric `port` in config, a port written into a config file). Another
 * process can take the port between its release and `use` binding it; when `use` then fails with an
 * address-in-use error, it runs again on a new port. Any other error, or a fifth failure, is thrown.
 */
export async function onFreePort<T>(use: (port: number) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await use(releasedPort());
    } catch (error) {
      if (attempt >= 5 || !isAddressInUse(error)) throw error;
    }
  }
}
