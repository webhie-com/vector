// Regression tests for VEC-122, driven through a real server started by Vector. A thrown value that
// String() cannot convert (a null-prototype object, or one whose toString/valueOf are missing or
// throw) broke two documented outcomes (docs/routing.md, "Error Handling" and "Authentication"):
// - an auth handler throwing one got a 401 whose development message was the error raised while
//   formatting it, not the "Authentication failed" message;
// - a route throwing one in development got a plain-text 500 from the server's safety net instead of
//   the standard error body, and `finally` middleware did not run.
import { describe, expect, test } from 'bun:test';
import { route } from '../../../src/index';
import { routerMatrix, startApp } from '../../harness';
import { UNPRINTABLE } from '../../helpers/unprintable';

const MODES = ['sync', 'async'] as const;

/** Throws `value` synchronously, or returns a promise rejecting with it. */
const raise = (value: unknown, mode: (typeof MODES)[number]) => {
  if (mode === 'async') return Promise.reject(value);
  throw value;
};

/** The standard error body, without the per-request `timestamp`. */
async function errorBody(res: Response) {
  const { timestamp, ...body } = (await res.json()) as Record<string, unknown>;
  expect(Number.isNaN(Date.parse(String(timestamp)))).toBe(false);
  return body;
}

describe('VEC-122: an auth handler throwing a value String() cannot convert', () => {
  async function protectedApp(thrown: unknown, mode: (typeof MODES)[number], development: boolean) {
    const ran: string[] = [];
    const app = await startApp({
      routes: [
        route({ method: 'GET', path: '/secret', expose: true, auth: true }, () => {
          ran.push('handler');
          return { secret: true };
        }),
      ],
      config: { development, auth: () => raise(thrown, mode) as never },
    });
    return Object.assign(app, { ran });
  }

  // @behaviour AUTH-002 AUTH-003
  test.each(
    UNPRINTABLE.flatMap((c) => MODES.map((mode) => ({ ...c, mode })))
  )('$mode $label: 401 with the authentication-failure message in development, "Unauthorized" outside', async ({
    value,
    mode,
  }) => {
    for (const development of [true, false]) {
      await using app = await protectedApp(value, mode, development);

      const res = await app.fetch('/secret');

      expect(res.status).toBe(401);
      const body = await errorBody(res);
      expect(body).toEqual({ error: true, message: expect.any(String), statusCode: 401 });
      if (development) {
        expect(body.message).toStartWith('Authentication failed');
      } else {
        expect(body.message).toBe('Unauthorized');
      }
      expect(app.ran).toEqual([]);
    }
  });
});

describe('VEC-122: a route throwing a value String() cannot convert', () => {
  async function throwingApp(path: string, thrown: unknown, development: boolean) {
    const seenByFinally: number[] = [];
    const app = await startApp({
      routes: [
        route({ method: 'GET', path, expose: true }, () => {
          throw thrown;
        }),
      ],
      config: {
        development,
        finally: [
          (response) => {
            seenByFinally.push(response.status);
            return response;
          },
        ],
      },
    });
    return Object.assign(app, { seenByFinally });
  }

  // @behaviour ERR-001 ERR-009 MW-008
  test.each(UNPRINTABLE)('original repro, $label: 500 with the standard error body in development', async ({
    value,
  }) => {
    await using app = await throwingApp('/boom', value, true);

    const res = await app.fetch('/boom');

    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toBe('application/json');
    const body = await errorBody(res);
    expect(body).toEqual({ error: true, message: expect.any(String), statusCode: 500 });
    expect(body.message).not.toBe('');
    expect(app.seenByFinally).toEqual([500]);
  });

  // @behaviour ERR-001 ERR-003 ERR-009 MW-008
  test.each(
    routerMatrix('/boom')
  )('$name: 500 with the standard error body in and outside development', async (variant) => {
    for (const development of [true, false]) {
      for (const { label, value } of UNPRINTABLE) {
        await using app = await throwingApp(variant.route, value, development);

        const res = await app.fetch(variant.path('1'), { method: variant.method });

        expect({ label, development, status: res.status }).toEqual({ label, development, status: 500 });
        expect(res.headers.get('content-type')).toBe('application/json');
        if (variant.method === 'HEAD') {
          expect(await res.text()).toBe('');
        } else {
          const body = await errorBody(res);
          expect(body).toEqual({ error: true, message: expect.any(String), statusCode: 500 });
          if (!development) {
            expect(body.message).toBe('Internal Server Error');
          }
        }
        expect(app.seenByFinally).toEqual([500]);
      }
    }
  });
});
