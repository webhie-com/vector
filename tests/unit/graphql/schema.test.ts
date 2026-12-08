import { describe, expect, it } from 'bun:test';
import { scope, type } from 'arktype';
import { GraphQLScalarType, graphql, Kind, printSchema } from 'graphql';
import * as v from 'valibot';
import { z } from 'zod';
import { ConfigurationError } from '../../../src/errors';
import {
  createGraphQLHandler,
  createSchema,
  defineLoaders,
  GRAPHQL_LOADERS_SYMBOL,
  GRAPHQL_SCALAR_SYMBOL,
  gqlId,
  gqlScalar,
  listOf,
  mutation,
  nullable,
  object,
  query,
} from '../../../src/graphql';
import { GRAPHQL_NO_INFO_SYMBOL } from '../../../src/graphql/executor';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../../src/types';

const DateTimeScalar = new GraphQLScalarType({
  name: 'DateTime',
  description: 'ISO-8601 date-time string',
  serialize: (val) => String(val),
  parseValue: (val) => String(val),
  parseLiteral: (ast) => (ast.kind === Kind.STRING ? ast.value : null),
});

const EmailScalar = new GraphQLScalarType({
  name: 'Email',
  serialize: (val) => String(val),
  parseValue: (val) => String(val),
  parseLiteral: (ast) => (ast.kind === Kind.STRING ? ast.value : null),
});

async function postGraphQL(
  handler: ReturnType<typeof createGraphQLHandler>,
  body: Record<string, unknown>,
  extraCtx?: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await handler({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    ...extraCtx,
  } as Parameters<typeof handler>[0]);
  return {
    status: response.status,
    json: (await response.json()) as Record<string, unknown>,
  };
}

