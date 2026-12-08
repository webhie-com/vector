// Unit tests for gqlScalar()/gqlId() on schemas that are neither Zod nor ArkType: the tagged value
// carries the scalar name, leaves the original untouched, and otherwise behaves like the original
// (same validation, JSON Schema converters that add `graphqlType`, and for callable schemas the
// same call, construct, prototype, property and descriptor behaviour). Values that cannot carry a
// tag come back unchanged.
import { describe, expect, test } from 'bun:test';
import { GRAPHQL_SCALAR_SYMBOL, gqlId, gqlScalar } from '../../../src/graphql';

type Converter = (options: { target: string }) => unknown;

function standard(jsonSchema?: { input?: Converter; output?: Converter }) {
  return {
    version: 1 as const,
    vendor: 'custom',
    validate: (value: unknown) => (typeof value === 'string' ? { value } : { issues: [{ message: 'not a string' }] }),
    ...(jsonSchema ? { jsonSchema } : {}),
  };
}

const tagOf = (value: unknown) => (value as Record<symbol, unknown>)[GRAPHQL_SCALAR_SYMBOL];

describe('gqlScalar on other Standard Schema implementations', () => {
  test('values that cannot carry a tag come back unchanged', () => {
    for (const value of [null, undefined, 'text', 7, true, 10n]) {
      expect(gqlScalar(value, 'Email')).toBe(value);
    }
  });

  test('an object schema is copied with the tag, and its converters add graphqlType in both directions', () => {
    const original = {
      '~standard': standard({ input: () => ({ type: 'string', format: 'email' }), output: () => ({ type: 'string' }) }),
      extra: 'kept',
    };
    const tagged = gqlScalar(original, 'Email');
    expect(tagged).not.toBe(original);
    expect(tagOf(tagged)).toBe('Email');
    expect(tagOf(original)).toBeUndefined();
    expect(tagged.extra).toBe('kept');
    expect(tagged['~standard'].validate('a')).toEqual({ value: 'a' });
    expect(tagged['~standard'].jsonSchema?.input?.({ target: 'draft-2020-12' })).toEqual({
      type: 'string',
      format: 'email',
      graphqlType: 'Email',
    });
    expect(tagged['~standard'].jsonSchema?.output?.({ target: 'draft-2020-12' })).toEqual({
      type: 'string',
      graphqlType: 'Email',
    });
    // The original's converters are not wrapped.
    expect(original['~standard'].jsonSchema?.output?.({ target: 'draft-2020-12' })).toEqual({ type: 'string' });
  });

  test('converters that return something other than a schema object are passed through', () => {
    const tagged = gqlId({ '~standard': standard({ output: () => true, input: () => ['not', 'an', 'object'] }) });
    expect(tagged['~standard'].jsonSchema?.output?.({ target: 'draft-2020-12' })).toBe(true);
    expect(tagged['~standard'].jsonSchema?.input?.({ target: 'draft-2020-12' })).toEqual(['not', 'an', 'object']);
  });

  test('a schema without JSON Schema converters, or without ~standard at all, still gets the tag', () => {
    const noConverters = { '~standard': standard() };
    const tagged = gqlScalar(noConverters, 'Email');
    expect(tagOf(tagged)).toBe('Email');
    expect(tagged['~standard']).toBe(noConverters['~standard']);

    const bare = Object.create({ inherited: 'yes' }, { own: { value: 1, enumerable: true } }) as {
      own: number;
      inherited: string;
    };
    const taggedBare = gqlScalar(bare, 'Email');
    expect(tagOf(taggedBare)).toBe('Email');
    expect(taggedBare.own).toBe(1);
    expect(taggedBare.inherited).toBe('yes');
    expect(Object.keys(taggedBare)).toEqual(['own']);
  });

  test('a callable schema stays callable, constructible and indistinguishable apart from the tag', () => {
    class Parser {
      constructor(readonly input: string) {}
      static version = 3;
    }
    const callable = Object.assign(
      function parse(this: unknown, value: unknown) {
        return { parsed: value, self: this };
      },
      { '~standard': standard({ output: () => ({ type: 'string' }) }), mode: 'strict' }
    );
    const tagged = gqlScalar(callable, 'Email');

    expect(tagged('x')).toEqual({ parsed: 'x', self: undefined });
    const receiver = { tagged };
    expect(receiver.tagged('y').self).toBe(receiver);
    expect(tagged.mode).toBe('strict');
    expect(tagged.name).toBe('parse');
    expect(tagged.length).toBe(1);
    expect('mode' in tagged).toBe(true);
    expect('missing' in tagged).toBe(false);
    expect(GRAPHQL_SCALAR_SYMBOL in tagged).toBe(true);
    expect(GRAPHQL_SCALAR_SYMBOL in callable).toBe(false);
    expect(Object.getPrototypeOf(tagged)).toBe(Object.getPrototypeOf(callable));
    expect(Object.getOwnPropertyDescriptor(tagged, GRAPHQL_SCALAR_SYMBOL)).toEqual({
      value: 'Email',
      enumerable: false,
      configurable: true,
      writable: false,
    });
    expect(Object.getOwnPropertyDescriptor(tagged, 'mode')?.value).toBe('strict');
    expect(Object.getOwnPropertyDescriptor(tagged, 'missing')).toBeUndefined();
    expect(tagged['~standard'].jsonSchema?.output?.({ target: 'draft-2020-12' })).toEqual({
      type: 'string',
      graphqlType: 'Email',
    });

    const TaggedParser = gqlScalar(Parser, 'Email');
    const instance = new TaggedParser('raw');
    expect(instance).toBeInstanceOf(Parser);
    expect(instance.input).toBe('raw');
    expect(TaggedParser.version).toBe(3);
    class Strict extends TaggedParser {}
    const sub = new Strict('sub');
    expect(sub).toBeInstanceOf(Strict);
    expect(sub).toBeInstanceOf(Parser);
  });
});
