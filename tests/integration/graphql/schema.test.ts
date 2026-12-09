// Code-first schemas (`createSchema()`, `object()`, `query()`, `mutation()`) served by a real server,
// on both engines. Written from docs/graphql.md ("Code-First Schemas", "Custom Scalars, gqlId(),
// fieldTypes, argTypes, Valibot, and jsonScalar", "Sync-First Argument Validation"): each schema
// feature is checked through what a client sees, an answer to a query or mutation over HTTP.
// The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { type } from 'arktype';
import { GraphQLScalarType, Kind } from 'graphql';
import { z } from 'zod';
import {
  createSchema,
  gqlId,
  gqlScalar,
  graphql,
  listOf,
  mutation,
  nullable,
  type ObjectDef,
  object,
  query,
} from '../../../src/graphql/index';
import { startApp } from '../../harness';

const ENGINES = [
  { engine: 'compiled plan', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;

interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: {
    message: string;
    locations?: { line: number; column: number }[];
    path?: (string | number)[];
    extensions?: Record<string, unknown>;
  }[];
}

type GraphQLSchemaArg = Parameters<typeof graphql>[0]['schema'];

/** A server for `schema`, and a `post(query, variables)` that returns the parsed GraphQL body. */
async function serve(schema: GraphQLSchemaArg, options: { compiledExecution?: boolean; development?: boolean } = {}) {
  const app = await startApp({
    routes: [graphql({ schema, compiledExecution: options.compiledExecution })],
    config: { development: options.development ?? false },
  });
  const post = async (source: string, variables?: Record<string, unknown>): Promise<GraphQLBody> => {
    const res = await app.fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: source, variables }),
    });
    expect(res.headers.get('content-type')).toContain('json');
    return (await res.json()) as GraphQLBody;
  };
  return Object.assign(app, { post });
}

// --- A blog: relational fields, hidden fields, arguments ---------------------------------------

interface UserRecord {
  id: string;
  name: string;
  passwordHash: string;
}

interface PostRecord {
  id: string;
  title: string;
  authorId: string;
}

const UserSchema = z.object({ id: gqlId(z.string()), name: z.string(), passwordHash: z.string() });
const PostSchema = z.object({ id: gqlId(z.string()), title: z.string(), authorId: z.string() });

function blogSchema() {
  const users: UserRecord[] = [
    { id: 'u1', name: 'Ada', passwordHash: 'scrypt$ada' },
    { id: 'u2', name: 'Grace', passwordHash: '' },
  ];
  const posts: PostRecord[] = [
    { id: 'p1', title: 'Engines', authorId: 'u1' },
    { id: 'p2', title: 'Compilers', authorId: 'u2' },
    { id: 'p3', title: 'Notes', authorId: 'u1' },
  ];
  const refineCalls: string[] = [];

  // Annotated: `Post` and `User` refer to each other.
  const Post: ObjectDef<PostRecord> = object({
    name: 'Post',
    schema: PostSchema,
    fields: {
      authorId: { expose: false },
      // A lazy thunk: `User` is declared below.
      author: {
        schema: { output: () => User },
        handler: ({ parent }) => {
          const author = users.find((user) => user.id === parent.authorId);
          if (!author) throw new Error(`no author ${parent.authorId}`);
          return author;
        },
      },
      authorIdSeenByResolver: {
        schema: { output: z.string() },
        handler: ({ parent }) => parent.authorId,
      },
    },
  });

  const User = object({
    name: 'User',
    schema: UserSchema,
    fields: {
      passwordHash: { expose: false },
      hasPassword: { schema: { output: z.boolean() }, handler: ({ parent }) => parent.passwordHash.length > 0 },
      // Structural fingerprint matching maps `z.array(PostSchema)` to `[Post!]!`, keeping `Post.author`.
      posts: {
        schema: { output: z.array(PostSchema) },
        handler: ({ parent }) => posts.filter((post) => post.authorId === parent.id),
      },
      postsTitled: {
        schema: { input: z.object({ prefix: z.string().trim().min(1) }), output: listOf(Post) },
        handler: ({ parent, args }) =>
          posts.filter((post) => post.authorId === parent.id && post.title.startsWith(args.prefix as string)),
      },
    },
  });

  const schema = createSchema({
    objects: [User, Post],
    query: {
      users: query({ output: listOf(User), handler: () => users }),
      user: query({
        schema: { input: z.object({ id: gqlId(z.string()) }), output: nullable(User) },
        handler: ({ args }) => users.find((user) => user.id === args.id) ?? null,
      }),
      posts: query({ schema: { output: listOf(Post) }, handler: () => posts }),
      hiddenQuery: query({ expose: false, output: z.string(), handler: () => 'never served' }),
    },
    mutation: {
      createPost: mutation({
        schema: {
          input: z.object({
            title: z
              .string()
              .trim()
              .min(3)
              .max(40)
              .refine(async (title) => {
                refineCalls.push(title);
                return title.toLowerCase() !== 'reserved';
              }, 'Title is reserved'),
            authorId: gqlId(z.string()),
          }),
          output: Post,
        },
        handler: ({ args }) => {
          const created = { id: `p${posts.length + 1}`, title: args.title, authorId: args.authorId };
          posts.push(created);
          return created;
        },
      }),
      renamePost: mutation({
        schema: {
          input: z.object({
            id: gqlId(z.string()),
            title: z.string().refine(() => {
              throw new Error('database unavailable at 10.0.0.7');
            }),
          }),
          output: Post,
        },
        handler: () => {
          throw new Error('not reached');
        },
      }),
    },
  });
  return { schema, posts, refineCalls };
}

