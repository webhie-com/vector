import { z } from 'zod';
import {
  createSchema,
  defineLoaders,
  gqlId,
  graphql,
  listOf,
  mutation,
  nullable,
  type ObjectDef,
  object,
  query,
} from '../../../src/graphql';

export interface FixtureUser {
  readonly id: string;
  readonly name: string;
}

export interface FixturePost {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly authorId: string;
}

const INITIAL_USERS: readonly FixtureUser[] = [
  { id: 'u1', name: 'Alice' },
  { id: 'u2', name: 'Bob' },
];

const INITIAL_POSTS: readonly FixturePost[] = [
  { id: 'p1', title: 'First Post', body: 'Hello from Vector GraphQL', authorId: 'u1' },
  { id: 'p2', title: 'Second Post', body: 'Federation v2 subgraphs', authorId: 'u2' },
  { id: 'p3', title: 'Third Post', body: 'Request-scoped defineLoaders', authorId: 'u1' },
];

const usersById = new Map<string, FixtureUser>();
const postsById = new Map<string, FixturePost>();
let nextPostSeq = 4;

export interface LoaderBatchLog {
  userById: Array<readonly string[]>;
  postById: Array<readonly string[]>;
  postsByAuthorId: Array<readonly string[]>;
}

const loaderBatches: LoaderBatchLog = {
  userById: [],
  postById: [],
  postsByAuthorId: [],
};

export function resetGraphQLFixtureState(): void {
  usersById.clear();
  for (const user of INITIAL_USERS) {
    usersById.set(user.id, { ...user });
  }
  postsById.clear();
  for (const post of INITIAL_POSTS) {
    postsById.set(post.id, { ...post });
  }
  nextPostSeq = INITIAL_POSTS.length + 1;
  loaderBatches.userById = [];
  loaderBatches.postById = [];
  loaderBatches.postsByAuthorId = [];
}

export function getLoaderBatchLog(): LoaderBatchLog {
  return {
    userById: loaderBatches.userById.map((batch) => [...batch]),
    postById: loaderBatches.postById.map((batch) => [...batch]),
    postsByAuthorId: loaderBatches.postsByAuthorId.map((batch) => [...batch]),
  };
}

resetGraphQLFixtureState();

export const loaders = defineLoaders({
  userById: async (ids: readonly string[]) => {
    loaderBatches.userById.push([...ids]);
    // Brief async yield so concurrent HTTP requests genuinely overlap and prove cache isolation.
    await Bun.sleep(10);
    return ids.map((id) => usersById.get(id) ?? null);
  },
  postById: async (ids: readonly string[]) => {
    loaderBatches.postById.push([...ids]);
    await Promise.resolve();
    return ids.map((id) => postsById.get(id) ?? null);
  },
  postsByAuthorId: async (authorIds: readonly string[]) => {
    loaderBatches.postsByAuthorId.push([...authorIds]);
    await Promise.resolve();
    const allPosts = Array.from(postsById.values());
    return authorIds.map((authorId) => allPosts.filter((post) => post.authorId === authorId));
  },
});

type FixtureLoaders = ReturnType<typeof loaders.create>;

const PostSchema = z.object({
  id: gqlId(z.string()),
  title: z.string(),
  body: z.string(),
  authorId: gqlId(z.string()),
});

const LoaderStatsSchema = z.object({
  userBatches: z.number().int(),
  postBatches: z.number().int(),
  postsByAuthorBatches: z.number().int(),
  lastUserBatch: z.array(z.string()),
  lastPostBatch: z.array(z.string()),
  lastPostsByAuthorBatch: z.array(z.string()),
});

const Post: ObjectDef<FixturePost> = object({
  name: 'Post',
  keys: 'id',
  schema: PostSchema,
  resolveReference: ({ ref, ctx }) => (ctx.loaders as FixtureLoaders).postById.load(String(ref.id)),
  fields: {
    author: {
      schema: { output: nullable((): ObjectDef<Record<string, unknown>> => User) },
      handler: ({ parent, ctx }) => (ctx.loaders as FixtureLoaders).userById.load(parent.authorId),
    },
  },
});

const User: ObjectDef<Record<string, unknown>> = object({
  name: 'User',
  external: true,
  keys: 'id',
  externalFields: ['id'],
  fieldTypes: { id: 'ID' },
  fields: {
    name: {
      schema: { output: z.string() },
      handler: async ({ parent, ctx }) => {
        if (typeof parent.name === 'string') {
          return parent.name;
        }
        const loaded = await (ctx.loaders as FixtureLoaders).userById.load(String(parent.id));
        return loaded?.name ?? 'Unknown';
      },
    },
    posts: {
      schema: { output: listOf(Post) },
      handler: async ({ parent, ctx }) =>
        (await (ctx.loaders as FixtureLoaders).postsByAuthorId.load(String(parent.id))) ?? [],
    },
  },
});

const CreatePostInput = z.object({
  title: z.string().min(3, 'Title must be at least 3 characters'),
  body: z.string().min(1, 'Body is required'),
  authorId: gqlId(z.string()).min(1, 'Author ID is required'),
});

export const schema = createSchema({
  federation: true,
  loaders,
  objects: [User, Post],
  query: {
    me: query({
      schema: { output: z.string() },
      handler: ({ ctx }) => {
        const user = ctx.authUser as { id?: string } | undefined;
        return user?.id ?? 'anonymous';
      },
    }),
    post: query({
      schema: {
        input: z.object({ id: gqlId(z.string()) }),
        output: nullable(Post),
      },
      handler: ({ args, ctx }) => (ctx.loaders as FixtureLoaders).postById.load(args.id),
    }),
    posts: query({
      schema: { output: listOf(Post) },
      handler: () => Array.from(postsById.values()),
    }),
    slow: query({
      schema: { output: z.string() },
      handler: async () => {
        await Bun.sleep(300);
        return 'slow-complete';
      },
    }),
    boom: query({
      schema: { output: z.string() },
      handler: () => {
        throw new Error('db secret failure');
      },
    }),
    loaderStats: query({
      schema: { output: LoaderStatsSchema },
      handler: () => ({
        userBatches: loaderBatches.userById.length,
        postBatches: loaderBatches.postById.length,
        postsByAuthorBatches: loaderBatches.postsByAuthorId.length,
        lastUserBatch: [...(loaderBatches.userById[loaderBatches.userById.length - 1] ?? [])],
        lastPostBatch: [...(loaderBatches.postById[loaderBatches.postById.length - 1] ?? [])],
        lastPostsByAuthorBatch: [...(loaderBatches.postsByAuthorId[loaderBatches.postsByAuthorId.length - 1] ?? [])],
      }),
    }),
  },
  mutation: {
    createPost: mutation({
      schema: {
        input: CreatePostInput,
        output: Post,
      },
      handler: ({ args }) => {
        const id = `p${nextPostSeq}`;
        nextPostSeq += 1;
        const created: FixturePost = {
          id,
          title: args.title,
          body: args.body,
          authorId: args.authorId,
        };
        postsById.set(id, created);
        return created;
      },
    }),
  },
});

export const api = graphql({
  path: '/graphql',
  schema,
  auth: true,
  explorer: {
    path: '/graphql/explorer',
    auth: false,
  },
});
