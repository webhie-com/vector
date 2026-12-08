import { describe, expect, it, spyOn } from 'bun:test';
import { type } from 'arktype';
import { GraphQLError, GraphQLObjectType, type GraphQLResolveInfo, GraphQLSchema, GraphQLString } from 'graphql';
import * as v from 'valibot';
import { z } from 'zod';
import { ConfigurationError } from '../../../src/errors';
import { createGraphQLHandler, createSchema, query, VECTOR_DEVELOPMENT_SYMBOL, withArgs } from '../../../src/graphql';
import { GRAPHQL_NO_INFO_SYMBOL } from '../../../src/graphql/executor';
import type { StandardSchemaV1 } from '../../../src/types';

const DUMMY_INFO = {} as GraphQLResolveInfo;

function withNodeEnv<T>(envValue: string | undefined, fn: () => T): T {
  const prev = process.env.NODE_ENV;
  if (envValue === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = envValue;
  }
  const restore = (): void => {
    if (prev === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prev;
    }
  };
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(restore) as unknown as T;
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

describe('withArgs (sync-first Standard Schema argument validation)', () => {
  // @behaviour GQL-ARGS-002 GQL-ARGS-006
  it('validates synchronously with ZERO Promise allocation across Zod, Valibot, and ArkType', () => {
    // Zod v4 with trim + default + transform
    const zodSchema = z.object({
      name: z.string().trim().min(2),
      limit: z.number().int().default(10),
    });
    const zodResolver = withArgs(zodSchema, (_parent, args) => `${args.name}:${args.limit}`);
    const zodOut = zodResolver(null, { name: '  Ada  ' }, {}, DUMMY_INFO);
    expect(zodOut instanceof Promise).toBe(false);
    expect(zodOut).toBe('Ada:10');

    // Valibot sync schema with trim
    const valibotSchema = v.object({
      name: v.pipe(v.string(), v.trim(), v.minLength(2)),
    });
    const valibotResolver = withArgs(valibotSchema, (_parent, args) => args.name.toUpperCase());
    const valibotOut = valibotResolver(null, { name: '  linus  ' }, {}, DUMMY_INFO);
    expect(valibotOut instanceof Promise).toBe(false);
    expect(valibotOut).toBe('LINUS');

    // ArkType v2 sync schema
    const arkSchema = type({
      id: 'string',
      count: 'number.integer',
    });
    const arkResolver = withArgs(arkSchema, (_parent, args) => `${args.id}#${args.count}`);
    const arkOut = arkResolver(null, { id: 'u1', count: 3 }, {}, DUMMY_INFO);
    expect(arkOut instanceof Promise).toBe(false);
    expect(arkOut).toBe('u1#3');
  });

  it('supports sync schema with async resolver without extra validation overhead', async () => {
    const schema = z.object({ id: z.string().trim() });
    const resolver = withArgs(schema, async (_parent, args) => `async:${args.id}`);
    const out = resolver(null, { id: '  42  ' }, {}, DUMMY_INFO);
    expect(out instanceof Promise).toBe(true);
    expect(await out).toBe('async:42');
  });

  // @behaviour GQL-ARGS-003
  it('handles async validation cleanly for Zod refine(async) and Valibot pipeAsync', async () => {
    const zodAsyncSchema = z
      .object({
        username: z.string().min(2),
      })
      .refine(async (val) => val.username !== 'taken', {
        message: 'Username already taken',
        path: ['username'],
      });

    const zodResolver = withArgs(zodAsyncSchema, (_parent, args) => `ok:${args.username}`);
    const okResult = zodResolver(null, { username: 'alice' }, {}, DUMMY_INFO);
    expect(okResult instanceof Promise).toBe(true);
    expect(await okResult).toBe('ok:alice');

    let zodCaught: unknown;
    try {
      await zodResolver(null, { username: 'taken' }, {}, DUMMY_INFO);
    } catch (error) {
      zodCaught = error;
    }
    expect(zodCaught).toBeInstanceOf(GraphQLError);
    const zodErr = zodCaught as GraphQLError;
    expect(zodErr.extensions?.code).toBe('BAD_USER_INPUT');
    const zodIssues = zodErr.extensions?.issues as Array<Record<string, unknown>>;
    expect(zodIssues).toHaveLength(1);
    expect(zodIssues[0]?.message).toBe('Username already taken');
    expect(zodIssues[0]?.path).toEqual(['username']);
    expect('raw' in (zodIssues[0] ?? {})).toBe(false);

    // Valibot async pipeline
    const valibotAsyncSchema = v.objectAsync({
      email: v.pipeAsync(
        v.string(),
        v.checkAsync(async (email) => email.includes('@'), 'Must contain @')
      ),
    });
    const valibotResolver = withArgs(valibotAsyncSchema, (_parent, args) => `sent:${args.email}`);
    expect(await valibotResolver(null, { email: 'a@b.com' }, {}, DUMMY_INFO)).toBe('sent:a@b.com');

    let valibotCaught: unknown;
    try {
      await valibotResolver(null, { email: 'not-an-email' }, {}, DUMMY_INFO);
    } catch (error) {
      valibotCaught = error;
    }
    expect(valibotCaught).toBeInstanceOf(GraphQLError);
    const valibotErr = valibotCaught as GraphQLError;
    expect(valibotErr.extensions?.code).toBe('BAD_USER_INPUT');
    const valibotIssues = valibotErr.extensions?.issues as Array<Record<string, unknown>>;
    expect(valibotIssues[0]?.message).toBe('Must contain @');
    expect(valibotIssues[0]?.path).toEqual(['email']);
  });

  // @behaviour GQL-ARGS-004
  it('normalizes BAD_USER_INPUT issues across Zod, Valibot, and ArkType and gates raw strictly to dev mode', () => {
    const zodSchema = z.object({ age: z.number().int().min(18) });
    const arkSchema = type({ id: 'string' });
    const valibotSchema = v.object({ code: v.pipe(v.string(), v.minLength(3)) });

    const runFailure = (
      resolver: ReturnType<typeof withArgs>,
      input: Record<string, unknown>,
      ctx: unknown
    ): GraphQLError => {
      let caught: unknown;
      try {
        resolver(null, input, ctx, DUMMY_INFO);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GraphQLError);
      return caught as GraphQLError;
    };

    withNodeEnv('production', () => {
      const zodProd = runFailure(
        withArgs(zodSchema, () => 'never'),
        { age: 10 },
        {}
      );
      expect(zodProd.extensions?.code).toBe('BAD_USER_INPUT');
      const prodIssues = zodProd.extensions?.issues as Array<Record<string, unknown>>;
      expect(prodIssues).toHaveLength(1);
      expect(prodIssues[0]?.path).toEqual(['age']);
      expect(typeof prodIssues[0]?.message).toBe('string');
      expect(typeof prodIssues[0]?.code).toBe('string');
      expect('raw' in (prodIssues[0] ?? {})).toBe(false);

      // ArkType returns an Array-derived ArkErrors with `.issues`
      const arkProd = runFailure(
        withArgs(arkSchema, () => 'never'),
        { id: 123 },
        {}
      );
      expect(arkProd.extensions?.code).toBe('BAD_USER_INPUT');
      const arkIssues = arkProd.extensions?.issues as Array<Record<string, unknown>>;
      expect(arkIssues).toHaveLength(1);
      expect(arkIssues[0]?.path).toEqual(['id']);
      expect(arkIssues[0]?.code).toBe('domain');
      expect('raw' in (arkIssues[0] ?? {})).toBe(false);

      // Valibot failure
      const valibotProd = runFailure(
        withArgs(valibotSchema, () => 'never'),
        { code: 'a' },
        {}
      );
      const vIssues = valibotProd.extensions?.issues as Array<Record<string, unknown>>;
      expect(vIssues[0]?.path).toEqual(['code']);
      expect('raw' in (vIssues[0] ?? {})).toBe(false);

      // Dev mode enabled via ctx[VECTOR_DEVELOPMENT_SYMBOL]
      const zodDevDirect = runFailure(
        withArgs(zodSchema, () => 'never'),
        { age: 10 },
        { [VECTOR_DEVELOPMENT_SYMBOL]: true }
      );
      const devDirectIssues = zodDevDirect.extensions?.issues as Array<Record<string, unknown>>;
      expect(devDirectIssues[0]?.raw).toBeDefined();

      // Dev mode enabled via resolver ctx.vector[VECTOR_DEVELOPMENT_SYMBOL]
      const arkDevNested = runFailure(
        withArgs(arkSchema, () => 'never'),
        { id: 999 },
        { vector: { [VECTOR_DEVELOPMENT_SYMBOL]: true } }
      );
      const arkDevIssues = arkDevNested.extensions?.issues as Array<Record<string, unknown>>;
      expect(arkDevIssues[0]?.raw).toBeDefined();
      // Ensure ArkError `raw` serializes cleanly to JSON without circular TypeError
      expect(() => JSON.stringify(arkDevIssues)).not.toThrow();
    });

    // Dev mode enabled via NODE_ENV=development
    withNodeEnv('development', () => {
      const zodDevEnv = runFailure(
        withArgs(zodSchema, () => 'never'),
        { age: 10 },
        {}
      );
      const issues = zodDevEnv.extensions?.issues as Array<Record<string, unknown>>;
      expect(issues[0]?.raw).toBeDefined();
    });
  });

  // @behaviour GQL-ARGS-005
  it('C10: re-throws unexpected non-validation errors unchanged and masks them in prod via createGraphQLHandler', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const dbError = new Error('postgres://admin:supersecret@db.internal:5432/prod connection refused');

      // 1. Direct sync unexpected throw inside custom Standard Schema
      const syncThrowSchema: StandardSchemaV1<{ id: string }, { id: string }> = {
        '~standard': {
          version: 1,
          vendor: 'custom',
          validate: () => {
            throw dbError;
          },
        },
      };
      const syncWrapped = withArgs(syncThrowSchema, () => 'ok');
      let syncCaught: unknown;
      try {
        syncWrapped(null, { id: '1' }, {}, DUMMY_INFO);
      } catch (error) {
        syncCaught = error;
      }
      expect(syncCaught).toBe(dbError);

      // 2. Direct async unexpected rejection inside Valibot checkAsync
      const asyncValibotSchema = v.objectAsync({
        id: v.pipeAsync(
          v.string(),
          v.checkAsync(async () => {
            throw dbError;
          })
        ),
      });
      const asyncWrapped = withArgs(asyncValibotSchema, () => 'ok');
      let asyncCaught: unknown;
      try {
        await asyncWrapped(null, { id: '1' }, {}, DUMMY_INFO);
      } catch (error) {
        asyncCaught = error;
      }
      expect(asyncCaught).toBe(dbError);

      // 3. Zod `.refine()` throwing unexpected DB error executed end-to-end through createGraphQLHandler
      const zodRefiningSchema = z.object({ id: z.string() }).refine(() => {
        throw dbError;
      });
      const gqlSchema = createSchema({
        query: {
          lookup: query({
            schema: {
              input: zodRefiningSchema,
              output: z.string().nullable(),
            },
            handler: ({ args }) => args.id,
          }),
        },
      });

      for (const compiledExecution of [true, false]) {
        const handler = createGraphQLHandler({
          schema: gqlSchema,
          maskErrors: true,
          compiledExecution,
        });
        const response = await handler({
          request: new Request('http://localhost/graphql', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: '{ lookup(id: "1") }' }),
          }),
        });
        const payload = (await response.json()) as {
          data?: { lookup?: unknown };
          errors?: Array<{ message: string; extensions?: Record<string, unknown> }>;
        };
        expect(payload.data?.lookup).toBeNull();
        expect(payload.errors).toHaveLength(1);
        expect(payload.errors?.[0]?.message).toBe('Unexpected error.');
        expect(payload.errors?.[0]?.extensions?.code).toBe('INTERNAL_SERVER_ERROR');
        expect(JSON.stringify(payload)).not.toContain('supersecret');
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('maps thrown validation-like errors (with .issues or .cause.issues) to BAD_USER_INPUT both sync and async', async () => {
    const syncThrownIssuesSchema: StandardSchemaV1<unknown, unknown> = {
      '~standard': {
        version: 1,
        vendor: 'custom',
        validate: () => {
          throw Object.assign(new Error('Validation failed'), {
            issues: [{ message: 'sync thrown issue', path: ['x'] }],
          });
        },
      },
    };

    let syncCaught: unknown;
    try {
      withArgs(syncThrownIssuesSchema, () => 'never')(null, {}, {}, DUMMY_INFO);
    } catch (error) {
      syncCaught = error;
    }
    expect(syncCaught).toBeInstanceOf(GraphQLError);
    expect((syncCaught as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');

    const asyncThrownIssuesSchema: StandardSchemaV1<unknown, unknown> = {
      '~standard': {
        version: 1,
        vendor: 'custom',
        validate: async () => {
          throw new Error('Validation failed', {
            cause: { issues: [{ message: 'async cause issue', path: ['y'] }] },
          });
        },
      },
    };

    let asyncCaught: unknown;
    try {
      await withArgs(asyncThrownIssuesSchema, () => 'never')(null, {}, {}, DUMMY_INFO);
    } catch (error) {
      asyncCaught = error;
    }
    expect(asyncCaught).toBeInstanceOf(GraphQLError);
    expect((asyncCaught as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');
    const asyncIssues = ((asyncCaught as GraphQLError).extensions?.issues ?? []) as Array<{ message: string }>;
    expect(asyncIssues[0]?.message).toBe('async cause issue');
  });

  it('handles malformed Standard Schema return values and propagates GRAPHQL_NO_INFO_SYMBOL', () => {
    const badResults: unknown[] = [null, 'oops', [1, 2], { issues: 'not-an-array' }];
    for (const bad of badResults) {
      const schema: StandardSchemaV1 = {
        '~standard': {
          version: 1,
          vendor: 'broken',
          validate: () => bad as StandardSchemaV1.Result<unknown>,
        },
      };
      let caught: unknown;
      try {
        withArgs(schema, () => 'ok')(null, {}, {}, DUMMY_INFO);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GraphQLError);
      expect((caught as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');
    }

    const taggedResolver = (_p: unknown, args: { x: string }) => args.x;
    (taggedResolver as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL] = true;
    const wrapped = withArgs(z.object({ x: z.string() }), taggedResolver);
    expect((wrapped as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL]).toBe(true);

    // Works inside manual GraphQLSchema too
    const manualSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          echo: {
            type: GraphQLString,
            args: { x: { type: GraphQLString } },
            resolve: wrapped,
          },
        },
      }),
    });
    expect(manualSchema.getQueryType()?.getFields().echo?.resolve).toBe(wrapped);
  });

  it('throws ConfigurationError if called with invalid schema or resolver', () => {
    expect(() => withArgs(null as unknown as StandardSchemaV1, () => 'x')).toThrow(ConfigurationError);
    expect(() => withArgs({} as unknown as StandardSchemaV1, () => 'x')).toThrow(ConfigurationError);
    expect(() => withArgs(z.object({ a: z.string() }), null as unknown as () => unknown)).toThrow(ConfigurationError);
  });
});
