// Audit repro for VEC-91 (CORE-2), driven through a real server started by Vector.
// The `test.failing` cases fail on main because a falsy, non-nullish auth result is accepted as an
// authenticated user (HTTP 200, handler runs); VEC-91 flips them to `test`. The passing controls use
// the same app with `null`/`undefined` (already rejected) and a truthy result.
import { describe, expect, test } from 'bun:test';
import { type ProtectedHandler, route } from '../../../src/index';
import { startApp } from '../../harness';

const SECRET = 'let-me-in';

/** An app whose `auth` handler is `auth`, counting how often the protected route handler runs. */
async function protectedApp(auth: (request: Request) => unknown) {
  const runs = { count: 0 };
  const app = await startApp({
    routes: [
      route({ method: 'GET', path: '/secret', expose: true, auth: true }, () => {
        runs.count += 1;
        return { secret: true };
      }),
    ],
    config: { auth: ((ctx) => auth(ctx.request)) as ProtectedHandler },
  });
  return Object.assign(app, { runs });
}

describe('CORE-2: falsy auth handler results (VEC-91)', () => {
  test.each([
    ['null', null],
    ['undefined', undefined],
  ])('control: an auth handler returning %s gets 401 and the route does not run', async (_label, result) => {
    await using app = await protectedApp(() => result);

    expect((await app.fetch('/secret')).status).toBe(401);
    expect(app.runs.count).toBe(0);
  });

  test('control: the x-key check lets the right key through (a truthy true is still accepted)', async () => {
    await using app = await protectedApp((request) => request.headers.get('x-key') === SECRET);

    expect((await app.fetch('/secret', { headers: { 'x-key': SECRET } })).status).toBe(200);
    expect(app.runs.count).toBe(1);
  });

  for (const [label, result] of [
    ['false', false],
    ['0', 0],
    ["''", ''],
    ['NaN', Number.NaN],
  ] as const) {
    test.failing(`an auth handler returning ${label} gets 401 and the route does not run`, async () => {
      await using app = await protectedApp(() => result);

      expect((await app.fetch('/secret')).status).toBe(401);
      expect(app.runs.count).toBe(0);
    });
  }

  test.failing('original repro: auth: (ctx) => x-key === SECRET without the header gets 401', async () => {
    await using app = await protectedApp((request) => request.headers.get('x-key') === SECRET);

    expect((await app.fetch('/secret')).status).toBe(401);
    expect(app.runs.count).toBe(0);
  });
});
