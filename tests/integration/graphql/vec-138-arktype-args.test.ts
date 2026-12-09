// VEC-138: ArkType returns a failed validation as `ArkErrors`, an Array subclass that carries the Standard
// Schema `issues`. GraphQL argument validation (`withArgs()` in a raw schema, and `createSchema()` fields with
// `schema.input`, docs/graphql.md "Sync-First Argument Validation") answers `BAD_USER_INPUT` with those issues
// normalized to `{ message, path, code }`, and hands a valid output to the resolver even when it is an array.
// The HTTP side is in tests/integration/http/validation.test.ts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type } from 'arktype';
import { GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { createSchema, graphql, query, withArgs } from '../../../src/graphql/index';
import { startApp, type TestApp } from '../../harness';

/** A non-empty `name` and non-empty `tags`. The output is the tags, so a valid result's value is an array. */
const TagArgs = type({ name: 'string > 0', tags: type('string > 0').array() }).pipe(({ tags }) => tags);

const rawSchema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      tags: {
        type: GraphQLString,
        args: {
          name: { type: new GraphQLNonNull(GraphQLString) },
          tags: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))) },
        },
        resolve: withArgs(TagArgs, (_parent, tags) => tags.join(',')),
      },
    },
  }),
});

const builtSchema = createSchema({
  query: {
    tags: query({ schema: { input: TagArgs, output: type('string') }, handler: ({ args }) => args.join(',') }),
  },
});

type Args = { name: string; tags: readonly string[] };

/** ArkType's own issues for failing `args`, in the documented `extensions.issues` shape `{ message, path, code }`. */
function arktypeIssues(args: Args) {
  const out = TagArgs(args);
  if (!(out instanceof type.errors)) throw new Error(`expected ${JSON.stringify(args)} to fail`);
  return Array.from(out, ({ message, path, code }) => ({ message, path: [...path], code }));
}

interface GraphQLBody {
  data?: { tags: string | null } | null;
  errors?: { message: string; path?: unknown[]; extensions?: Record<string, unknown> }[];
}

describe.each([
  ['withArgs() in a raw schema', rawSchema],
  ['a createSchema() field with schema.input', builtSchema],
])('ArkType arguments: %s', (_label, schema) => {
  let app: TestApp;
  beforeAll(async () => {
    app = await startApp({ routes: [graphql({ schema, explorer: false })], config: { development: false } });
  });
  afterAll(() => app.stop());

  const ask = async (variables: Args): Promise<GraphQLBody> => {
    const res = await app.fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        query: 'query ($name: String!, $tags: [String!]!) { tags(name: $name, tags: $tags) }',
        variables,
      }),
    });
    return (await res.json()) as GraphQLBody;
  };

  // @behaviour GQL-ARGS-001 GQL-SCHEMA-013
  test.each([
    { name: '', tags: ['a'] },
    { name: 'Ada', tags: ['a', ''] },
    { name: '', tags: ['', 'b', ''] },
  ])("a failure answers BAD_USER_INPUT with ArkType's issues: %j", async (args) => {
    const body = await ask(args);
    expect(body.errors).toMatchObject([
      { message: 'Invalid arguments', path: ['tags'], extensions: { code: 'BAD_USER_INPUT' } },
    ]);
    expect(body.errors?.[0]?.extensions?.issues).toEqual(arktypeIssues(args));
  });

  // @behaviour GQL-ARGS-001 GQL-SCHEMA-013
  test('a valid output that is an array reaches the resolver', async () => {
    expect(await ask({ name: 'Ada', tags: ['a', 'b'] })).toEqual({ data: { tags: 'a,b' } });
  });
});