describe('code-first objects: relational and hidden fields', () => {
  // @behaviour GQL-SCHEMA-010 GQL-SCHEMA-004 GQL-HTTP-001
  test.each(ENGINES)('$engine: object field handlers resolve relations, and hidden fields stay on parent', async ({
    compiledExecution,
  }) => {
    await using app = await serve(blogSchema().schema, { compiledExecution });
    expect(await app.post('{ posts { id title author { name hasPassword } authorIdSeenByResolver } }')).toEqual({
      data: {
        posts: [
          { id: 'p1', title: 'Engines', author: { name: 'Ada', hasPassword: true }, authorIdSeenByResolver: 'u1' },
          { id: 'p2', title: 'Compilers', author: { name: 'Grace', hasPassword: false }, authorIdSeenByResolver: 'u2' },
          { id: 'p3', title: 'Notes', author: { name: 'Ada', hasPassword: true }, authorIdSeenByResolver: 'u1' },
        ],
      },
    });
    expect(await app.post('{ users { name posts { title author { id } } } }')).toEqual({
      data: {
        users: [
          {
            name: 'Ada',
            posts: [
              { title: 'Engines', author: { id: 'u1' } },
              { title: 'Notes', author: { id: 'u1' } },
            ],
          },
          { name: 'Grace', posts: [{ title: 'Compilers', author: { id: 'u2' } }] },
        ],
      },
    });
  });

  // @behaviour GQL-SCHEMA-004
  test('a hidden field cannot be queried, though resolvers read it', async () => {
    await using app = await serve(blogSchema().schema);
    const cases = [
      ['{ posts { authorId } }', 'Cannot query field "authorId" on type "Post".'],
      ['{ users { passwordHash } }', 'Cannot query field "passwordHash" on type "User".'],
      ['{ hiddenQuery }', 'Cannot query field "hiddenQuery" on type "Query".'],
    ] as const;
    for (const [source, message] of cases) {
      const body = await app.post(source);
      expect(body.data).toBeUndefined();
      expect(body.errors?.map((error) => error.message)).toEqual([message]);
    }
  });
});

