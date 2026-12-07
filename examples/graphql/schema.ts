import { z } from 'zod';
// In your own app, import from 'vector-framework/graphql'.
import {
  createSchema,
  type DefaultGraphQLSchemaContext,
  gqlId,
  listOf,
  mutation,
  nullable,
  object,
  query,
} from '../../src/graphql';
import { type ExampleLoaders, exampleLoaders, upsertExampleUser } from './loaders';

type ExampleContext = DefaultGraphQLSchemaContext<ExampleLoaders>;

interface ExamplePostRecord {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly authorId: string;
}

const postsStore: ExamplePostRecord[] = [
  {
    id: 'p1',
    title: 'Analytical Engines',
    body: 'Notes on code-first GraphQL schemas with Standard Schema validation.',
    authorId: 'u1',
  },
  {
    id: 'p2',
    title: 'Compilers & Loaders',
    body: 'Eliminating N+1 queries with request-scoped defineLoaders batching.',
    authorId: 'u2',
  },
];

const UserSchema = z.object({
  id: gqlId(z.string()),
  name: z.string(),
  email: z.string(),
  passwordHash: z.string(),
});

const PostSchema = z.object({
  id: gqlId(z.string()),
  title: z.string(),
  body: z.string(),
  authorId: z.string(),
});

export const User = object<typeof UserSchema, ExampleContext>({
  name: 'User',
  description: 'A registered author. Sensitive fields like passwordHash stay typed on parent but are hidden from SDL.',
  schema: UserSchema,
  fields: {
    passwordHash: { expose: false },
  },
});

export const Post = object<typeof PostSchema, ExampleContext>({
  name: 'Post',
  description: 'A published post with a batched relational author field.',
  schema: PostSchema,
  fields: {
    authorId: { expose: false },
    author: {
      description: 'Post author resolved via request-scoped ctx.loaders.userById.',
      schema: { output: User },
      handler: async ({ parent, ctx }) => {
        const author = await ctx.loaders.userById.load(parent.authorId);
        if (!author) {
          throw new Error(`Author "${parent.authorId}" not found`);
        }
        return author;
      },
    },
  },
});

const HelloInput = z.object({
  name: z.string().trim().min(1).max(60).optional(),
});

const PostByIdInput = z.object({
  id: gqlId(z.string().min(1)),
});

const CreatePostInput = z.object({
  title: z.string().trim().min(3).max(120),
  body: z.string().trim().min(1).max(2000),
});

function resolveAuthenticatedAuthor(authUser: unknown) {
  const record = authUser !== null && typeof authUser === 'object' ? (authUser as Record<string, unknown>) : null;
  const id = typeof record?.id === 'string' && record.id.length > 0 ? record.id : 'u1';
  const email = typeof record?.email === 'string' && record.email.length > 0 ? record.email : `${id}@example.com`;
  const name = typeof record?.name === 'string' && record.name.length > 0 ? record.name : email.split('@')[0] || id;
  return upsertExampleUser({
    id,
    name,
    email,
    passwordHash: 'scrypt$session-user',
  });
}

export const schema = createSchema<ExampleLoaders, ExampleContext>({
  loaders: exampleLoaders,
  objects: [User, Post],
  query: {
    hello: query({
      description: 'Returns a friendly greeting.',
      schema: {
        input: HelloInput,
        output: z.string(),
      },
      handler: ({ args }) => `Hello, ${args.name ?? 'Vector'}!`,
    }),
    posts: query({
      description: 'Lists all published posts.',
      schema: {
        output: listOf(Post),
      },
      handler: () => postsStore,
    }),
    post: query({
      description: 'Fetches a single post by ID.',
      schema: {
        input: PostByIdInput,
        output: nullable(Post),
      },
      handler: ({ args }) => postsStore.find((item) => item.id === args.id) ?? null,
    }),
    me: query({
      description: 'Returns the currently authenticated user, or null when unauthenticated.',
      schema: {
        output: nullable(User),
      },
      handler: async ({ ctx }) => {
        if (!ctx.authUser) {
          return null;
        }
        const record = ctx.authUser as Record<string, unknown>;
        if (typeof record.id === 'string') {
          const existing = await ctx.loaders.userById.load(record.id);
          if (existing) {
            return existing;
          }
        }
        return resolveAuthenticatedAuthor(ctx.authUser);
      },
    }),
  },
  mutation: {
    createPost: mutation({
      description: 'Creates a new post. Requires authentication (runs before input validation).',
      auth: true,
      schema: {
        input: CreatePostInput,
        output: Post,
      },
      handler: ({ args, ctx }) => {
        const author = resolveAuthenticatedAuthor(ctx.authUser);
        const created: ExamplePostRecord = {
          id: `p${postsStore.length + 1}`,
          title: args.title,
          body: args.body,
          authorId: author.id,
        };
        postsStore.push(created);
        return created;
      },
    }),
  },
});
