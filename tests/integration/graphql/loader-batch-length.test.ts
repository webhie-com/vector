// Regression tests for VEC-96 (audit GQLX-3), driven through a real server started by Vector.
// Before the fix, `defineLoaders` matched batch results to keys by position whatever their number,
// so a batch that left out a missing row, as `SELECT ... WHERE id IN (...)` does, gave the post by
// "u2" (no row) the author "u3". Documented contract (docs/graphql.md:685-686, "Loaders and
// Caching"): a batch function resolves to one entry per key, in key order. With more or fewer
// entries, every load of the batch rejects with an `Error` naming the loader and both lengths, which
// masking turns into `Unexpected error.` (`INTERNAL_SERVER_ERROR`); an `Error` entry rejects only its
// own key. The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  createSchema,
  type DefaultGraphQLSchemaContext,
  defineLoaders,
  gqlId,
  graphql,
  type Loaders,
  listOf,
  nullable,
  object,
  query,
} from '../../../src/graphql/index';
import { startApp } from '../../harness';

interface UserRow {
  id: string;
  name: string;
}

/** There is no row for `u2`. */
const USERS: readonly UserRow[] = [
  { id: 'u1', name: 'Ada' },
  { id: 'u3', name: 'Cara' },
];
const POSTS = [
  { id: 'p1', authorId: 'u1' },
  { id: 'p2', authorId: 'u2' },
  { id: 'p3', authorId: 'u3' },
];

/** Like `SELECT id, name FROM users WHERE id IN (...)`: no row for an unknown id. */
const selectUsersWhereIdIn = async (ids: readonly string[]): Promise<UserRow[]> =>
  USERS.filter((user) => ids.includes(user.id));

const loaders = defineLoaders({
  /** The rows as the query returns them: 2 rows for 3 keys. */
  usersWhereIdIn: (ids: readonly string[]) => selectUsersWhereIdIn(ids),
  /** One entry per key, plus one row too many. */
  usersPlusOne: async (ids: readonly string[]): Promise<(UserRow | null)[]> => [
    ...ids.map((id) => USERS.find((user) => user.id === id) ?? null),
    { id: 'u9', name: 'Extra' },
  ],
  /** Rows mapped back to key order, with an `Error` for a missing row. */
  usersOrError: async (ids: readonly string[]) => {
    const byId = new Map((await selectUsersWhereIdIn(ids)).map((row) => [row.id, row]));
    return ids.map((id) => byId.get(id) ?? new Error(`User ${id} not found`));
  },
});

type AppContext = DefaultGraphQLSchemaContext<Loaders<typeof loaders.defs>>;

const UserSchema = z.object({ id: gqlId(z.string()), name: z.string() });
const PostSchema = z.object({ id: gqlId(z.string()), authorId: z.string() });

const User = object<typeof UserSchema, AppContext>({ name: 'User', schema: UserSchema });

const Post = object<typeof PostSchema, AppContext>({
  name: 'Post',
  schema: PostSchema,
  fields: {
    authorId: { expose: false },
    author: {
      schema: { output: nullable(User) },
      handler: ({ parent, ctx }) => ctx.loaders.usersWhereIdIn.load(parent.authorId),
    },
    authorPlusOne: {
      schema: { output: nullable(User) },
      handler: ({ parent, ctx }) => ctx.loaders.usersPlusOne.load(parent.authorId),
    },
    authorOrError: {
      schema: { output: nullable(User) },
      handler: ({ parent, ctx }) => ctx.loaders.usersOrError.load(parent.authorId),
    },
  },
});

const schema = createSchema<Loaders<typeof loaders.defs>, AppContext>({
  loaders,
  objects: [User, Post],
  query: {
    posts: query({ schema: { output: listOf(Post) }, handler: () => POSTS }),
  },
});

interface GraphQLBody {
  data?: { posts: Record<string, unknown>[] } | null;
  errors?: { message: string; path?: (string | number)[]; extensions?: Record<string, unknown> }[];
}

