import { afterEach, describe, expect, it } from 'bun:test';
import { getVectorInstance, Vector } from '../../../src/core/vector';

describe('Vector.shutdown drain ordering', () => {
  afterEach(() => {
    Vector.resetInstance();
  });

  it('awaits in-flight request drain before stopAll and shutdown hooks', async () => {
    expect.hasAssertions();
    const timeline: string[] = [];

    const vector = getVectorInstance();
    vector.addRoute({ method: 'GET', path: '/slow' }, async () => {
      await Bun.sleep(150);
      timeline.push('handler');
      return new Response('done');
    });

    const server = await vector.startServer({
      autoDiscover: false,
      port: 0,
      shutdown: async () => {
        timeline.push('hook');
      },
    });

    const port = server.port;
    expect(port).toBeGreaterThan(0);

    // Poll until the listener accepts connections (CI has been observed to
    // return the port from `startServer` a moment before the socket binds,
    // which raced the in-flight fetch with ECONNREFUSED). `localhost` keeps the
    // same dual-stack address the server defaults to (`::1` on CI runners).
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        // Unmatched path: answers 404 without running the slow handler, so the
        // probe never pollutes the handler/hook timeline.
        const probe = await fetch(`http://localhost:${port}/__ready__`);
        await probe.body?.cancel();
        break;
      } catch {
        if (Date.now() > deadline) {
          throw new Error(`shutdown-drain: server on port ${port} never became ready`);
        }
        await Bun.sleep(20);
      }
    }

    const inFlight = fetch(`http://localhost:${port}/slow`);
    // Let the handler start before shutdown begins.
    await Bun.sleep(30);
    await vector.shutdown();

    expect(timeline).toContain('hook');
    expect(timeline.indexOf('handler')).toBeLessThan(timeline.indexOf('hook'));

    const response = await inFlight;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('done');

    expect(vector.getServer()).toBeNull();
  }, 30_000);
});