describe('code-first arguments: schema.input becomes validated arguments', () => {
  // @behaviour GQL-SCHEMA-008 GQL-ARGS-001
  test.each(ENGINES)('$engine: the handler receives the validated, transformed args', async ({ compiledExecution }) => {
    const blog = blogSchema();
    await using app = await serve(blog.schema, { compiledExecution });
    expect(await app.post('{ user(id: "u2") { name } missing: user(id: "nobody") { name } }')).toEqual({
      data: { user: { name: 'Grace' }, missing: null },
    });
    expect(
      await app.post('query ($id: ID!) { user(id: $id) { postsTitled(prefix: "  En ") { title } } }', { id: 'u1' })
    ).toEqual({
      data: { user: { postsTitled: [{ title: 'Engines' }] } },
    });
    expect(
      await app.post(
        'mutation ($title: String!) { createPost(title: $title, authorId: "u2") { id title author { name } } }',
        {
          title: '   Loaders   ',
        }
      )
    ).toEqual({ data: { createPost: { id: 'p4', title: 'Loaders', author: { name: 'Grace' } } } });
    expect(blog.posts.at(-1)).toEqual({ id: 'p4', title: 'Loaders', authorId: 'u2' });
  });

  // @behaviour GQL-ARGS-001
  test.each(
    ENGINES
  )('$engine: invalid arguments fail with BAD_USER_INPUT and normalized issues, and the handler does not run', async ({
    compiledExecution,
  }) => {
    const blog = blogSchema();
    await using app = await serve(blog.schema, { compiledExecution });
    const tooShort = await app.post('mutation { createPost(title: " ab ", authorId: "u1") { id } }');
    expect(tooShort).toEqual({
      data: null,
      errors: [
        {
          message: 'Invalid arguments',
          locations: [{ line: 1, column: 12 }],
          path: ['createPost'],
          extensions: {
            code: 'BAD_USER_INPUT',
            issues: [{ message: expect.any(String), path: ['title'], code: expect.any(String) }],
          },
        },
      ],
    });
    // Outside development the issues carry no raw validator details.
    expect(tooShort.errors?.[0]?.extensions?.issues).toEqual([expect.not.objectContaining({ raw: expect.anything() })]);

    // An async `.refine()` is awaited before the handler.
    const reserved = await app.post('mutation { createPost(title: "Reserved", authorId: "u1") { id } }');
    expect(reserved.errors?.[0]?.extensions).toEqual({
      code: 'BAD_USER_INPUT',
      issues: [{ message: 'Title is reserved', path: ['title'], code: expect.any(String) }],
    });
    expect(blog.refineCalls).toContain('Reserved');
    expect(blog.posts).toHaveLength(3);
  });

  // @behaviour GQL-ARGS-001 GQL-ERR-007
  test.each(ENGINES)('$engine: an unexpected throw inside validation is masked, not reported as bad input', async ({
    compiledExecution,
  }) => {
    await using app = await serve(blogSchema().schema, { compiledExecution });
    const body = await app.post('mutation { renamePost(id: "p1", title: "x") { id } }');
    expect(body.data).toBeNull();
    expect(body.errors).toEqual([
      {
        message: 'Unexpected error.',
        locations: [{ line: 1, column: 12 }],
        path: ['renamePost'],
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      },
    ]);
    expect(JSON.stringify(body)).not.toContain('10.0.0.7');
  });

  // @behaviour GQL-ARGS-001
  test('in development, each issue also carries the raw validator details', async () => {
    await using app = await serve(blogSchema().schema, { development: true });
    const body = await app.post('mutation { createPost(title: "x", authorId: "u1") { id } }');
    expect(body.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(body.errors?.[0]?.extensions?.issues).toEqual([
      expect.objectContaining({ path: ['title'], raw: expect.anything() }),
    ]);
  });
});

// --- JSON Schema shapes: enums, unions, intersections, recursion, nested objects, inputs ----------

const DateTime = new GraphQLScalarType({
  name: 'DateTime',
  serialize: (value) => `dt:${String(value)}`,
  parseValue: (value) => `parsed:${String(value)}`,
  parseLiteral: (ast) => (ast.kind === Kind.STRING ? `literal:${ast.value}` : null),
});

/** A minimal Standard Schema from "another library": a validator plus a JSON Schema converter. */
function foreignStringSchema(): Record<string, unknown> {
  return {
    '~standard': {
      version: 1,
      vendor: 'foreign',
      validate: (value: unknown) =>
        typeof value === 'string' ? { value } : { issues: [{ message: 'Expected a string' }] },
      jsonSchema: {
        input: () => ({ type: 'string' }),
        output: () => ({ type: 'string' }),
      },
    },
  };
}

/** The same, as a callable schema (some libraries make schemas functions). */
function foreignCallableStringSchema(): unknown {
  const schema = (value: unknown) => value;
  Object.assign(schema, foreignStringSchema());
  return schema;
}

interface TreeNode {
  id: string;
  child: TreeNode | null;
}

function shapesSchema() {
  const Role = z.enum(['ADMIN', 'MEMBER']).meta({ title: 'Role' });
  const Address = z.object({ city: z.string(), zip: z.string() }).meta({ title: 'Address' });
  const CatSchema = z.object({ kind: z.literal('cat'), lives: z.int32() }).meta({ title: 'Cat' });
  const DogSchema = z.object({ kind: z.literal('dog'), goodBoy: z.boolean() }).meta({ title: 'Dog' });
  const TreeNodeSchema: z.ZodType<TreeNode> = z
    .lazy(() => z.object({ id: gqlId(z.string()), child: TreeNodeSchema.nullable() }))
    .meta({ title: 'TreeNode' });

  /** Referenced twice, so the JSON Schema shares it through `$defs`. */
  const Inner = z.object({ v: z.string() }).meta({ id: 'Inner' });
  const Level = z.union([z.enum(['LOW', 'MID']), z.literal('HIGH')]).meta({ title: 'Level' });

  const Cat = object({
    name: 'Cat',
    schema: CatSchema,
    isTypeOf: (value) => (value as { kind?: string }).kind === 'cat',
  });
  const Dog = object({
    name: 'Dog',
    schema: DogSchema,
    isTypeOf: (value) => (value as { kind?: string }).kind === 'dog',
  });

  const Event = object({
    name: 'Event',
    schema: z.object({
      id: z.string(),
      at: z.iso.datetime(),
      payload: z.record(z.string(), z.unknown()),
      anything: z.unknown(),
      owner: z.string(),
    }),
    fieldTypes: { owner: 'ID' },
  });

  const ArkProfile = object({
    name: 'ArkProfile',
    schema: type({ id: gqlId(type('string')), updatedAt: gqlScalar(type('string'), 'DateTime') }),
  });

  const Tagged = object({
    name: 'Tagged',
    schema: z.object({ plain: z.string() }),
    fields: {
      foreignId: { schema: { output: gqlId(foreignStringSchema()) as never }, handler: () => 'f-1' },
      callableId: { schema: { output: gqlId(foreignCallableStringSchema()) as never }, handler: () => 'c-1' },
    },
  });

  const schema = createSchema({
    scalars: { DateTime },
    jsonScalar: true,
    objects: [Cat, Dog, Event, ArkProfile, Tagged],
    resolveType: { PetByKind: (value) => ((value as { kind?: string }).kind === 'cat' ? 'Cat' : 'Dog') },
    query: {
      role: query({ output: Role, handler: () => 'ADMIN' as const }),
      roles: query({ output: z.array(Role), handler: () => ['MEMBER' as const, 'ADMIN' as const] }),
      status: query({
        output: z.union([z.literal('OPEN'), z.literal('CLOSED')]).meta({ title: 'TicketStatus' }),
        handler: () => 'CLOSED' as const,
      }),
      pets: query({
        output: z.array(z.union([CatSchema, DogSchema]).meta({ title: 'Pet' })),
        handler: () => [
          { kind: 'cat' as const, lives: 9 },
          { kind: 'dog' as const, goodBoy: true },
        ],
      }),
      petByKind: query({
        schema: {
          input: z.object({ kind: z.enum(['cat', 'dog']).meta({ title: 'PetKind' }) }),
          output: z.union([CatSchema, DogSchema]).meta({ title: 'PetByKind' }),
        },
        handler: ({ args }) =>
          args.kind === 'cat' ? { kind: 'cat' as const, lives: 3 } : { kind: 'dog' as const, goodBoy: false },
      }),
      combined: query({
        output: z.intersection(z.object({ a: z.string() }), z.object({ b: z.int32() })).meta({ title: 'Combined' }),
        handler: () => ({ a: 'left', b: 2 }),
      }),
      tree: query({ output: TreeNodeSchema, handler: () => ({ id: 'root', child: { id: 'leaf', child: null } }) }),
      nested: query({
        output: z.object({
          label: z.string(),
          stats: z.object({ count: z.int32(), ratio: z.number().nullable() }),
          tags: z.array(z.string().nullable()),
          maybe: z.string().optional(),
        }),
        handler: () => ({ label: 'n', stats: { count: 2, ratio: null }, tags: ['a', null] }),
      }),
      event: query({
        schema: {
          input: z.object({
            id: z.string(),
            since: z.string().optional(),
            until: gqlScalar(z.string(), 'DateTime').optional(),
          }),
          output: Event,
        },
        argTypes: { id: 'ID', since: 'DateTime' },
        handler: ({ args }) => ({
          id: args.id,
          at: args.since ?? args.until ?? '2026-01-01T00:00:00Z',
          payload: { source: 'web', nested: [1, { deep: true }] },
          anything: 42,
          owner: 'u1',
        }),
      }),
      profile: query({ output: ArkProfile, handler: () => ({ id: 'ark-1', updatedAt: '2026-02-02' }) }),
      tagged: query({ output: Tagged, handler: () => ({ plain: 'p' }) }),
      search: query({
        schema: {
          input: z.object({
            address: Address,
            near: z.array(Address).optional(),
            limit: z.int32().default(25),
            role: Role.optional(),
            filter: z
              .intersection(z.object({ term: z.string() }), z.object({ exact: z.boolean().default(false) }))
              .meta({ title: 'SearchFilter' }),
            tree: TreeNodeSchema.optional(),
            meta: z.record(z.string(), z.unknown()).optional(),
            note: z.string().nullable(),
          }),
          output: z.string(),
        },
        handler: ({ args }) =>
          JSON.stringify([
            args.address.city,
            args.near?.map((address) => address.zip) ?? [],
            args.limit,
            args.role ?? 'NONE',
            args.filter,
            args.tree?.child?.id ?? null,
            args.meta ?? null,
            args.note,
          ]),
      }),
      address: query({ output: Address, handler: () => ({ city: 'Boston', zip: '02101' }) }),
      extras: query({
        schema: {
          input: z.object({ level: Level, extra: z.unknown().optional(), page: z.int32().nullable().default(1) }),
          output: z
            .object({
              on: z.literal(true),
              level: Level,
              note: z.string().nullable().describe('An optional note'),
              first: Inner,
              second: Inner,
              echo: z.string(),
            })
            .meta({ title: 'Extras' }),
        },
        handler: ({ args }) => ({
          on: true as const,
          level: args.level,
          note: null,
          first: { v: '1' },
          second: { v: '2' },
          echo: JSON.stringify([args.extra ?? null, args.page]),
        }),
      }),
      oldRole: query({ output: Role, deprecation: true, handler: () => 'MEMBER' as const }),
    },
  });
  return schema;
}

describe('code-first JSON Schema shapes over HTTP', () => {
  // @behaviour GQL-SCHEMA-013 GQL-HTTP-001
  test.each(ENGINES)('$engine: enums, literal unions, unions, intersections, recursion and nested objects', async ({
    compiledExecution,
  }) => {
    await using app = await serve(shapesSchema(), { compiledExecution });
    expect(
      await app.post(`{
        role roles status
        pets { __typename ... on Cat { lives } ... on Dog { goodBoy } }
        cat: petByKind(kind: cat) { __typename ... on Cat { lives } }
        dog: petByKind(kind: dog) { __typename ... on Dog { goodBoy } }
        combined { a b }
        tree { id child { id child { id } } }
        nested { label stats { count ratio } tags maybe }
        address { city zip }
        extras(level: HIGH) { on level note first { v } second { v } echo }
        oldRole
      }`)
    ).toEqual({
      data: {
        role: 'ADMIN',
        roles: ['MEMBER', 'ADMIN'],
        status: 'CLOSED',
        pets: [
          { __typename: 'Cat', lives: 9 },
          { __typename: 'Dog', goodBoy: true },
        ],
        cat: { __typename: 'Cat', lives: 3 },
        dog: { __typename: 'Dog', goodBoy: false },
        combined: { a: 'left', b: 2 },
        tree: { id: 'root', child: { id: 'leaf', child: null } },
        nested: { label: 'n', stats: { count: 2, ratio: null }, tags: ['a', null], maybe: null },
        address: { city: 'Boston', zip: '02101' },
        extras: { on: true, level: 'HIGH', note: null, first: { v: '1' }, second: { v: '2' }, echo: '[null,1]' },
        oldRole: 'MEMBER',
      },
    });
    expect(
      await app.post(
        'query ($extra: JSON, $page: Int) { extras(level: LOW, extra: $extra, page: $page) { level echo } }',
        {
          extra: { any: ['json', 1] },
          page: null,
        }
      )
    ).toEqual({ data: { extras: { level: 'LOW', echo: '[{"any":["json",1]},null]' } } });
  });

  // @behaviour GQL-SCHEMA-008
  test.each(
    ENGINES
  )('$engine: input objects, lists, enums, defaults, intersections, recursion and JSON arguments', async ({
    compiledExecution,
  }) => {
    await using app = await serve(shapesSchema(), { compiledExecution });
    const literal = await app.post(`{
      search(
        address: { city: "NYC", zip: "10001" }
        filter: { term: "pizza" }
        note: null
      )
    }`);
    expect(literal).toEqual({
      data: { search: JSON.stringify(['NYC', [], 25, 'NONE', { term: 'pizza', exact: false }, null, null, null]) },
    });
    const withVariables = await app.post(
      `query ($address: AddressInput!, $near: [AddressInput!], $filter: SearchFilter!, $tree: TreeNodeInput, $meta: JSON) {
        search(address: $address, near: $near, limit: 5, role: MEMBER, filter: $filter, tree: $tree, meta: $meta, note: "n")
      }`,
      {
        address: { city: 'Oslo', zip: '0150' },
        near: [{ city: 'Bergen', zip: '5003' }],
        filter: { term: 'fish', exact: true },
        tree: { id: 'a', child: { id: 'b', child: null } },
        meta: { source: 'test', list: [1, 2] },
      }
    );
    expect(withVariables).toEqual({
      data: {
        search: JSON.stringify([
          'Oslo',
          ['5003'],
          5,
          'MEMBER',
          { term: 'fish', exact: true },
          'b',
          { source: 'test', list: [1, 2] },
          'n',
        ]),
      },
    });
  });

  // @behaviour GQL-SCHEMA-008
  test.each(
    ENGINES
  )('$engine: custom scalars, the JSON scalar, fieldTypes, argTypes, ArkType and other Standard Schemas', async ({
    compiledExecution,
  }) => {
    await using app = await serve(shapesSchema(), { compiledExecution });
    expect(
      await app.post(`{
        event(id: "e1", since: "2026-03-03") { id at payload anything owner }
        profile { id updatedAt }
        tagged { plain foreignId callableId }
      }`)
    ).toEqual({
      data: {
        event: {
          id: 'e1',
          // `at` is `format: date-time`, so it maps to the registered DateTime scalar; the argument too.
          at: 'dt:literal:2026-03-03',
          payload: { source: 'web', nested: [1, { deep: true }] },
          anything: 42,
          owner: 'u1',
        },
        profile: { id: 'ark-1', updatedAt: 'dt:2026-02-02' },
        tagged: { plain: 'p', foreignId: 'f-1', callableId: 'c-1' },
      },
    });
    expect(
      await app.post('query ($since: DateTime) { event(id: "e2", since: $since) { at } }', { since: 'x' })
    ).toEqual({
      data: { event: { at: 'dt:parsed:x' } },
    });
    // gqlScalar() on an argument schema maps it to the registered scalar too.
    expect(await app.post('{ event(id: "e3", until: "u") { at } }')).toEqual({
      data: { event: { at: 'dt:literal:u' } },
    });
  });

  // The schema's types, as introspection shows them: what the mappings above produced.
  // @behaviour GQL-SCHEMA-008
  test('the generated types are what the mappings promise (introspected in development)', async () => {
    await using app = await serve(shapesSchema(), { development: true });
    const body = await app.post(`{
      event: __type(name: "Event") { fields { name type { name kind ofType { name } } } }
      tagged: __type(name: "Tagged") { fields { name type { kind ofType { name } } } }
      pet: __type(name: "Pet") { kind possibleTypes { name } }
      role: __type(name: "Role") { kind enumValues { name } }
      input: __type(name: "AddressInput") { kind inputFields { name } }
      extras: __type(name: "Extras") { fields { name description type { kind name ofType { name } } } }
      level: __type(name: "Level") { kind enumValues { name } }
      query: __type(name: "Query") { fields(includeDeprecated: true) { name isDeprecated deprecationReason } }
      extrasArgs: __type(name: "Query") { fields { name args { name defaultValue type { name ofType { name } } } } }
    }`);
    const field = (typeName: 'event' | 'tagged', name: string) =>
      (
        body.data?.[typeName] as
          | { fields: { name: string; type: { name?: string; ofType?: { name: string } } }[] }
          | undefined
      )?.fields.find((candidate) => candidate.name === name)?.type;
    expect(field('event', 'at')?.ofType?.name).toBe('DateTime');
    expect(field('event', 'payload')?.ofType?.name).toBe('JSON');
    expect(field('event', 'owner')?.ofType?.name).toBe('ID');
    expect(field('tagged', 'foreignId')?.ofType?.name).toBe('ID');
    expect(field('tagged', 'callableId')?.ofType?.name).toBe('ID');
    expect(body.data?.pet).toEqual({ kind: 'UNION', possibleTypes: [{ name: 'Cat' }, { name: 'Dog' }] });
    expect(body.data?.role).toEqual({ kind: 'ENUM', enumValues: [{ name: 'ADMIN' }, { name: 'MEMBER' }] });
    expect(body.data?.input).toEqual({ kind: 'INPUT_OBJECT', inputFields: [{ name: 'city' }, { name: 'zip' }] });
    // A literal `true` is a Boolean, a union of string literals and enums is one enum, a nullable
    // field keeps its description, and a schema shared through `$defs` is one object type.
    expect(body.data?.extras).toEqual({
      fields: [
        { name: 'on', description: null, type: { kind: 'NON_NULL', name: null, ofType: { name: 'Boolean' } } },
        { name: 'level', description: null, type: { kind: 'NON_NULL', name: null, ofType: { name: 'Level' } } },
        { name: 'note', description: 'An optional note', type: { kind: 'SCALAR', name: 'String', ofType: null } },
        { name: 'first', description: null, type: { kind: 'NON_NULL', name: null, ofType: { name: 'Inner' } } },
        { name: 'second', description: null, type: { kind: 'NON_NULL', name: null, ofType: { name: 'Inner' } } },
        { name: 'echo', description: null, type: { kind: 'NON_NULL', name: null, ofType: { name: 'String' } } },
      ],
    });
    expect(body.data?.level).toEqual({
      kind: 'ENUM',
      enumValues: [{ name: 'LOW' }, { name: 'MID' }, { name: 'HIGH' }],
    });
    const queryFields = (
      body.data?.query as
        | { fields: { name: string; isDeprecated: boolean; deprecationReason: string | null }[] }
        | undefined
    )?.fields;
    expect(queryFields?.find((candidate) => candidate.name === 'oldRole')).toEqual({
      name: 'oldRole',
      isDeprecated: true,
      deprecationReason: 'No longer supported',
    });
    const extrasArgs = (
      body.data?.extrasArgs as { fields: { name: string; args: unknown[] }[] } | undefined
    )?.fields.find((candidate) => candidate.name === 'extras')?.args;
    expect(extrasArgs).toEqual([
      { name: 'level', defaultValue: null, type: { name: null, ofType: { name: 'Level' } } },
      { name: 'extra', defaultValue: null, type: { name: 'JSON', ofType: null } },
      { name: 'page', defaultValue: '1', type: { name: 'Int', ofType: null } },
    ]);
  });
});
