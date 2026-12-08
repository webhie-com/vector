import { z } from 'zod';
import { APIError, route } from '../../../src';
import {
  createSchema,
  type DefaultGraphQLSchemaContext,
  defineLoaders,
  gqlId,
  graphql,
  type Loaders,
  listOf,
  mutation,
  nullable,
  type ObjectDef,
  object,
  query,
} from '../../../src/graphql';
import type { VectorContext } from '../../../src/types';

export interface FixtureUser {
  id: string;
  name: string;
  email: string;
  friendIds: string[];
}

export interface FixturePublicUser {
  id: string;
  name: string;
  email: string;
}

const FIXTURE_USER_COUNT = 500;

export const fixtureUsers: readonly FixtureUser[] = Array.from({ length: FIXTURE_USER_COUNT }, (_, idx) => {
  const num = idx + 1;
  return {
    id: String(num),
    name: `User ${num}`,
    email: `user${num}@example.com`,
    friendIds: [
      String(((idx + 1) % FIXTURE_USER_COUNT) + 1),
      String(((idx + 2) % FIXTURE_USER_COUNT) + 1),
      String(((idx + 3) % FIXTURE_USER_COUNT) + 1),
    ],
  };
});

export const fixturePublicUsers: readonly FixturePublicUser[] = fixtureUsers.map(({ id, name, email }) => ({
  id,
  name,
  email,
}));

export const fixtureUsersById = new Map<string, FixtureUser>(fixtureUsers.map((u) => [u.id, u]));
const fixturePublicUsersById = new Map<string, FixturePublicUser>(fixturePublicUsers.map((u) => [u.id, u]));

const loaderBatchCalls: string[][] = [];

export const fixtureLoaders = defineLoaders({
  userById: async (ids: readonly string[]) => {
    loaderBatchCalls.push([...ids]);
    return ids.map((id) => fixtureUsersById.get(id) ?? null);
  },
});

export function getGraphQLLoaderBatchCalls(): readonly (readonly string[])[] {
  return loaderBatchCalls;
}

export function resetState(): void {
  loaderBatchCalls.length = 0;
}

type FixtureLoaders = Loaders<typeof fixtureLoaders.defs>;
type FixtureContext = DefaultGraphQLSchemaContext<FixtureLoaders>;

const UserSchema = z.object({
  id: gqlId(z.string()),
  name: z.string(),
  email: z.string(),
  friendIds: z.array(z.string()),
});

const User: ObjectDef<FixtureUser, FixtureContext> = object<typeof UserSchema, FixtureContext>({
  name: 'User',
  schema: UserSchema,
  fields: {
    friendIds: { expose: false },
    friends: {
      schema: { output: listOf(() => User) },
      handler: async ({ parent, ctx }) => {
        if (parent.friendIds.length === 0) {
          return [];
        }
        const loaded = await ctx.loaders.userById.loadMany(parent.friendIds);
        return loaded.filter((friend): friend is FixtureUser => friend !== null);
      },
    },
  },
});

export const fixtureSchema = createSchema<FixtureLoaders, FixtureContext>({
  loaders: fixtureLoaders,
  objects: [User],
  query: {
    hello: query({
      schema: {
        input: z.object({
          name: z.string().nullish(),
        }),
        output: z.string(),
      },
      handler: ({ args }) => `Hello, ${args.name ?? 'world'}!`,
    }),
    user: query({
      schema: {
        input: z.object({
          id: gqlId(z.string()),
        }),
        output: nullable(User),
      },
      handler: ({ args }) => fixtureUsersById.get(args.id) ?? null,
    }),
    users: query({
      schema: {
        input: z.object({
          limit: z.number().int().min(1).max(FIXTURE_USER_COUNT).nullish(),
        }),
        output: listOf(User),
      },
      handler: ({ args }) => {
        const limit = args.limit ?? FIXTURE_USER_COUNT;
        return fixtureUsers.slice(0, limit);
      },
    }),
    notFound: query({
      schema: {
        output: nullable(z.string()),
      },
      handler: () => {
        throw APIError.notFound('User not found');
      },
    }),
  },
  mutation: {
    add: mutation({
      schema: {
        // 32-bit bounds keep the arguments `Int!` (an unbounded integer maps to `Float`).
        input: z.object({
          a: z.int32(),
          b: z.int32(),
        }),
        output: z.number().int(),
      },
      handler: ({ args }) => args.a + args.b,
    }),
  },
});

// C11: `introspection: true` is required for graphql-http serverAudits
// (BF61, 2EA1, 28B9, D6D5, 6A70) which query `__type(name: ...)` when NODE_ENV !== 'development'.
export const graphqlApi = graphql({
  path: '/graphql',
  schema: fixtureSchema,
  explorer: false,
  introspection: true,
});

// REST equivalents for apples-to-apples GraphQL vs REST overhead benchmarking.
export const getRestUser = route(
  {
    method: 'GET',
    path: '/rest/user/:id',
    expose: true,
  },
  (ctx: VectorContext) => {
    const id = ctx.params.id ?? '';
    const user = fixturePublicUsersById.get(id);
    if (!user) {
      throw APIError.notFound('User not found');
    }
    return user;
  }
);

export const getRestUsers = route(
  {
    method: 'GET',
    path: '/rest/users',
    expose: true,
  },
  (ctx: VectorContext) => {
    const rawLimit = ctx.query.limit;
    const limitStr = Array.isArray(rawLimit) ? rawLimit[0] : rawLimit;
    let limit = FIXTURE_USER_COUNT;
    if (limitStr !== undefined) {
      const parsed = Number.parseInt(limitStr, 10);
      if (Number.isInteger(parsed) && parsed >= 1) {
        limit = Math.min(parsed, FIXTURE_USER_COUNT);
      }
    }
    return fixturePublicUsers.slice(0, limit);
  }
);
