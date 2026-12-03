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
    const disabled = route({ method: 'GET', path: '/typed-false', openapi: false }, handler);
    const enabled = route({ method: 'GET', path: '/typed-true', openapi: true }, handler);
    expect(disabled.options.openapi).toBe(false);
    expect(enabled.options.openapi).toBe(true);
    expect(enabled.handler).toBe(handler);
  });
});
