import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { VectorServer } from '../../../src/core/server';
import { makeRouter } from '../../helpers/router';

describe('server idleTimeout configuration', () => {
  let serveSpy: ReturnType<typeof spyOn<typeof Bun, 'serve'>>;
  let capturedIdleTimeout: number | undefined;

  beforeEach(() => {
    capturedIdleTimeout = undefined;
    serveSpy = spyOn(Bun, 'serve').mockImplementation(((options: any) => {
      capturedIdleTimeout = options.idleTimeout;
      return {
        port: options.port,
        hostname: options.hostname,
        stop() {},
      };
    }) as unknown as typeof Bun.serve);
  });

  afterEach(() => {
    serveSpy.mockRestore();
  });

  it('passes idleTimeout: 0 through to Bun.serve', async () => {
    const router = makeRouter().router;

    const server = new VectorServer(router, {
      development: true,
      idleTimeout: 0,
    });

    await server.start();
    expect(capturedIdleTimeout).toBe(0);
  });

  it('defaults idleTimeout to 60 when not provided', async () => {
    const router = makeRouter().router;

    const server = new VectorServer(router, {
      development: true,
    });

    await server.start();
    expect(capturedIdleTimeout).toBe(60);
  });
});
