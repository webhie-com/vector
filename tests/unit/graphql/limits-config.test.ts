// Unit tests for the GraphQL limit options: `resolveGraphQLLimits` defaults and the off switches,
// `bodyBytes` validation at handler creation, and the standalone `noIntrospectionRule`.
import { describe, expect, test } from 'bun:test';
import { ConfigurationError } from '../../../src/errors';
import {
  createGraphQLHandler,
  type GraphQLLimits,
  noIntrospectionRule,
  requireGraphqlPeer,
  resolveGraphQLLimits,
} from '../../../src/graphql';

const gql = requireGraphqlPeer();
const schema = gql.buildSchema('type Query { hello: String }');

describe('resolveGraphQLLimits', () => {
  // @behaviour GQL-LIMIT-009
  test('returns the documented defaults', () => {
    expect(resolveGraphQLLimits()).toEqual({
      depth: 12,
      tokens: 5000,
      aliases: 30,
      directives: 50,
      selections: 1000,
      bodyBytes: 1_000_000,
      executionMs: undefined,
      maxCost: 10_000,
      defaultListSize: 10,
    });
    expect(resolveGraphQLLimits({})).toEqual(resolveGraphQLLimits());
  });

  // @behaviour GQL-LIMIT-009
  test.each([
    'depth',
    'tokens',
    'aliases',
    'directives',
    'selections',
    'maxCost',
    'executionMs',
  ] as const)('false or 0 turns %s off and leaves the other limits at their defaults', (name) => {
    const defaults = resolveGraphQLLimits();
    const off = name === 'executionMs' ? undefined : false;
    for (const value of [false, 0] as const) {
      expect(resolveGraphQLLimits({ [name]: value } as GraphQLLimits)).toEqual({ ...defaults, [name]: off });
    }
  });
});

describe('limits.bodyBytes', () => {
  // @behaviour GQL-LIMIT-007
  test.each([
    false,
    0,
    -1,
    -0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '1000',
    null,
  ])('rejects %p at handler creation', (bodyBytes) => {
    const limits = { bodyBytes } as unknown as GraphQLLimits;
    expect(() => resolveGraphQLLimits(limits)).toThrow(ConfigurationError);
    expect(() => createGraphQLHandler({ schema, limits })).toThrow(
      'GraphQL limits.bodyBytes must be a positive finite number'
    );
  });

  // @behaviour GQL-LIMIT-007
  test('accepts any positive finite number', () => {
    for (const bodyBytes of [1, 0.5, 64, 1_000_000, Number.MAX_SAFE_INTEGER]) {
      expect(resolveGraphQLLimits({ bodyBytes }).bodyBytes).toBe(bodyBytes);
      expect(typeof createGraphQLHandler({ schema, limits: { bodyBytes } })).toBe('function');
    }
  });
});

describe('noIntrospectionRule', () => {
  const codes = (source: string) =>
    gql.validate(schema, gql.parse(source), [noIntrospectionRule]).map((error) => error.extensions?.code);

  // @behaviour GQL-LIMIT-013
  test('rejects __schema and __type anywhere and allows __typename', () => {
    expect(codes('{ __schema { queryType { name } } }')).toEqual(['INTROSPECTION_DISABLED']);
    expect(codes('{ __type(name: "Query") { name } }')).toEqual(['INTROSPECTION_DISABLED']);
    expect(codes('{ hello s: __schema { types { name } } t: __type(name: "Query") { name } }')).toEqual([
      'INTROSPECTION_DISABLED',
      'INTROSPECTION_DISABLED',
    ]);
    expect(codes('query Q { ...F } fragment F on Query { __type(name: "Query") { name } }')).toEqual([
      'INTROSPECTION_DISABLED',
    ]);
    expect(codes('{ __typename }')).toEqual([]);
    expect(codes('{ hello __typename }')).toEqual([]);
  });
});
