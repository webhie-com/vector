import { afterEach, describe, expect, it } from 'bun:test';
import { getVectorInstance, Vector } from '../src/core/vector';

describe('Vector.shutdown drain ordering', () => {
  afterEach(() => {
    Vector.resetInstance();
  });

  it('awaits in-flight request drain before stopAll and shutdown hooks', async () => {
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

    const inFlight = fetch(`http://127.0.0.1:${port}/slow`);
    // Let the handler start before shutdown begins.
    await Bun.sleep(30);
    await vector.shutdown();

    expect(timeline).toContain('hook');
    expect(timeline.indexOf('handler')).toBeLessThan(timeline.indexOf('hook'));

    const response = await inFlight;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('done');

    expect(vector.getServer()).toBeNull();
  });
});
