/** Thrown values `String()` cannot convert (VEC-122), labelled for test titles. */
export const UNPRINTABLE: readonly { label: string; value: unknown }[] = [
  { label: 'Object.create(null)', value: Object.create(null) },
  { label: '{ toString: null, valueOf: null }', value: { toString: null, valueOf: null } },
  {
    label: 'an object whose toString throws',
    value: {
      toString() {
        throw new Error('toString failed');
      },
    },
  },
  {
    label: 'an object whose Symbol.toPrimitive throws',
    value: {
      [Symbol.toPrimitive]() {
        throw new Error('toPrimitive failed');
      },
    },
  },
  {
    label: 'a function whose toString throws',
    value: Object.assign(() => {}, {
      toString() {
        throw new Error('toString failed');
      },
    }),
  },
];
