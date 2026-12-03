import { describe, expect, it } from 'bun:test';
import { route } from '../../../src/http';

const handler = async () => ({ ok: true });

route({ method: 'GET', path: '/x', openapi: false }, handler);
route({ method: 'GET', path: '/y', openapi: true }, handler);
route({ method: 'GET', path: '/z' }, handler);

route(
  {
    method: 'GET',
    path: '/invalid',
    // @ts-expect-error openapi must be a boolean
    openapi: 'no',
  },
  handler
);

describe('route openapi option typing', () => {
  it('compiles with boolean openapi and rejects non-boolean values', () => {
    expect(true).toBe(true);
  });
});
