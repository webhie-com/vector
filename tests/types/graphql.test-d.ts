import { type } from 'arktype';
import { expectTypeOf } from 'expect-type';
import { z } from 'zod';
import {
  createSchema,
  defineLoaders,
  type EntityReference,
  type GraphQLResolverContext,
  gqlId,
  gqlScalar,
  type Loaders,
  listOf,
  mutation,
  nullable,
  object,
  query,
  withArgs,
} from '../../src/graphql';
import type { StandardSchemaV1, VectorTypes } from '../../src/types';

interface AppTypes extends VectorTypes {
  auth: { id: string; role: 'admin' | 'member' };
  metadata: { tenant: string };
}

const UserSchema = z.object({
  id: gqlId(z.string()),
  name: z.string(),
  passwordHash: z.string(),
  createdAt: gqlScalar(z.string(), 'DateTime'),
});

const PostSchema = z.object({
  id: gqlId(z.string()),
  title: z.string(),
  authorId: gqlId(z.string()),
});

const appLoaders = defineLoaders({
  userById: async (ids: readonly string[]) =>
    ids.map((id) => ({ id, name: 'Ada', passwordHash: 'secret', createdAt: '2026-01-01T00:00:00Z' })),
  postsByAuthor: async (ids: readonly string[]) => ids.map(() => [{ id: 'p1', title: 'Hello', authorId: 'u1' }]),
});

type AppLoaders = Loaders<typeof appLoaders.defs>;
type AppContext = GraphQLResolverContext<{ db: { readonly name: string } }, AppTypes, AppLoaders>;

// 1. gqlScalar / gqlId preserve exact TS types and chain with optional/nullable in both orders
// @behaviour TYPES-GQL-003
{
  const zId = gqlId(z.string());
  expectTypeOf(zId).toEqualTypeOf<z.ZodString>();

  const zIdOptAfter = gqlId(z.string()).optional();
  const zIdOptBefore = gqlId(z.string().optional());
  expectTypeOf<StandardSchemaV1.InferOutput<typeof zIdOptAfter>>().toEqualTypeOf<string | undefined>();
  expectTypeOf<StandardSchemaV1.InferOutput<typeof zIdOptBefore>>().toEqualTypeOf<string | undefined>();

  const zIdNullAfter = gqlId(z.string()).nullable();
  const zIdNullBefore = gqlId(z.string().nullable());
  expectTypeOf<StandardSchemaV1.InferOutput<typeof zIdNullAfter>>().toEqualTypeOf<string | null>();
  expectTypeOf<StandardSchemaV1.InferOutput<typeof zIdNullBefore>>().toEqualTypeOf<string | null>();

  const zDt = gqlScalar(z.string(), 'DateTime');
  expectTypeOf(zDt).toEqualTypeOf<z.ZodString>();

  const arkId = gqlId(type('string'));
  expectTypeOf<StandardSchemaV1.InferOutput<typeof arkId>>().toEqualTypeOf<string>();

  const arkNullable = gqlId(type('string | null'));
  expectTypeOf<StandardSchemaV1.InferOutput<typeof arkNullable>>().toEqualTypeOf<string | null>();
}

// 2. withArgs infers validated args from Standard Schema
{
  const input = z.object({
    id: gqlId(z.string()),
    limit: z.number().int().default(10),
  });

  const wrapped = withArgs(input, (_parent, args, ctx: AppContext) => {
    expectTypeOf(args).toEqualTypeOf<{ id: string; limit: number }>();
    expectTypeOf(ctx.authUser).toEqualTypeOf<{ id: string; role: 'admin' | 'member' } | true | undefined>();
    expectTypeOf(ctx.loaders).toEqualTypeOf<AppLoaders>();
    return args.id;
  });

  expectTypeOf(wrapped).returns.toEqualTypeOf<string | Promise<string>>();
}

// 3. Standalone object() preserves hidden `{ expose: false }` fields on `parent` and types `resolveReference`
// @behaviour TYPES-GQL-002
{
  const Post = object({
    name: 'Post',
    schema: PostSchema,
  });

  const User = object({
    name: 'User',
    schema: UserSchema,
    fields: {
      passwordHash: { expose: false },
      hasSecret: {
        schema: { output: z.boolean() },
        handler: ({ parent }) => {
          expectTypeOf(parent).toEqualTypeOf<{
            id: string;
            name: string;
            passwordHash: string;
            createdAt: string;
          }>();
          expectTypeOf(parent.passwordHash).toEqualTypeOf<string>();
          return parent.passwordHash.length > 0;
        },
      },
      posts: {
        schema: { output: listOf(Post) },
        handler: ({ parent }) => {
          expectTypeOf(parent.id).toEqualTypeOf<string>();
          return [];
        },
      },
    },
    resolveReference: ({ ref }) => {
      expectTypeOf(ref).toEqualTypeOf<
        EntityReference<{ id: string; name: string; passwordHash: string; createdAt: string }>
      >();
      expectTypeOf(ref.__typename).toEqualTypeOf<string>();
      expectTypeOf(ref.id).toEqualTypeOf<string | undefined>();
      return null;
    },
  });

  expectTypeOf(User.name).toEqualTypeOf<string>();
}

