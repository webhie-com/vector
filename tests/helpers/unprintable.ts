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

/** An Error whose `message` is `message`, which need not be a string. */
const errorWithMessage = (message: unknown) =>
  Object.defineProperty(new Error('hidden'), 'message', { value: message });

/** A Proxy of `target` whose `trap` throws. */
const throwingTrap = (trap: (typeof PROXY_TRAPS)[number], target: object = {}) =>
  new Proxy(target, { [trap]: fail(trap) });

/**
 * Thrown values that `String()` cannot convert (VEC-122) or that throw when read (VEC-148), labelled
 * for test titles. The revoked Proxy and the Proxy that throws on every trap also throw on `instanceof`
 * and on every property read; the Errors throw when their `message` is read, or carry a `message` that
 * is not a string. The last values throw on one kind of read: an Error's `name`, or one Proxy trap.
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
  { label: 'an Error whose message is Object.create(null)', value: errorWithMessage(Object.create(null)) },
  { label: 'an Error whose message is a revoked Proxy', value: errorWithMessage(revocable.proxy) },
  { label: 'an Error whose message is a Symbol', value: errorWithMessage(Symbol('message')) },
  {
    label: 'an Error whose name getter throws',
    value: Object.defineProperty(new Error('hidden'), 'name', { get: fail('name') }),
  },
  { label: 'a Proxy whose get trap throws', value: throwingTrap('get') },
  { label: 'a Proxy whose getPrototypeOf trap throws', value: throwingTrap('getPrototypeOf') },
  { label: 'a Proxy whose has trap throws', value: throwingTrap('has') },
  { label: 'an Error behind a Proxy whose get trap throws', value: throwingTrap('get', new Error('hidden')) },
];
