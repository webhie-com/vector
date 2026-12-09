// The graphql-http `serverAudits` suite (GraphQL-over-HTTP spec compliance) against a `graphql()`
// endpoint served by a real server started by Vector (docs/graphql.md, "`graphql-http` Compliance":
// 61/61 audits, 0 errors, 0 warnings). It runs on both engines and in development and production.
// Two audits send `{ __type(name: $name) { name } }` with variables, so the production endpoint turns
// introspection on (it is off there by default); everything else keeps the production defaults.
// The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { GraphQLInt, GraphQLNonNull, GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { type AuditResult, serverAudits } from 'graphql-http';
import { graphql } from '../../../src/graphql/index';
import { startApp } from '../../harness';

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      hello: {
        type: GraphQLString,
        args: { name: { type: GraphQLString } },
        resolve: (_root, args: { name?: string | null }) => `Hello, ${args.name ?? 'world'}!`,
      },
    },
  }),
  mutation: new GraphQLObjectType({
    name: 'Mutation',
    fields: {
      add: {
        type: new GraphQLNonNull(GraphQLInt),
        args: { a: { type: new GraphQLNonNull(GraphQLInt) }, b: { type: new GraphQLNonNull(GraphQLInt) } },
        resolve: (_root, args: { a: number; b: number }) => args.a + args.b,
      },
    },
  }),
  subscription: new GraphQLObjectType({
    name: 'Subscription',
    fields: {
      ticks: {
        type: GraphQLInt,
        subscribe: async function* () {
          yield { ticks: 1 };
        },
      },
    },
  }),
});

const MATRIX = [
  { engine: 'compiled plan', compiledExecution: true, mode: 'development', development: true },
  { engine: 'compiled plan', compiledExecution: true, mode: 'production', development: false },
  { engine: 'graphql-js execute()', compiledExecution: false, mode: 'development', development: true },
  { engine: 'graphql-js execute()', compiledExecution: false, mode: 'production', development: false },
] as const;

describe('graphql-http serverAudits', () => {
  // @behaviour GQL-HTTP-007
  test.each(MATRIX)('all 61 audits pass with no warnings ($engine, $mode)', async ({
    compiledExecution,
    development,
  }) => {
    await using app = await startApp({
      routes: [graphql({ schema, compiledExecution, introspection: true })],
      config: { development },
    });

    const audits = serverAudits({ url: `${app.url}/graphql`, fetchFn: fetch });
    const results: AuditResult[] = await Promise.all(audits.map((audit) => audit.fn()));
    const notOk = results
      .filter((result) => result.status !== 'ok')
      .map((result) => `${result.status} ${result.id} ${result.name}: ${'reason' in result ? result.reason : ''}`);

    expect(notOk).toEqual([]);
    expect(results).toHaveLength(61);
  });
});
