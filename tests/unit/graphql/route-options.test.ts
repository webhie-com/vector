// Unit tests for the `graphql()` route group defaults and the injected `graphql` module, served
// through a real VectorRouter's native routes.
import { describe, expect, it, spyOn } from 'bun:test';
import { z } from 'zod';
import { registerStaticRoutes } from '../../../src/core/static-routes';
import {
  createSchema,
  defineLoaders,
  graphql,
  query,
  requireGraphqlPeer,
  resolveSchemaLoaderDefs,
} from '../../../src/graphql';
import { isRouteGroup } from '../../../src/types';
import { makeRouter } from '../../helpers/router';

const gql = requireGraphqlPeer();
const schema = new gql.GraphQLSchema({
  query: new gql.GraphQLObjectType({
    name: 'Query',
    fields: { hello: { type: gql.GraphQLString, resolve: () => 'world' } },
  }),
});

type NativeHandler = (request: Request) => Response | Promise<Response>;
function serve(group: object) {
  const { router } = makeRouter();
  registerStaticRoutes(router, [group as never]);
  return router.getNativeRoutes({ corsEnabled: false }) as Record<string, Record<string, NativeHandler>>;
}

describe('graphql() route group', () => {
  // @behaviour GQL-ROUTE-001
  it('with only a schema, is a frozen route group serving GET and POST on /graphql', async () => {
    const group = graphql({ schema });
    expect(isRouteGroup(group)).toBe(true);
    expect(Object.isFrozen(group)).toBe(true);
    const entries = group.routes.map((route) => `${route.entry.method} ${route.entry.path}`);
    expect(entries).toContain('GET /graphql');
    expect(entries).toContain('POST /graphql');

    const native = serve(group);
    const get = await native['/graphql']?.GET?.(new Request('http://localhost/graphql?query=%7Bhello%7D'));
    expect(await get?.json()).toEqual({ data: { hello: 'world' } });
    const post = await native['/graphql']?.POST?.(
      new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ hello }' }),
      })
    );
    expect(await post?.json()).toEqual({ data: { hello: 'world' } });
  });

  // @behaviour GQL-ROUTE-029
  it('runs parse, validate and execute through the injected graphql module', async () => {
    const calls: string[] = [];
    const injected = {
      ...gql,
      parse: ((...args: Parameters<typeof gql.parse>) => {
        calls.push('parse');
        return gql.parse(...args);
      }) as typeof gql.parse,
      validate: ((...args: Parameters<typeof gql.validate>) => {
        calls.push('validate');
        return gql.validate(...args);
      }) as typeof gql.validate,
      execute: ((...args: Parameters<typeof gql.execute>) => {
        calls.push('execute');
        return gql.execute(...args);
      }) as typeof gql.execute,
    };
    // compiledExecution: false, so execution also goes through the module's execute().
    const native = serve(graphql({ schema, graphql: injected, compiledExecution: false, explorer: false }));
    const response = await native['/graphql']?.GET?.(new Request('http://localhost/graphql?query=%7Bhello%7D'));
    expect(await response?.json()).toEqual({ data: { hello: 'world' } });
    expect(calls).toEqual(['parse', 'validate', 'execute']);
  });

  // @behaviour GQL-ROUTE-029
  it("sends the extensions of the injected execute()'s result, with data, with data and errors, or with errors only", async () => {
    const failing = new gql.GraphQLSchema({
      query: new gql.GraphQLObjectType({
        name: 'Query',
        fields: {
          a: { type: gql.GraphQLString, resolve: () => 'x' },
          b: {
            type: new gql.GraphQLNonNull(gql.GraphQLString),
            resolve: () => {
              throw new Error('boom');
            },
          },
        },
      }),
    });
    const extensions = { tracing: { version: 1 } };
    const injected = {
      ...gql,
      execute: ((args: Parameters<typeof gql.execute>[0]) => {
        // A wrapper may also answer without executing (no `data` key), like a pre-execution error.
        if (args.operationName === 'Refused') {
          return { errors: [new gql.GraphQLError('refused by the wrapper')], extensions };
        }
        return Promise.resolve(gql.execute(args)).then((result) => ({ ...result, extensions }));
      }) as typeof gql.execute,
    };
    const native = serve(graphql({ schema: failing, graphql: injected, compiledExecution: false, explorer: false }));
    // The handler logs the resolver error; the response is what is checked.
    const quiet = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ask = async (query: string, operationName?: string) => {
        const response = await native['/graphql']?.POST?.(
          new Request('http://localhost/graphql', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query, operationName }),
          })
        );
        return (await response?.json()) as { data?: unknown; errors?: { message: string }[]; extensions?: unknown };
      };

      expect(await ask('{ a }')).toEqual({ data: { a: 'x' }, extensions });
      const partial = await ask('{ a b }');
      expect(partial).toMatchObject({ data: null, extensions });
      expect(partial.errors).toHaveLength(1);
      const refused = await ask('query Refused { a }', 'Refused');
      expect(refused).toEqual({ errors: [expect.objectContaining({ message: 'refused by the wrapper' })], extensions });
      expect('data' in refused).toBe(false);
    } finally {
      quiet.mockRestore();
    }
  });

  // @behaviour GQL-ROUTE-029
  it("sends an injected execute()'s result that has neither data nor errors as it is", async () => {
    const injected = {
      ...gql,
      execute: (() => ({ extensions: { skipped: true } })) as unknown as typeof gql.execute,
    };
    const native = serve(graphql({ schema, graphql: injected, compiledExecution: false, explorer: false }));
    const response = await native['/graphql']?.POST?.(
      new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ query: '{ hello }' }),
      })
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ extensions: { skipped: true } });
  });

  // @behaviour GQL-ROUTE-010
  it('prefers explicitly passed loaders over the ones createSchema({ loaders }) attached', async () => {
    const batches: string[] = [];
    const loaderSet = (tag: string) =>
      defineLoaders({
        label: async (keys: readonly string[]) => {
          batches.push(tag);
          return keys.map((key) => `${tag}:${key}`);
        },
      });
    const attached = loaderSet('attached');
    const explicit = loaderSet('explicit');
    const withLoaders = createSchema({
      loaders: attached,
      query: {
        label: query({
          schema: { output: z.string().nullable() },
          handler: ({ ctx }) =>
            (ctx.loaders as { label: { load(key: string): Promise<string | null> } }).label.load('k'),
        }),
      },
    });
    expect(resolveSchemaLoaderDefs(withLoaders)).toBe(attached);
    expect(resolveSchemaLoaderDefs(withLoaders, explicit)).toBe(explicit);

    const ask = (group: object) =>
      serve(group)['/graphql']?.GET?.(new Request('http://localhost/graphql?query=%7Blabel%7D'));
    expect(await (await ask(graphql({ schema: withLoaders, explorer: false })))?.json()).toEqual({
      data: { label: 'attached:k' },
    });
    expect(await (await ask(graphql({ schema: withLoaders, loaders: explicit, explorer: false })))?.json()).toEqual({
      data: { label: 'explicit:k' },
    });
    expect(batches).toEqual(['attached', 'explicit']);
  });
});
