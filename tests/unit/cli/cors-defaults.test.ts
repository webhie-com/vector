import { describe, expect, it } from 'bun:test';
import { resolveCors } from '../../../src/cli/option-resolution';

describe('resolveCors', () => {
  it('never injects CORS for start when the config has no cors key', () => {
    expect(resolveCors(undefined, false)).toBeUndefined();
    expect(resolveCors(undefined, false, true)).toBeUndefined();
  });

  it('injects a wildcard origin without credentials for dev when the config has no cors key', () => {
    const cors = resolveCors(undefined, true);

    expect(cors).toEqual({
      origin: '*',
      credentials: false,
      allowHeaders: 'Content-Type, Authorization',
      allowMethods: 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      exposeHeaders: 'Authorization',
      maxAge: 86400,
    });
  });

  it('keeps cors: false disabled under both dev and start', () => {
    expect(resolveCors(false, true)).toBe(false);
    expect(resolveCors(false, false)).toBe(false);
  });

  it('passes through an explicit cors object unchanged', () => {
    const options = { origin: ['https://a.com'], credentials: true };

    expect(resolveCors(options, true)).toEqual(options);
    expect(resolveCors(options, false)).toEqual(options);
  });

  it('disables CORS when --no-cors is passed, even without a config cors key', () => {
    expect(resolveCors(undefined, true, false)).toBe(false);
    expect(resolveCors(undefined, false, false)).toBe(false);
  });

  it('lets explicit --no-cors win over cors settings in the config file', () => {
    expect(resolveCors({ origin: 'https://a.com' }, true, false)).toBe(false);
    expect(resolveCors({ origin: 'https://a.com' }, false, false)).toBe(false);
    expect(resolveCors(false, true, false)).toBe(false);
  });
});
