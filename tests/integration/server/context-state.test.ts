import { describe, expect, it } from 'bun:test';
import { getVectorInstance } from '../../../src/core/vector';
import type { BeforeMiddlewareHandler, VectorConfig, VectorContext } from '../../../src/types';
import { useVectorApp } from '../../helpers/vector-app';

/**
 * VEC-44: `ctx.state` is the middleware-attachment point — a fresh `{}` per request,
 * with `before` middleware writes visible to the handler.
 */
describe('ctx.state request scope', () => {
  useVectorApp();

  it('initializes ctx.state to a fresh {} for every request', async () => {
    expect.hasAssertions();
    const states: unknown[] = [];

    const config: VectorConfig = {
      port: 0,
      hostname: 'localhost',
      routesDir: './tests/fixtures/routes',
      autoDiscover: false,
    };
    const vector = getVectorInstance();
    const server = await vector.startServer(config);
    const port = server.port;
    vector.getRouter().route({ method: 'GET', path: '/state', expose: true }, (context: VectorContext) => {
      states.push(context.state);
      context.state.seen = states.length;
      return { ok: true };
    });

    const first = await fetch(`http://localhost:${port}/state`);
    const second = await fetch(`http://localhost:${port}/state`);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    expect(states).toHaveLength(2);
    const [stateOne, stateTwo] = states as Record<string, unknown>[];
    expect(stateOne).toEqual({ seen: 1 });
    expect(stateTwo).toEqual({ seen: 2 });
    expect(stateOne).not.toBe(stateTwo);

    server.stop();
  });

  it('exposes before middleware state writes to the handler', async () => {
    expect.hasAssertions();
    const before: BeforeMiddlewareHandler = async (context) => {
      context.state.requestId = 'req-42';
      context.state.attachments = { from: 'before' };
    };

    let handlerState: Record<string, unknown> | undefined;
    const config: VectorConfig = {
      port: 0,
      hostname: 'localhost',
      routesDir: './tests/fixtures/routes',
      autoDiscover: false,
      before: [before],
    };
    const vector = getVectorInstance();
    const server = await vector.startServer(config);
    const port = server.port;
    vector.getRouter().route({ method: 'GET', path: '/state', expose: true }, (context: VectorContext) => {
      handlerState = context.state;
      return { requestId: context.state.requestId };
    });

    const response = await fetch(`http://localhost:${port}/state`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ requestId: 'req-42' });
    expect(handlerState).toEqual({ requestId: 'req-42', attachments: { from: 'before' } });

    server.stop();
  });
});