// 4. createSchema<TLoaders, TContext> flows typed `ctx.loaders`, `ctx.authUser`, `args`, `parent`, and `resolveReference`
// @behaviour TYPES-019
{
  const Post = object({
    name: 'Post',
    schema: PostSchema,
  });

  createSchema<AppLoaders, AppContext>({
    loaders: appLoaders,
    objects: [
      Post,
      object({
        name: 'User',
        schema: UserSchema,
        keys: 'id',
        fields: {
          passwordHash: { expose: false },
          auditTag: {
            schema: { output: z.string() },
            handler: ({ parent, ctx }) => {
              // Hidden field remains typed on parent
              expectTypeOf(parent.passwordHash).toEqualTypeOf<string>();
              expectTypeOf(ctx.authUser).toEqualTypeOf<{ id: string; role: 'admin' | 'member' } | true | undefined>();
              expectTypeOf(ctx.loaders).toEqualTypeOf<AppLoaders>();
              expectTypeOf(ctx.db.name).toEqualTypeOf<string>();
              return `${ctx.db.name}:${parent.passwordHash}`;
            },
          },
        },
        resolveReference: ({ ref, ctx }) => {
          expectTypeOf(ref.__typename).toEqualTypeOf<string>();
          expectTypeOf(ref.id).toEqualTypeOf<string | undefined>();
          expectTypeOf(ctx.loaders).toEqualTypeOf<AppLoaders>();
          expectTypeOf(ctx.authUser).toEqualTypeOf<{ id: string; role: 'admin' | 'member' } | true | undefined>();
          return ctx.loaders.userById.load(String(ref.id));
        },
      }),
    ],
    query: {
      user: query({
        schema: {
          input: z.object({ id: gqlId(z.string()), includeDrafts: z.boolean().default(false) }),
          output: nullable(UserSchema),
        },
        handler: ({ args, ctx }) => {
          expectTypeOf(args).toEqualTypeOf<{ id: string; includeDrafts: boolean }>();
          expectTypeOf(ctx.loaders).toEqualTypeOf<AppLoaders>();
          expectTypeOf(ctx.authUser).toEqualTypeOf<{ id: string; role: 'admin' | 'member' } | true | undefined>();
          expectTypeOf(ctx.db.name).toEqualTypeOf<string>();
          return ctx.loaders.userById.load(args.id);
        },
      }),
    },
    mutation: {
      renameUser: mutation({
        schema: {
          input: z.object({ id: gqlId(z.string()), name: z.string().trim() }),
          output: { '200': UserSchema },
        },
        handler: ({ args, ctx }) => {
          expectTypeOf(args).toEqualTypeOf<{ id: string; name: string }>();
          expectTypeOf(ctx.authUser).toEqualTypeOf<{ id: string; role: 'admin' | 'member' } | true | undefined>();
          return { id: args.id, name: args.name, passwordHash: 'x', createdAt: '2026-01-01T00:00:00Z' };
        },
      }),
    },
  });
}

// 5. createSchema<AppLoaders> with 1 type arg types `ctx.loaders` on default GraphQLResolverContext
{
  createSchema<AppLoaders>({
    loaders: appLoaders,
    query: {
      user: query({
        schema: {
          input: z.object({ id: gqlId(z.string()) }),
          output: nullable(UserSchema),
        },
        handler: ({ args, ctx }) => {
          expectTypeOf(args).toEqualTypeOf<{ id: string }>();
          expectTypeOf(ctx.loaders).toEqualTypeOf<AppLoaders>();
          expectTypeOf(ctx.request).toEqualTypeOf<Request>();
          return ctx.loaders.userById.load(args.id);
        },
      }),
    },
  });
}

// 6. `Error` entries reject their `load()`, so `Loaders` drops `Error` types from the resolved value
// @behaviour TYPES-GQL-006
{
  class NotFoundError extends Error {
    readonly code = 404;
  }
  // A row whose `name` and `message` fields make it look like an `Error`.
  interface MessageRow {
    id: string;
    name: string;
    message: string;
  }
  type Row = { id: string; name: string };
  const errorLoaders = defineLoaders({
    rowOrError: async (ids: readonly string[]) => ids.map((id) => (id ? { id, name: id } : new Error('missing'))),
    rowOrNotFound: async (ids: readonly string[]) => ids.map((id) => (id ? { id, name: id } : new NotFoundError())),
    rowOrTypeError: async (ids: readonly string[]): Promise<(Row | TypeError | null)[]> => ids.map(() => null),
    messages: async (ids: readonly string[]): Promise<(MessageRow | Error)[]> =>
      ids.map((id) => ({ id, name: 'Ada', message: 'hello' })),
  }).create();

  expectTypeOf(errorLoaders.rowOrError.load('u1')).toEqualTypeOf<Promise<Row | null>>();
  expectTypeOf(errorLoaders.rowOrError.loadMany(['u1'])).toEqualTypeOf<Promise<(Row | null)[]>>();
  expectTypeOf(errorLoaders.rowOrNotFound.load('u1')).toEqualTypeOf<Promise<Row | null>>();
  expectTypeOf(errorLoaders.rowOrTypeError.load('u1')).toEqualTypeOf<Promise<Row | null>>();
  expectTypeOf(errorLoaders.messages.load('m1')).toEqualTypeOf<Promise<MessageRow | null>>();
}
