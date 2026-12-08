// Unit tests for the GraphQL limit options, adding the input classes limits.test.ts leaves out:
// each off switch on its own (maxCost included), `bodyBytes` values of the wrong type or sign and
// fractional ones, and `noIntrospectionRule` under aliases and fragments. The defaults and the
// shared cases are checked there.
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
  test.each([false, -0, -0.5, Number.MIN_SAFE_INTEGER, '1000', null])('rejects %p at handler creation', (bodyBytes) => {
    const limits = { bodyBytes } as unknown as GraphQLLimits;
    expect(() => resolveGraphQLLimits(limits)).toThrow(ConfigurationError);
    expect(() => createGraphQLHandler({ schema, limits })).toThrow(
      'GraphQL limits.bodyBytes must be a positive finite number'
    );
  });

  // @behaviour GQL-LIMIT-007
  test('accepts any positive finite number, fractions included', () => {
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
