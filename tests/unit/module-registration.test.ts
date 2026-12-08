import { describe, expect, it } from 'bun:test';

/**
 * VEC-41 module registration (coverage gate, criterion 1): every non type-only
 * file under `src/` must appear in `coverage/unit/lcov.info`. These modules are
 * entry points, so they are LOADED here — a side-effect-free import, not a
 * behavioral test suite.
 */
describe('src/cli/index.ts shim', () => {
  it('imports without side effects when not the main module (import.meta.main guard)', async () => {
    const shim = await import('../../src/cli/index');

    expect(shim).toBeDefined();
    expect(Object.keys(shim)).toEqual([]);
  });
});

describe('src/openapi/ui/docs.ts (browser entry: registration only)', () => {
  it('imports under a minimal DOM stub without throwing (helpers live in lib.ts)', async () => {
    const elementStub = {
      style: {},
      classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
      appendChild: () => {},
      addEventListener: () => {},
      setAttribute: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const previousDocument = (globalThis as Record<string, unknown>).document;
    const previousWindow = (globalThis as Record<string, unknown>).window;
    const previousLocalStorage = (globalThis as Record<string, unknown>).localStorage;

    (globalThis as Record<string, unknown>).document = {
      createElement: () => elementStub,
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      head: elementStub,
      body: elementStub,
      documentElement: elementStub,
      addEventListener: () => {},
    };
    (globalThis as Record<string, unknown>).window = {
      addEventListener: () => {},
      location: { hash: '', pathname: '/docs', search: '', origin: 'http://localhost' },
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
      const docsModule = '../../src/openapi/ui/docs';
      const entry = await import(docsModule);
      expect(entry).toBeDefined();
    } finally {
      (globalThis as Record<string, unknown>).document = previousDocument;
      (globalThis as Record<string, unknown>).window = previousWindow;
      (globalThis as Record<string, unknown>).localStorage = previousLocalStorage;
    }
  });
});

describe('src/graphql/ui/explorer.ts (browser entry: registration only)', () => {
  it('imports under a minimal DOM stub without throwing (helpers live in lib.ts)', async () => {
    const elementStub = {
      style: {},
      classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
      appendChild: () => {},
      addEventListener: () => {},
      setAttribute: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const previousDocument = (globalThis as Record<string, unknown>).document;
    const previousWindow = (globalThis as Record<string, unknown>).window;
    const previousLocalStorage = (globalThis as Record<string, unknown>).localStorage;

    (globalThis as Record<string, unknown>).document = {
      createElement: () => elementStub,
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      head: elementStub,
      body: elementStub,
      documentElement: elementStub,
      currentScript: null,
      addEventListener: () => {},
    };
    (globalThis as Record<string, unknown>).window = {
      addEventListener: () => {},
      location: { hash: '', pathname: '/graphql', search: '', origin: 'http://localhost' },
    };
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };

    try {
      const explorerModule = '../../src/graphql/ui/explorer';
      const entry = await import(explorerModule);
      expect(entry).toBeDefined();
    } finally {
      (globalThis as Record<string, unknown>).document = previousDocument;
      (globalThis as Record<string, unknown>).window = previousWindow;
      (globalThis as Record<string, unknown>).localStorage = previousLocalStorage;
    }
  });
});