type Mode = 'production' | 'development';
const MATRIX = [
  { engine: 'compiled executor', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
].flatMap((engine) => (['production', 'development'] as const).map((mode: Mode) => ({ ...engine, mode })));

async function postsQuery(compiledExecution: boolean, mode: Mode, field: string) {
  await using app = await startApp({
    routes: [graphql({ schema, compiledExecution, explorer: false })],
    config: { development: mode === 'development' },
  });
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
    body: JSON.stringify({ query: `{ posts { id ${field} { id name } } }` }),
  });
  const text = await res.text();
  const body = JSON.parse(text) as GraphQLBody;
  // Errors sorted by post index (`['posts', index, field]`), since they need not arrive in list order.
  const errors = (body.errors ?? [])
    .map(({ message, path, extensions }) => ({ message, path, code: extensions?.code }))
    .sort((a, b) => Number(a.path?.[1]) - Number(b.path?.[1]));
  const errorLogs = app.logs.filter(({ level }) => level === 'error').map((entry) => entry.text);
  return { status: res.status, text, data: body.data, errors, errorLogs };
}

describe.each(MATRIX)('defineLoaders batch results through a resolver ($engine, $mode)', ({
  compiledExecution,
  mode,
}) => {
  /** Asserts the message a load rejected for a length mismatch reaches the client with. */
  const expectMismatchMessage = (message: string, loader: string, results: number, keys: number) => {
    if (mode === 'production') {
      expect(message).toBe('Unexpected error.');
      return;
    }
    expect(message).toContain(loader);
    expect(message).toMatch(new RegExp(`\\b${results}\\b`));
    expect(message).toMatch(new RegExp(`\\b${keys}\\b`));
  };

  // @behaviour GQL-LOADER-009
  test("a batch with fewer rows than keys fails every post's author, and no post gets another post's author", async () => {
    const { status, text, data, errors, errorLogs } = await postsQuery(compiledExecution, mode, 'author');

    expect(status).toBe(200);
    expect(data).toEqual({ posts: POSTS.map(({ id }) => ({ id, author: null })) });
    expect(text).not.toContain('Ada');
    expect(text).not.toContain('Cara');
    expect(errors.map(({ path, code }) => ({ path, code }))).toEqual(
      [0, 1, 2].map((index) => ({ path: ['posts', index, 'author'], code: 'INTERNAL_SERVER_ERROR' }))
    );
    for (const { message } of errors) {
      expectMismatchMessage(message, 'usersWhereIdIn', 2, 3);
    }
    // The original error is logged server-side, naming the loader.
    expect(errorLogs.some((line) => line.includes('usersWhereIdIn'))).toBe(true);
  });

  // @behaviour GQL-LOADER-009
  test("a batch with more results than keys fails every post's author", async () => {
    const { status, text, data, errors } = await postsQuery(compiledExecution, mode, 'authorPlusOne');

    expect(status).toBe(200);
    expect(data).toEqual({ posts: POSTS.map(({ id }) => ({ id, authorPlusOne: null })) });
    expect(text).not.toContain('Extra');
    expect(errors.map(({ path, code }) => ({ path, code }))).toEqual(
      [0, 1, 2].map((index) => ({ path: ['posts', index, 'authorPlusOne'], code: 'INTERNAL_SERVER_ERROR' }))
    );
    for (const { message } of errors) {
      expectMismatchMessage(message, 'usersPlusOne', 4, 3);
    }
  });

  // @behaviour GQL-LOADER-010
  test("an Error entry fails only its own post's author", async () => {
    const { status, data, errors } = await postsQuery(compiledExecution, mode, 'authorOrError');

    expect(status).toBe(200);
    expect(data).toEqual({
      posts: [
        { id: 'p1', authorOrError: { id: 'u1', name: 'Ada' } },
        { id: 'p2', authorOrError: null },
        { id: 'p3', authorOrError: { id: 'u3', name: 'Cara' } },
      ],
    });
    expect(errors).toEqual([
      {
        message: mode === 'production' ? 'Unexpected error.' : 'User u2 not found',
        path: ['posts', 1, 'authorOrError'],
        code: 'INTERNAL_SERVER_ERROR',
      },
    ]);
  });
});
