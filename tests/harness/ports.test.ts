import { describe, expect, test } from 'bun:test';
import { onFreePort } from './ports';

describe('onFreePort', () => {
  test('hands out a port that can be bound right away', async () => {
    const port = await onFreePort(async (port) => {
      const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('ok') });
      try {
        expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('ok');
      } finally {
        server.stop(true);
      }
      return port;
    });
    expect(port).toBeGreaterThan(0);
  });

  test('runs again on a new port when the port turns out to be taken, and only then', async () => {
    const tried: number[] = [];
    const taken = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    try {
      const result = await onFreePort(async (port) => {
        tried.push(port);
        // The first attempt binds a port another listener holds, as when one takes it in between.
        const target = tried.length === 1 ? taken.port : port;
        Bun.listen({ hostname: '127.0.0.1', port: target, socket: { data() {} } }).stop(true);
        return 'bound';
      });
      expect(result).toBe('bound');
      expect(tried).toHaveLength(2);
    } finally {
      taken.stop(true);
    }

    await expect(
      onFreePort(async () => {
        throw new Error('startup failed');
      })
    ).rejects.toThrow('startup failed');
  });

  test('gives up after five address-in-use failures', async () => {
    let attempts = 0;
    await expect(
      onFreePort(async (port) => {
        attempts += 1;
        throw new Error(`Port ${port} is already in use`);
      })
    ).rejects.toThrow('is already in use');
    expect(attempts).toBe(5);
  });
});