describe('createSchema — code-first Standard JSON Schema compiler', () => {
  // @behaviour GQL-SCHEMA-001 GQL-SCHEMA-002 GQL-SCHEMA-003 GQL-SCHEMA-005 GQL-SCHEMA-006 GQL-SCHEMA-007 GQL-AUTH-003
  it('resolves ObjectDef, listOf, nullable, { "200": T }, recursive thunks, and structural fingerprint matching', async () => {
    const UserSchema = z.object({
      id: gqlId(z.string()),
      name: z.string(),
      passwordHash: z.string(),
    });

    const PostSchema = z.object({
      id: gqlId(z.string()),
      title: z.string(),
      authorId: z.string(),
    });

    const users = [
      { id: 'u1', name: 'Ada', passwordHash: 'hash-ada' },
      { id: 'u2', name: 'Grace', passwordHash: 'hash-grace' },
    ];
    const posts = [
      { id: 'p1', title: 'Compilers', authorId: 'u1' },
      { id: 'p2', title: 'COBOL', authorId: 'u2' },
    ];

    const batchCalls: Array<readonly string[]> = [];
    const loaders = defineLoaders({
      userById: async (ids: readonly string[]) => {
        batchCalls.push([...ids]);
        return ids.map((id) => users.find((u) => u.id === id) ?? null);
      },
    });

    const Post = object({
      name: 'Post',
      schema: PostSchema,
      fields: {
        authorId: { expose: false },
        author: {
          schema: { output: () => User },
          handler: async ({ parent, ctx }) => {
            const found = await (ctx.loaders as ReturnType<typeof loaders.create>).userById.load(parent.authorId);
            if (!found) {
              throw new Error('Missing author');
            }
            return found;
          },
        },
      },
    });

    const User = object({
      name: 'User',
      schema: UserSchema,
      description: 'A registered user',
      fields: {
        passwordHash: { expose: false },
        hasPassword: {
          schema: { output: z.boolean() },
          handler: ({ parent }) => parent.passwordHash.length > 0,
        },
        posts: {
          // Structural fingerprint matching: z.array(PostSchema) resolves to registered `Post`
          // and retains `Post.author` and hides `Post.authorId`!
          schema: { output: z.array(PostSchema) },
          handler: ({ parent }) => posts.filter((p) => p.authorId === parent.id),
        },
      },
    });

    const schema = createSchema({
      loaders,
      objects: [User, Post],
      query: {
        users: query({
          schema: { output: { '200': listOf(User) } },
          handler: () => users,
        }),
        user: query({
          schema: {
            input: z.object({ id: gqlId(z.string()) }),
            output: nullable(User),
          },
          handler: ({ args }) => users.find((u) => u.id === args.id) ?? null,
        }),
        feed: query({
          // Structural fingerprint match at Query level via z.array(PostSchema)
          schema: { output: z.array(PostSchema) },
          handler: () => posts,
        }),
        internalSecret: query({
          expose: false,
          output: z.string(),
          handler: () => 'never-exposed',
        }),
      },
      mutation: {
        renameUser: mutation({
          schema: {
            input: z.object({
              id: gqlId(z.string()),
              name: z.string().trim().min(1),
            }),
            output: User,
          },
          deprecation: 'Use updateUser instead',
          handler: ({ args }) => ({
            id: args.id,
            name: args.name,
            passwordHash: 'kept',
          }),
        }),
        hiddenMutation: mutation({
          expose: false,
          output: z.boolean(),
          handler: () => true,
        }),
      },
    });

    // Loaders auto-wired via GRAPHQL_LOADERS_SYMBOL
    expect((schema as unknown as Record<symbol, unknown>)[GRAPHQL_LOADERS_SYMBOL]).toBe(loaders);

    // Generated resolvers are tagged with GRAPHQL_NO_INFO_SYMBOL
    const queryFields = schema.getQueryType()?.getFields();
    const usersResolve = queryFields?.users?.resolve;
    const userResolve = queryFields?.user?.resolve;
    expect(usersResolve).toBeDefined();
    expect(userResolve).toBeDefined();
    expect((usersResolve as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL]).toBe(true);
    expect((userResolve as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL]).toBe(true);

    // SDL & introspection verification
    const sdl = printSchema(schema);
    expect(sdl).not.toContain('passwordHash');
    expect(sdl).not.toContain('authorId');
    expect(sdl).not.toContain('internalSecret');
    expect(sdl).not.toContain('hiddenMutation');
    expect(sdl).toContain('posts: [Post!]!');
    expect(sdl).toContain('author: User!');
    expect(sdl).toContain('feed: [Post!]!');
    expect(sdl).toContain('user(id: ID!): User');
    expect(sdl).toContain('@deprecated(reason: "Use updateUser instead")');

    // End-to-end execution on BOTH compiledExecution: true and false with auto-wired loader batching!
    for (const compiledExecution of [true, false]) {
      batchCalls.length = 0;
      const handler = createGraphQLHandler({ schema, compiledExecution, introspection: true });

      const feedRes = await postGraphQL(handler, {
        query: '{ feed { id title author { id name hasPassword } } }',
      });
      expect(feedRes.status).toBe(200);
      expect(feedRes.json).toEqual({
        data: {
          feed: [
            { id: 'p1', title: 'Compilers', author: { id: 'u1', name: 'Ada', hasPassword: true } },
            { id: 'p2', title: 'COBOL', author: { id: 'u2', name: 'Grace', hasPassword: true } },
          ],
        },
      });
      // Both Post.author lookups batched into ONE microtask batch!
      expect(batchCalls).toEqual([['u1', 'u2']]);

      // Introspection does NOT expose passwordHash or internalSecret
      const introRes = await postGraphQL(handler, {
        query: '{ __type(name: "User") { fields { name } } }',
      });
      const userFieldNames = (introRes.json.data as { __type: { fields: Array<{ name: string }> } }).__type.fields.map(
        (f) => f.name
      );
      expect(userFieldNames).toEqual(['id', 'name', 'hasPassword', 'posts']);

      // Mutation trims input via withArgs
      const mutRes = await postGraphQL(handler, {
        query: 'mutation { renameUser(id: "u1", name: "  Ada Lovelace  ") { id name hasPassword } }',
      });
      expect(mutRes.json).toEqual({
        data: {
          renameUser: { id: 'u1', name: 'Ada Lovelace', hasPassword: true },
        },
      });
    }
  });

  // @behaviour GQL-SCALAR-001 GQL-SCALAR-002 GQL-SCHEMA-009
  it('supports gqlId and gqlScalar across Zod v4, ArkType v2 (both optional/nullable orders), and Symbol fallback', () => {
    // Zod v4 — both orders of optional/nullable + gqlId/gqlScalar
    const ZodModel = z.object({
      id: gqlId(z.string()),
      optBefore: gqlId(z.string().optional()),
      optAfter: gqlId(z.string()).optional(),
      nullBefore: gqlId(z.string().nullable()),
      nullAfter: gqlId(z.string()).nullable(),
      both1: gqlId(z.string()).nullable().optional(),
      both2: gqlId(z.string().optional().nullable()),
      createdAt: gqlScalar(z.string(), 'DateTime'),
      email: gqlScalar(z.string().nullable(), 'Email'),
    });

    // ArkType v2 — both orders including null branch carrying extra `graphqlType` metadata!
    const ArkModel = type({
      id: gqlId(type('string')),
      'optId?': gqlId(type('string')),
      nullAfter: gqlId(type('string')).or('null'),
      nullBefore: gqlId(type('string | null')),
      createdAt: gqlScalar(type('string'), 'DateTime'),
    });

    // Custom Standard Schema fallback (neither `.meta` nor `.configure`)
    const baseCustom: StandardSchemaV1<string, string> & StandardJSONSchemaV1<string, string> = {
      '~standard': {
        version: 1,
        vendor: 'custom-lib',
        validate: (val) => (typeof val === 'string' ? { value: val } : { issues: [{ message: 'expected string' }] }),
        jsonSchema: {
          input: () => ({ type: 'string' }),
          output: () => ({ type: 'string' }),
        },
      },
    };
    const taggedCustom = gqlId(baseCustom);
    expect((taggedCustom as unknown as Record<symbol, unknown>)[GRAPHQL_SCALAR_SYMBOL]).toBe('ID');
    // Original schema is NOT mutated
    expect((baseCustom as unknown as Record<symbol, unknown>)[GRAPHQL_SCALAR_SYMBOL]).toBeUndefined();

    // Function-based fallback (Proxy path)
    const fnSchema = Object.assign((val: unknown) => val, {
      '~standard': {
        version: 1 as const,
        vendor: 'fn-lib',
        validate: (val: unknown) => ({ value: String(val) }),
        jsonSchema: {
          input: () => ({ type: 'string' }),
          output: () => ({ type: 'string' }),
        },
      },
    });
    const taggedFn = gqlScalar(fnSchema, 'Email');
    expect((taggedFn as unknown as Record<symbol, unknown>)[GRAPHQL_SCALAR_SYMBOL]).toBe('Email');
    expect(GRAPHQL_SCALAR_SYMBOL in taggedFn).toBe(true);

    const schema = createSchema({
      scalars: [DateTimeScalar, EmailScalar],
      objects: {
        ZodItem: object({ name: 'ZodItem', schema: ZodModel }),
        ArkItem: object({ name: 'ArkItem', schema: ArkModel }),
      },
      query: {
        zodItem: query({
          output: ZodModel,
          handler: () => ({ id: '1', nullBefore: null, nullAfter: null, createdAt: 'now', email: null }),
        }),
        arkItem: query({
          output: ArkModel,
          handler: () => ({ id: '1', nullAfter: null, nullBefore: null, createdAt: 'now' }),
        }),
        customId: query({ output: taggedCustom, handler: () => 'custom-1' }),
        fnEmail: query({ output: taggedFn, handler: () => 'a@b.com' }),
      },
    });

    const sdl = printSchema(schema);
    expect(sdl).toContain('type ZodItem');
    expect(sdl).toContain('id: ID!');
    expect(sdl).toContain('optBefore: ID\n');
    expect(sdl).toContain('optAfter: ID\n');
    expect(sdl).toContain('nullBefore: ID\n');
    expect(sdl).toContain('nullAfter: ID\n');
    expect(sdl).toContain('both1: ID\n');
    expect(sdl).toContain('both2: ID\n');
    expect(sdl).toContain('createdAt: DateTime!');
    expect(sdl).toContain('email: Email\n');
    expect(sdl).toContain('type ArkItem');
    expect(sdl).toContain('optId: ID\n');
    expect(sdl).toContain('customId: ID!');
    expect(sdl).toContain('fnEmail: Email!');
  });

  // @behaviour GQL-SCALAR-002 GQL-SCALAR-003 GQL-SCALAR-004
  it('auto-maps format: "date-time" to DateTime ONLY when DateTime scalar is registered, and supports scalars record, fieldTypes, argTypes, deprecation: true', () => {
    const EventSchema = z.object({
      id: z.string(),
      occurredAt: z.iso.datetime(),
      contact: z.string(),
    });

    // Without DateTime registered -> stays String
    const withoutDateTime = createSchema({
      query: {
        event: query({
          output: EventSchema,
          deprecation: true,
          handler: () => ({ id: '1', occurredAt: '2026-01-01T00:00:00Z', contact: 'a@b.com' }),
        }),
      },
    });
    const sdlWithout = printSchema(withoutDateTime);
    expect(sdlWithout).toContain('occurredAt: String!');
    expect(sdlWithout).toContain('@deprecated');

    // With DateTime & Email registered as a record + fieldTypes + argTypes
    const EventObj = object({
      name: 'Event',
      schema: EventSchema,
      fieldTypes: { id: 'ID', contact: 'Email' },
    });

    const withDateTime = createSchema({
      scalars: { DateTime: DateTimeScalar, Email: EmailScalar },
      objects: [EventObj],
      query: {
        eventById: query({
          schema: {
            input: z.object({
              id: z.string(),
              since: z.string().optional(),
            }),
            output: EventObj,
          },
          argTypes: { id: 'ID', since: 'DateTime' },
          handler: ({ args }) => ({
            id: args.id,
            occurredAt: args.since ?? '2026-01-01T00:00:00Z',
            contact: 'team@example.com',
          }),
        }),
      },
    });

    const sdlWith = printSchema(withDateTime);
    expect(sdlWith).toContain('scalar DateTime');
    expect(sdlWith).toContain('scalar Email');
    expect(sdlWith).toContain('eventById(id: ID!, since: DateTime): Event!');
    expect(sdlWith).toContain('id: ID!');
    expect(sdlWith).toContain('occurredAt: DateTime!');
    expect(sdlWith).toContain('contact: Email!');
  });

  it('enforces field-level auth: true BEFORE withArgs so unauthenticated callers never trigger validation or async refines', async () => {
    let refineCalls = 0;
    let handlerCalls = 0;

    const CheckedInput = z
      .object({
        secretCode: z.string().min(4),
      })
      .refine(async (val) => {
        refineCalls += 1;
        return val.secretCode === 'open-sesame';
      }, 'Invalid secret code');

    const Account = object({
      name: 'Account',
      schema: z.object({
        id: gqlId(z.string()),
        email: z.string(),
      }),
      fields: {
        email: { auth: true },
        auditLogs: {
          auth: true,
          schema: {
            input: CheckedInput,
            output: z.array(z.string()),
          },
          handler: () => {
            handlerCalls += 1;
            return ['log-1'];
          },
        },
      },
    });

    const schema = createSchema({
      objects: [Account],
      query: {
        secretAction: query({
          auth: true,
          schema: {
            input: CheckedInput,
            output: z.string().nullable(),
          },
          handler: ({ args }) => {
            handlerCalls += 1;
            return `granted:${args.secretCode}`;
          },
        }),
        account: query({
          output: Account,
          handler: () => ({ id: 'a1', email: 'private@example.com' }),
        }),
      },
    });

    for (const compiledExecution of [true, false]) {
      refineCalls = 0;
      handlerCalls = 0;
      const handler = createGraphQLHandler({ schema, compiledExecution, introspection: true });

      // Unauthenticated call with INVALID input ("x") -> MUST fail with UNAUTHENTICATED, NOT BAD_USER_INPUT,
      // and refine MUST NOT be invoked!
      const unauthRes = await postGraphQL(handler, {
        query: '{ secretAction(secretCode: "x") }',
      });
      const unauthErrors = unauthRes.json.errors as Array<{
        message: string;
        extensions?: { code?: string; http?: { status?: number } };
      }>;
      expect(unauthErrors).toHaveLength(1);
      expect(unauthErrors[0]?.message).toBe('Authentication required');
      expect(unauthErrors[0]?.extensions?.code).toBe('UNAUTHENTICATED');
      expect(unauthErrors[0]?.extensions?.http?.status).toBe(401);
      expect(refineCalls).toBe(0);
      expect(handlerCalls).toBe(0);

      // Object field `auth: true` without handler also enforces auth
      const unauthFieldRes = await postGraphQL(handler, {
        query: '{ account { id email } }',
      });
      const fieldErrors = unauthFieldRes.json.errors as Array<{ extensions?: { code?: string } }>;
      expect(fieldErrors[0]?.extensions?.code).toBe('UNAUTHENTICATED');

      // Authenticated call runs withArgs & async refine
      const authBadRes = await postGraphQL(
        handler,
        { query: '{ secretAction(secretCode: "wrong") }' },
        { authUser: { id: 'u1' } }
      );
      expect(refineCalls).toBeGreaterThan(0);
      expect(handlerCalls).toBe(0);
      expect((authBadRes.json.errors as Array<{ extensions?: { code?: string } }>)[0]?.extensions?.code).toBe(
        'BAD_USER_INPUT'
      );

      const callsBeforeOk = refineCalls;
      const authOkRes = await postGraphQL(
        handler,
        {
          query:
            '{ secretAction(secretCode: "open-sesame") account { id email auditLogs(secretCode: "open-sesame") } }',
        },
        { authUser: { id: 'u1' } }
      );
      expect(authOkRes.json).toEqual({
        data: {
          secretAction: 'granted:open-sesame',
          account: {
            id: 'a1',
            email: 'private@example.com',
            auditLogs: ['log-1'],
          },
        },
      });
      expect(refineCalls).toBeGreaterThan(callsBeforeOk);
      expect(handlerCalls).toBe(2);
    }
  });

  it('separates input vs output namespaces (<Name>Input) deterministically regardless of field order, supports defaults, intersections, enums, unions, and z.lazy recursion', async () => {
    const AddressSchema = z.object({ city: z.string(), zip: z.string() }).meta({ title: 'Address' });
    const RoleEnum = z.enum(['ADMIN', 'MEMBER']).meta({ title: 'Role' });
    const CatSchema = z.object({ kind: z.literal('cat'), lives: z.number().int() }).meta({ title: 'Cat' });
    const DogSchema = z.object({ kind: z.literal('dog'), goodBoy: z.boolean() }).meta({ title: 'Dog' });

    interface TreeNode {
      id: string;
      child: TreeNode | null;
    }
    const TreeNodeSchema: z.ZodType<TreeNode> = z
      .lazy(() =>
        z.object({
          id: gqlId(z.string()),
          child: TreeNodeSchema.nullable(),
        })
      )
      .meta({ title: 'TreeNode' });

    const Cat = object({
      name: 'Cat',
      schema: CatSchema,
      isTypeOf: (value) => (value as { kind?: string })?.kind === 'cat',
    });
    const Dog = object({
      name: 'Dog',
      schema: DogSchema,
      isTypeOf: (value) => (value as { kind?: string })?.kind === 'dog',
    });

    const PetUnionSchema = z.union([CatSchema, DogSchema]).meta({ title: 'Pet' });
    const StatusLiteralUnion = z.union([z.literal('OPEN'), z.literal('CLOSED')]).meta({ title: 'TicketStatus' });
    const CombinedSchema = z.intersection(z.object({ a: z.string() }), z.object({ b: z.number().int() })).meta({
      title: 'Combined',
    });

    const schema = createSchema({
      objects: [Cat, Dog],
      resolveType: {
        PetExplicit: (val) => ((val as { kind?: string })?.kind === 'cat' ? 'Cat' : 'Dog'),
      },
      query: {
        // Declared BEFORE `address` output query to prove order-independent `<Name>Input` separation!
        searchByAddress: query({
          schema: {
            input: z.object({
              address: AddressSchema,
              limit: z.number().int().default(25),
              role: RoleEnum.optional(),
            }),
            output: z.string(),
          },
          handler: ({ args }) => `${args.address.city}:${args.limit}:${args.role ?? 'NONE'}`,
        }),
        address: query({
          output: AddressSchema,
          handler: () => ({ city: 'Boston', zip: '02101' }),
        }),
        pet: query({
          output: PetUnionSchema,
          handler: () => ({ kind: 'cat' as const, lives: 9 }),
        }),
        petExplicit: query({
          output: z.union([CatSchema, DogSchema]).meta({ title: 'PetExplicit' }),
          handler: () => ({ kind: 'dog' as const, goodBoy: true }),
        }),
        ticketStatus: query({
          output: StatusLiteralUnion,
          handler: () => 'OPEN' as const,
        }),
        combined: query({
          output: CombinedSchema,
          handler: () => ({ a: 'hello', b: 7 }),
        }),
        tree: query({
          output: TreeNodeSchema,
          handler: () => ({ id: 'root', child: { id: 'leaf', child: null } }),
        }),
      },
    });

    const sdl = printSchema(schema);
    expect(sdl).toContain('type Address');
    expect(sdl).toContain('input AddressInput');
    // `limit` is an unbounded `z.number().int()`, so it maps to Float (VEC-97).
    expect(sdl).toContain('searchByAddress(address: AddressInput!, limit: Float = 25, role: Role): String!');
    expect(sdl).toContain('union Pet = Cat | Dog');
    expect(sdl).toContain('union PetExplicit = Cat | Dog');
    expect(sdl).toContain('enum TicketStatus');
    expect(sdl).toContain('type Combined');
    expect(sdl).toContain('type TreeNode');
    expect(sdl).toContain('child: TreeNode');

    const res = await graphql({
      schema,
      source: `{
        searchByAddress(address: { city: "NYC", zip: "10001" })
        pet { ... on Cat { lives } }
        petExplicit { ... on Dog { goodBoy } }
        ticketStatus
        combined { a b }
        tree { id child { id child { id } } }
      }`,
    });
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({
      searchByAddress: 'NYC:25:NONE',
      pet: { lives: 9 },
      petExplicit: { goodBoy: true },
      ticketStatus: 'OPEN',
      combined: { a: 'hello', b: 7 },
      tree: { id: 'root', child: { id: 'leaf', child: null } },
    });
  });

  // @behaviour GQL-SCHEMA-011
  it('supports jsonScalar: true (built-in JSON scalar and custom JSON scalar) while rejecting open records by default', async () => {
    const RecordSchema = z.record(z.string(), z.unknown());

    // Default rejects open record
    expect(() =>
      createSchema({
        query: {
          meta: query({ output: RecordSchema, handler: () => ({ a: 1 }) }),
        },
      })
    ).toThrow(ConfigurationError);

    // Default rejects z.unknown()
    expect(() =>
      createSchema({
        query: {
          anything: query({ output: z.unknown(), handler: () => 1 }),
        },
      })
    ).toThrow(ConfigurationError);

    // Opt-in jsonScalar: true auto-registers built-in JSON scalar for output & input
    const schema = createSchema({
      jsonScalar: true,
      query: {
        echoMeta: query({
          schema: {
            input: z.object({ payload: z.record(z.string(), z.unknown()) }),
            output: RecordSchema,
          },
          handler: ({ args }) => args.payload,
        }),
        anything: query({
          output: z.unknown(),
          handler: () => ({ nested: [1, true, 'x'] }),
        }),
      },
    });

    expect(printSchema(schema)).toContain('scalar JSON');
    const result = await graphql({
      schema,
      source: '{ echoMeta(payload: { ok: true, count: 3 }) anything }',
    });
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      echoMeta: { ok: true, count: 3 },
      anything: { nested: [1, true, 'x'] },
    });

    // Respects explicitly supplied custom JSON scalar + supports input .transform()/.pipe()
    const customJson = new GraphQLScalarType({
      name: 'JSON',
      description: 'Custom JSON',
      serialize: (v) => v,
      parseValue: (v) => v,
      parseLiteral: (ast) => (ast.kind === Kind.STRING ? ast.value : null),
    });
    const withTransformInput = createSchema({
      jsonScalar: true,
      scalars: [customJson],
      query: {
        parsedCount: query({
          schema: {
            input: z.object({
              raw: z
                .string()
                .trim()
                .transform((s) => s.length)
                .pipe(z.number().int().min(1)),
            }),
            output: z.number().int(),
          },
          handler: ({ args }) => args.raw,
        }),
      },
    });
    expect(withTransformInput.getType('JSON')).toBe(customJson);
    const transformRes = await graphql({
      schema: withTransformInput,
      source: '{ parsedCount(raw: "  hello  ") }',
    });
    expect(transformRes.errors).toBeUndefined();
    expect(transformRes.data).toEqual({ parsedCount: 5 });
  });

  describe('fail-fast ConfigurationError throw matrix', () => {
    it('rejects all unrepresentable Zod constructs (Date, BigInt, Set, Map, instanceof, function, output transform, tuple, null)', () => {
      const unrepresentableCases: Array<[string, () => unknown]> = [
        ['z.date()', () => z.date()],
        ['z.bigint()', () => z.bigint()],
        ['z.set()', () => z.set(z.string())],
        ['z.map()', () => z.map(z.string(), z.string())],
        ['z.instanceof()', () => z.instanceof(Date)],
        ['z.function()', () => z.function()],
        ['output transform', () => z.string().transform((s) => s.length)],
        ['z.tuple()', () => z.tuple([z.string(), z.number()])],
        ['z.null()', () => z.null()],
      ];

      for (const [_label, makeSchema] of unrepresentableCases) {
        expect(() =>
          createSchema({
            query: {
              bad: query({
                output: makeSchema() as StandardSchemaV1,
                handler: () => null as never,
              }),
            },
          })
        ).toThrow(ConfigurationError);
      }
    });

    it('rejects raw Valibot schema missing ~standard.jsonSchema with actionable toStandardJsonSchema guidance', () => {
      let caught: unknown;
      try {
        createSchema({
          query: {
            user: query({
              output: v.object({ id: v.string() }),
              handler: () => ({ id: '1' }),
            }),
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigurationError);
      expect((caught as ConfigurationError).message).toContain('toStandardJsonSchema');
      expect((caught as ConfigurationError).message).toContain('@valibot/to-json-schema');
    });

    it('rejects unregistered scalar names in gqlScalar, fieldTypes, and argTypes', () => {
      expect(() =>
        createSchema({
          query: {
            x: query({ output: gqlScalar(z.string(), 'MissingScalar'), handler: () => 'a' }),
          },
        })
      ).toThrow(ConfigurationError);

      expect(() =>
        createSchema({
          objects: [
            object({
              name: 'Item',
              schema: z.object({ id: z.string() }),
              fieldTypes: { id: 'NotRegistered' },
            }),
          ],
          query: { x: query({ output: z.string(), handler: () => 'a' }) },
        })
      ).toThrow(ConfigurationError);

      expect(() =>
        createSchema({
          query: {
            x: query({
              schema: { input: z.object({ ts: z.string() }), output: z.string() },
              argTypes: { ts: 'UnknownDate' },
              handler: () => 'a',
            }),
          },
        })
      ).toThrow(ConfigurationError);
    });

    it('rejects invalid GraphQL enum values (true, false, null, non-string, hyphenated, numeric, __-prefixed)', () => {
      for (const badVal of ['true', 'false', 'null', 'in-progress', '123', '__HIDDEN']) {
        expect(() =>
          createSchema({
            query: {
              status: query({
                output: z.enum([badVal as 'x']),
                handler: () => badVal as never,
              }),
            },
          })
        ).toThrow(ConfigurationError);
      }

      // Non-string enum value via custom JSON Schema
      const numEnumSchema: StandardSchemaV1 & StandardJSONSchemaV1 = {
        '~standard': {
          version: 1,
          vendor: 'custom',
          validate: (val) => ({ value: val }),
          jsonSchema: {
            input: () => ({ enum: [1, 2] }),
            output: () => ({ enum: [1, 2] }),
          },
        },
      };
      expect(() =>
        createSchema({
          query: { code: query({ output: numEnumSchema, handler: () => 1 }) },
        })
      ).toThrow(ConfigurationError);
    });

    it('rejects empty output objects, all-hidden objects, empty nested input objects, and empty Query', () => {
      // Empty output object
      expect(() =>
        createSchema({
          query: { empty: query({ output: z.object({}), handler: () => ({}) }) },
        })
      ).toThrow(ConfigurationError);

      // Object whose only schema field is hidden via expose: false
      expect(() =>
        createSchema({
          objects: [
            object({
              name: 'EmptyAfterHide',
              schema: z.object({ secret: z.string() }),
              fields: { secret: { expose: false } },
            }),
          ],
          query: { ok: query({ output: z.string(), handler: () => 'ok' }) },
        })
      ).toThrow(ConfigurationError);

      // Empty nested input object
      expect(() =>
        createSchema({
          query: {
            search: query({
              schema: { input: z.object({ filter: z.object({}) }), output: z.string() },
              handler: () => 'ok',
            }),
          },
        })
      ).toThrow(ConfigurationError);

      // Empty Query (no query fields)
      expect(() => createSchema({})).toThrow(ConfigurationError);

      // Empty Query (all query fields expose: false)
      expect(() =>
        createSchema({
          query: {
            hidden: query({ expose: false, output: z.string(), handler: () => 'x' }),
          },
        })
      ).toThrow(ConfigurationError);
    });

    it('rejects primitive unions, input unions, and output object unions without resolveType/isTypeOf', () => {
      // Primitive/scalar union
      expect(() =>
        createSchema({
          query: {
            primUnion: query({
              output: z.union([z.string(), z.number()]),
              handler: () => 'a',
            }),
          },
        })
      ).toThrow(ConfigurationError);

      // Input object union
      const ObjA = z.object({ a: z.string() }).meta({ title: 'ObjA' });
      const ObjB = z.object({ b: z.number() }).meta({ title: 'ObjB' });
      expect(() =>
        createSchema({
          query: {
            badInput: query({
              schema: {
                input: z.object({ choice: z.union([ObjA, ObjB]) }),
                output: z.string(),
              },
              handler: () => 'ok',
            }),
          },
        })
      ).toThrow(ConfigurationError);

      // Output object union without resolveType AND without isTypeOf on members
      expect(() =>
        createSchema({
          query: {
            badUnion: query({
              output: z.union([ObjA, ObjB]).meta({ title: 'MissingResolver' }),
              handler: () => ({ a: 'x' }),
            }),
          },
        })
      ).toThrow(ConfigurationError);
    });

    it('rejects invalid identifiers, __-prefixed names, duplicates, name collisions, and ambiguous structural fingerprints', () => {
      // Invalid identifier & __ prefix
      expect(() =>
        createSchema({
          objects: [object({ name: 'bad-type', schema: z.object({ id: z.string() }) })],
          query: { ok: query({ output: z.string(), handler: () => 'ok' }) },
        })
      ).toThrow(ConfigurationError);

      expect(() =>
        createSchema({
          objects: [object({ name: '__Reserved', schema: z.object({ id: z.string() }) })],
          query: { ok: query({ output: z.string(), handler: () => 'ok' }) },
        })
      ).toThrow(ConfigurationError);

      expect(() =>
        createSchema({
          query: { __secret: query({ output: z.string(), handler: () => 'x' }) },
        })
      ).toThrow(ConfigurationError);

      expect(() =>
        createSchema({
          query: {
            ok: query({
              schema: { input: z.object({ __bad: z.string() }), output: z.string() },
              handler: () => 'x',
            }),
          },
        })
      ).toThrow(ConfigurationError);

      // Duplicate object names
      expect(() =>
        createSchema({
          objects: [
            object({ name: 'Dup', schema: z.object({ a: z.string() }) }),
            object({ name: 'Dup', schema: z.object({ b: z.number() }) }),
          ],
          query: { ok: query({ output: z.string(), handler: () => 'ok' }) },
        })
      ).toThrow(ConfigurationError);

      // Duplicate scalar names
      expect(() =>
        createSchema({
          scalars: [DateTimeScalar, DateTimeScalar],
          query: { ok: query({ output: z.string(), handler: () => 'ok' }) },
        })
      ).toThrow(ConfigurationError);

      // Duplicate directive names
      expect(() =>
        createSchema({
          directives: [
            { name: 'auth', locations: ['FIELD_DEFINITION'] },
            { name: 'auth', locations: ['OBJECT'] },
          ],
          query: { ok: query({ output: z.string(), handler: () => 'ok' }) },
        })
      ).toThrow(ConfigurationError);

      // Distinct schemas colliding on the same explicit name (C9: NO silent `_2` suffix!)
      expect(() =>
        createSchema({
          query: {
            first: query({
              output: z.object({ a: z.string() }).meta({ title: 'Collision' }),
              handler: () => ({ a: '1' }),
            }),
            second: query({
              output: z.object({ b: z.number() }).meta({ title: 'Collision' }),
              handler: () => ({ b: 2 }),
            }),
          },
        })
      ).toThrow(ConfigurationError);

      // Ambiguous identical fingerprints across two distinct registered object() definitions
      const SharedShapeA = z.object({ id: gqlId(z.string()), label: z.string() });
      const SharedShapeB = z.object({ id: gqlId(z.string()), label: z.string() });
      const Category = object({ name: 'Category', schema: SharedShapeA });
      const Tag = object({ name: 'Tag', schema: SharedShapeB });

      expect(() =>
        createSchema({
          objects: [Category, Tag],
          query: {
            // Anonymous z.array(SharedShapeA) matches BOTH Category and Tag fingerprints!
            items: query({
              output: z.array(SharedShapeA),
              handler: () => [],
            }),
          },
        })
      ).toThrow(ConfigurationError);
    });
  });

  describe('audit regression locks', () => {
    it('separates shared titled schema into type Shared + input SharedInput when used in object() field input BEFORE output (same object & across objects)', async () => {
      const Shared = z.object({ tag: z.string() }).meta({ title: 'Shared' });

      // Case A: Same object has `input` using Shared BEFORE a later field's `output` uses Shared
      const SameObj = object({
        name: 'SameObj',
        fields: {
          search: {
            schema: {
              input: z.object({ filter: Shared }),
              output: z.string(),
            },
            handler: ({ args }) => `tag:${(args.filter as { tag: string }).tag}`,
          },
          latest: {
            schema: { output: Shared },
            handler: () => ({ tag: 'from-same' }),
          },
        },
      });

      // Case B: First object uses Shared in field `input`, second object uses Shared in field `output`
      const FirstObj = object({
        name: 'FirstObj',
        fields: {
          match: {
            schema: {
              input: z.object({ criteria: Shared }),
              output: z.boolean(),
            },
            handler: ({ args }) => (args.criteria as { tag: string }).tag === 'yes',
          },
        },
      });
      const SecondObj = object({
        name: 'SecondObj',
        fields: {
          current: {
            schema: { output: Shared },
            handler: () => ({ tag: 'from-second' }),
          },
        },
      });

      const schema = createSchema({
        objects: [SameObj, FirstObj, SecondObj],
        query: {
          same: query({ output: SameObj, handler: () => ({}) }),
          first: query({ output: FirstObj, handler: () => ({}) }),
          second: query({ output: SecondObj, handler: () => ({}) }),
        },
      });

      const sdl = printSchema(schema);
      expect(sdl).toContain('type Shared {\n  tag: String!\n}');
      expect(sdl).toContain('input SharedInput {\n  tag: String!\n}');
      expect(sdl).toContain('search(filter: SharedInput!): String!');
      expect(sdl).toContain('match(criteria: SharedInput!): Boolean!');
      expect(sdl).toContain('latest: Shared!');
      expect(sdl).toContain('current: Shared!');

      const res = await graphql({
        schema,
        source: `{
          same { search(filter: { tag: "alpha" }) latest { tag } }
          first { match(criteria: { tag: "yes" }) }
          second { current { tag } }
        }`,
      });
      expect(res.errors).toBeUndefined();
      expect(res.data).toEqual({
        same: { search: 'tag:alpha', latest: { tag: 'from-same' } },
        first: { match: true },
        second: { current: { tag: 'from-second' } },
      });
    });

    it('supports ArkType v2 recursive scope() root $ref schemas in BOTH object({ schema }) and schema.input', async () => {
      const types = scope({
        Node: {
          id: 'string',
          'next?': 'Node | null',
        },
      }).export();

      const NodeObj = object({
        name: 'Node',
        schema: types.Node,
      });

      const schema = createSchema({
        objects: [NodeObj],
        query: {
          echoNode: query({
            schema: {
              input: types.Node,
              output: NodeObj,
            },
            handler: ({ args }) => args,
          }),
        },
      });

      const sdl = printSchema(schema);
      expect(sdl).toContain('type Node {\n  id: String!\n  next: Node\n}');
      expect(sdl).toContain('echoNode(id: String!, next:');

      const res = await graphql({
        schema,
        source: `{
          echoNode(id: "root", next: { id: "child", next: { id: "leaf", next: null } }) {
            id
            next {
              id
              next {
                id
                next { id }
              }
            }
          }
        }`,
      });
      expect(res.errors).toBeUndefined();
      expect(res.data).toEqual({
        echoNode: {
          id: 'root',
          next: {
            id: 'child',
            next: {
              id: 'leaf',
              next: null,
            },
          },
        },
      });
    });

    it('supports gqlScalar and gqlId on deeply Object.freeze() custom Standard Schemas without throwing', async () => {
      const frozenCustom: StandardSchemaV1<string, string> & StandardJSONSchemaV1<string, string> = Object.freeze({
        '~standard': Object.freeze({
          version: 1 as const,
          vendor: 'frozen-lib',
          validate: (val: unknown) =>
            typeof val === 'string' ? { value: val } : { issues: [{ message: 'expected string' }] },
          jsonSchema: Object.freeze({
            input: () => ({ type: 'string' }),
            output: () => ({ type: 'string' }),
          }),
        }),
      });

      const taggedId = gqlId(frozenCustom);
      const taggedEmail = gqlScalar(frozenCustom, 'Email');

      expect((taggedId as unknown as Record<symbol, unknown>)[GRAPHQL_SCALAR_SYMBOL]).toBe('ID');
      expect((taggedEmail as unknown as Record<symbol, unknown>)[GRAPHQL_SCALAR_SYMBOL]).toBe('Email');
      // Original frozen schema remains untouched
      expect((frozenCustom as unknown as Record<symbol, unknown>)[GRAPHQL_SCALAR_SYMBOL]).toBeUndefined();

      const schema = createSchema({
        scalars: [EmailScalar],
        query: {
          idEcho: query({ output: taggedId, handler: () => 'id-99' }),
          emailEcho: query({ output: taggedEmail, handler: () => 'frozen@example.com' }),
        },
      });

      const sdl = printSchema(schema);
      expect(sdl).toContain('idEcho: ID!');
      expect(sdl).toContain('emailEcho: Email!');

      const res = await graphql({ schema, source: '{ idEcho emailEcho }' });
      expect(res.errors).toBeUndefined();
      expect(res.data).toEqual({ idEcho: 'id-99', emailEcho: 'frozen@example.com' });
    });

    it('supports gqlScalar and gqlId on Object.freeze() callable-function custom Standard Schemas without violating Proxy invariants', async () => {
      const callableSchema = Object.freeze(
        Object.assign((val: unknown) => `called:${String(val)}`, {
          '~standard': Object.freeze({
            version: 1 as const,
            vendor: 'frozen-fn-lib',
            validate: (val: unknown) =>
              typeof val === 'string' ? { value: val } : { issues: [{ message: 'expected string' }] },
            jsonSchema: Object.freeze({
              input: (_opts: { target: string }): Record<string, unknown> => ({ type: 'string' }),
              output: (_opts: { target: string }): Record<string, unknown> => ({ type: 'string' }),
            }),
          }),
        })
      );

      const taggedId = gqlId(callableSchema);
      const taggedEmail = gqlScalar(callableSchema, 'Email');

      expect(taggedId('abc')).toBe('called:abc');
      expect((taggedId as unknown as Record<symbol, unknown>)[GRAPHQL_SCALAR_SYMBOL]).toBe('ID');
      expect((taggedEmail as unknown as Record<symbol, unknown>)[GRAPHQL_SCALAR_SYMBOL]).toBe('Email');
      expect(GRAPHQL_SCALAR_SYMBOL in taggedId).toBe(true);
      expect(Object.keys(taggedId)).toContain('~standard');
      expect(taggedId['~standard'].jsonSchema.output({ target: 'draft-2020-12' })).toEqual({
        type: 'string',
        graphqlType: 'ID',
      });
      // Original frozen callable stays unmutated
      expect(GRAPHQL_SCALAR_SYMBOL in callableSchema).toBe(false);
      expect(callableSchema['~standard'].jsonSchema.output({ target: 'draft-2020-12' })).toEqual({
        type: 'string',
      });

      const schema = createSchema({
        scalars: [EmailScalar],
        query: {
          fnId: query({ output: taggedId, handler: () => 'fn-1' }),
          fnEmail: query({ output: taggedEmail, handler: () => 'fn@example.com' }),
        },
      });
      const sdl = printSchema(schema);
      expect(sdl).toContain('fnId: ID!');
      expect(sdl).toContain('fnEmail: Email!');

      const res = await graphql({ schema, source: '{ fnId fnEmail }' });
      expect(res.errors).toBeUndefined();
      expect(res.data).toEqual({ fnId: 'fn-1', fnEmail: 'fn@example.com' });
    });

    it('matches recursive ArkType and Zod object() schemas inside .array() / z.array() with ZERO duplicate types', async () => {
      // ArkType recursive scope() + .array()
      const arkTypes = scope({
        Node: {
          id: 'string',
          'next?': 'Node | null',
        },
      }).export();

      // Zod recursive z.lazy() + z.array()
      interface ZNode {
        id: string;
        label: string;
        next: ZNode | null;
      }
      const ZNodeSchema: z.ZodType<ZNode> = z.lazy(() =>
        z.object({
          id: gqlId(z.string()),
          label: z.string(),
          next: ZNodeSchema.nullable(),
        })
      );

      const ArkNode = object({
        name: 'ArkNode',
        schema: arkTypes.Node,
        fields: {
          depthHint: {
            schema: { output: z.number().int() },
            handler: ({ parent }) => (parent.next ? 2 : 1),
          },
        },
      });

      const ZNodeObj = object({
        name: 'ZNode',
        schema: ZNodeSchema,
        fields: {
          upperLabel: {
            schema: { output: z.string() },
            handler: ({ parent }) => parent.label.toUpperCase(),
          },
        },
      });

      const schema = createSchema({
        objects: [ArkNode, ZNodeObj],
        query: {
          arkNodes: query({
            output: arkTypes.Node.array(),
            handler: () => [{ id: 'a1', next: { id: 'a2', next: null } }],
          }),
          zNodes: query({
            output: z.array(ZNodeSchema),
            handler: () => [{ id: 'z1', label: 'root', next: { id: 'z2', label: 'leaf', next: null } }],
          }),
        },
      });

      const sdl = printSchema(schema);
      expect(sdl).toContain('arkNodes: [ArkNode!]!');
      expect(sdl).toContain('zNodes: [ZNode!]!');
      expect(sdl).not.toMatch(/Intersection\d+/);
      expect(sdl).not.toMatch(/Schema\d+/);

      const typeNames = Object.keys(schema.getTypeMap()).filter(
        (name) => !name.startsWith('__') && !['Query', 'String', 'Int', 'Float', 'Boolean', 'ID'].includes(name)
      );
      expect(typeNames.sort()).toEqual(['ArkNode', 'ZNode']);

      const res = await graphql({
        schema,
        source: `{
          arkNodes { id depthHint next { id depthHint next { id } } }
          zNodes { id upperLabel next { id upperLabel next { id } } }
        }`,
      });
      expect(res.errors).toBeUndefined();
      expect(res.data).toEqual({
        arkNodes: [{ id: 'a1', depthHint: 2, next: { id: 'a2', depthHint: 1, next: null } }],
        zNodes: [{ id: 'z1', upperLabel: 'ROOT', next: { id: 'z2', upperLabel: 'LEAF', next: null } }],
      });
    });
  });
});
