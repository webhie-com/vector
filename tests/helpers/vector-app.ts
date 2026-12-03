import { afterEach, beforeEach, spyOn } from 'bun:test';
import type { Server } from 'bun';
import { getVectorInstance, Vector } from '../../src/core/vector';

export interface VectorApp {
  /** The current process-wide `Vector` singleton (re-created by `resetInstance` in `beforeEach`). */
  readonly vector: Vector<any>;
}

/**
 * Reset the process-wide `Vector` singleton before and after each test, and
 * stop every server started through `vector.startServer()` in `afterEach` —
 * guaranteed even when the test body throws.
 */
export function useVectorApp(): VectorApp {
  const servers: Server<any>[] = [];
  const originalStartServer = Vector.prototype.startServer;
  let startServerSpy: ReturnType<typeof spyOn<typeof Vector.prototype, 'startServer'>> | undefined;

  beforeEach(() => {
    Vector.resetInstance();
    startServerSpy = spyOn(Vector.prototype, 'startServer').mockImplementation(function (this: Vector<any>, config) {
      return originalStartServer.call(this, config).then((server) => {
        servers.push(server);
        return server;
      });
    });
  });

  afterEach(async () => {
    startServerSpy?.mockRestore();
    startServerSpy = undefined;
    for (const server of servers.splice(0)) {
      try {
        server.stop();
      } catch {
        // Already stopped by the test body; nothing left to release.
      }
    }
    Vector.resetInstance();
  });

  return {
    get vector() {
      return getVectorInstance();
    },
  };
}
