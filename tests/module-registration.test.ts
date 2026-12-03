import { describe, expect, it } from 'bun:test';
import { isValidHttpMethod, isValidPath, validateConfig } from '../src/utils/validation';

/**
 * VEC-41 module registration (coverage gate, criterion 1): every non type-only
 * file under `src/` must appear in `coverage/lcov.info`. These modules are
 * entry points or dead code awaiting VEC-45 (see `src/utils/validation.ts`),
 * so they are LOADED here — a side-effect-free import, not a behavioral test
 * suite (VEC-45 owns removal/wiring for `validation.ts`, per the VEC-41 notes).
 */
describe('src/cli/index.ts shim', () => {
  it('imports without side effects when not the main module (import.meta.main guard)', async () => {
    const shim = await import('../src/cli/index');

    expect(shim).toBeDefined();
    expect(Object.keys(shim)).toEqual([]);
  });
});

describe('src/utils/validation.ts (dead code awaiting VEC-45: registration only)', () => {
  it('loads and applies documented defaults', () => {
    const config = validateConfig({});

    expect(typeof config.port).toBe('number');
    expect(typeof config.hostname).toBe('string');
    expect(Array.isArray(config.before)).toBe(true);
    expect(Array.isArray(config.finally)).toBe(true);

    expect(isValidHttpMethod('get')).toBe(true);
    expect(isValidHttpMethod('PATCH')).toBe(true);
    expect(isValidPath('/users')).toBe(true);
  });

  it('normalizes port numbers/strings and cors presets (load path, not a spec suite)', () => {
    expect(validateConfig({ port: 8080, cors: false }).port).toBe(8080);
    expect(validateConfig({ port: '3000' }).port).toBe(3000);
    expect(validateConfig({ cors: false }).cors).toBeUndefined();
    expect(validateConfig({ cors: { origin: 'https://a.example' } }).cors).toEqual({ origin: 'https://a.example' });
    // `true` is a documented runtime preset (validateCorsOptions) though the
    // static config type only admits `false | CorsOptions`.
    expect(validateConfig({ cors: true as never }).cors).toEqual({
      origin: '*',
      credentials: true,
      allowHeaders: ['Content-Type', 'Authorization'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      exposeHeaders: ['Authorization'],
      maxAge: expect.any(Number),
    });
    expect(() => validateConfig({ port: 0 })).toThrow('Invalid port');
  });
});

describe('src/openapi/ui/docs.ts (browser entry: registration only)', () => {
  it('imports under a minimal DOM stub without throwing (helpers live in lib.ts)', async () => {
    const elementStub = {
      dataset: {},
      textContent: '',
      innerHTML: '',
      classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
      style: { setProperty: () => {} },
      addEventListener: () => {},
      appendChild: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const doc = {
      currentScript: null,
      readyState: 'complete',
      documentElement: elementStub,
      getElementById: () => null,
      createElement: () => ({ ...elementStub }),
      addEventListener: () => {},
      head: elementStub,
      body: elementStub,
    };
    const previousDocument = (globalThis as Record<string, unknown>).document;
    const previousWindow = (globalThis as Record<string, unknown>).window;
    const previousLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).window = {
      location: { hash: '', pathname: '/docs', search: '', origin: 'http://localhost' },
      addEventListener: () => {},
      matchMedia: () => ({ matches: false }),
      history: { replaceState: () => {}, pushState: () => {} },
    };
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };

    try {
      // Non-literal specifier keeps `tsc -p tsconfig.test.json` (which
      // excludes src/openapi/ui) from statically pulling the browser entry
      // into the program; Bun still resolves and executes it for lcov.
      const docsModule = '../src/openapi/ui/docs';
      const entry = await import(docsModule);
      expect(entry).toBeDefined();
    } finally {
      (globalThis as Record<string, unknown>).document = previousDocument;
      (globalThis as Record<string, unknown>).window = previousWindow;
      (globalThis as Record<string, unknown>).localStorage = previousLocalStorage;
    }
  });
});
