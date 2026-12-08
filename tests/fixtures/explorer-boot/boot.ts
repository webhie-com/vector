// Boots the browser-only Explorer client (src/graphql/ui/explorer.ts) under a stub DOM and prints the
// `localStorage` keys it read and what it left stored, as JSON. Run in its own process
// (`bun boot.ts <explorer path> <JSON [key, value][]>`) so the module boots fresh every time and its
// browser code stays out of the test runner's coverage.
export {};

/** A DOM element, window or document: every property is another stub and every call returns one. */
type Stub = ((...args: unknown[]) => Stub) & Record<PropertyKey, unknown>;

const [path = '/graphql', initial = '[]'] = process.argv.slice(2);

function createStub(): Stub {
  const own: Record<PropertyKey, unknown> = {};
  const plain: Record<PropertyKey, unknown> = {
    value: '',
    textContent: '',
    innerHTML: '',
    length: 0,
    checked: false,
    [Symbol.toPrimitive]: () => '',
    [Symbol.iterator]: function* () {},
  };
  return new Proxy((() => createStub()) as Stub, {
    get(_target, key) {
      if (key in own) return own[key];
      if (key in plain) return plain[key];
      // Not a promise: `await stub` must not wait forever.
      if (key === 'then') return undefined;
      own[key] = key === 'dataset' ? { endpoint: path } : createStub();
      return own[key];
    },
    set(_target, key, value) {
      own[key] = value;
      return true;
    },
  });
}

const stored = new Map<string, string>(JSON.parse(initial) as [string, string][]);
const read: string[] = [];
const document = createStub();
document.getElementById = () => createStub();
const window = createStub();
window.location = { hash: '', pathname: path, search: '', origin: 'http://localhost' };
Object.assign(globalThis, {
  document,
  window,
  localStorage: {
    getItem: (key: string) => (read.push(key), stored.get(key) ?? null),
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
  // The schema request never settles, so the boot stops at its first await.
  fetch: () => new Promise(() => {}),
});

// A variable specifier keeps the browser-only module out of `tsc -p tsconfig.test.json`.
const explorerModule = '../../../src/graphql/ui/explorer';
await import(explorerModule);
process.stdout.write(JSON.stringify({ read, stored: [...stored.keys()] }));
