import { GraphQLNonNull, GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { z } from 'zod';
import { createSchema, graphql, mutation, query } from '../../../src/graphql';

export const publicSchema = createSchema({
  query: {
    ping: query({
      schema: { output: z.string() },
      handler: () => 'pong',
    }),
    secretNote: query({
      auth: true,
      schema: { output: z.string() },
      handler: ({ ctx }) => {
        const user = ctx.authUser as { id?: string } | undefined;
        return `top-secret:${user?.id ?? 'unknown'}`;
      },
    }),
    boom: query({
      schema: { output: z.string() },
      handler: () => {
        throw new Error('public secret failure');
      },
    }),
  },
  mutation: {
    echo: mutation({
      schema: {
        input: z.object({
          message: z.string().min(2, 'Message must be at least 2 characters'),
        }),
        output: z.string(),
      },
      handler: ({ args }) => `echo:${args.message}`,
    }),
  },
});

export const publicApi = graphql({
  path: '/graphql-public',
  schema: publicSchema,
  auth: false,
  introspection: 'development',
  maskErrors: 'development',
  explorer: 'development',
});

export const rawSchema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      rawHello: {
        type: new GraphQLNonNull(GraphQLString),
        args: {
          name: { type: GraphQLString },
        },
        resolve: (_parent, args: { name?: unknown }) =>
          `raw:${typeof args.name === 'string' && args.name.length > 0 ? args.name : 'world'}`,
      },
      rawRealm: {
        type: new GraphQLNonNull(GraphQLString),
        resolve: () => 'raw-graphql-schema-ok',
      },
    },
  }),
});

export const rawApi = graphql({
  path: '/graphql-raw',
  schema: rawSchema,
  auth: false,
  introspection: 'development',
  maskErrors: 'development',
  explorer: 'development',
});

const hiddenSchema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      status: {
        type: new GraphQLNonNull(GraphQLString),
        resolve: () => 'hidden-ok',
      },
    },
  }),
});

export const hiddenApi = graphql({
  path: '/graphql-hidden',
  schema: hiddenSchema,
  auth: false,
  openapi: false,
  explorer: false,
});
