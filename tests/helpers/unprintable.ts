const fail = (what: string) => () => {
  throw new Error(`${what} failed`);
};

const revocable = Proxy.revocable({}, {});
revocable.revoke();

const PROXY_TRAPS = [
  'apply',
  'construct',
  'defineProperty',
  'deleteProperty',
  'get',
  'getOwnPropertyDescriptor',
  'getPrototypeOf',
  'has',
  'isExtensible',
  'ownKeys',
  'preventExtensions',
  'set',
  'setPrototypeOf',
] as const;

/**
 * Thrown values `String()` cannot convert (VEC-122), labelled for test titles. The two Proxies also
 * throw on `instanceof` and on every property read, and the Error throws when its `message` is read.
 */
export const UNPRINTABLE: readonly { label: string; value: unknown }[] = [
  { label: 'Object.create(null)', value: Object.create(null) },
  { label: '{ toString: null, valueOf: null }', value: { toString: null, valueOf: null } },
  { label: 'an object whose toString throws', value: { toString: fail('toString') } },
  { label: 'an object whose Symbol.toPrimitive throws', value: { [Symbol.toPrimitive]: fail('toPrimitive') } },
  { label: 'a function whose toString throws', value: Object.assign(() => {}, { toString: fail('toString') }) },
  { label: 'a revoked Proxy', value: revocable.proxy },
  {
    label: 'a Proxy that throws on every trap',
    value: new Proxy({}, Object.fromEntries(PROXY_TRAPS.map((trap) => [trap, fail(trap)]))),
  },
  {
    label: 'an Error whose message getter throws',
    value: Object.defineProperty(new Error('hidden'), 'message', { get: fail('message') }),
  },
];
