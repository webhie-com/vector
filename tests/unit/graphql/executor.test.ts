import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DocumentNode, ExecutionResult, GraphQLResolveInfo, OperationDefinitionNode } from 'graphql';
import {
  compileOperationPlan,
  createAbortedExecutionError,
  executeCompiledPlan,
  GRAPHQL_NO_INFO_SYMBOL,
  guardResolver,
  isAbortedExecutionError,
} from '../../../src/graphql/executor';
import { requireGraphqlPeer } from '../../../src/graphql/require-peer';
import { timingChecksEnabled } from '../../helpers/timing';
import { UNPRINTABLE } from '../../helpers/unprintable';

const gql = requireGraphqlPeer();

const {
  execute,
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLFloat,
  GraphQLID,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  parse,
  validate,
} = gql;

function getSelectedOperation(document: DocumentNode, operationName?: string): OperationDefinitionNode {
  const ops = document.definitions.filter((d): d is OperationDefinitionNode => d.kind === 'OperationDefinition');
  if (operationName !== undefined) {
    const match = ops.find((op) => op.name?.value === operationName);
    if (!match) {
      throw new Error(`Operation "${operationName}" not found`);
    }
    return match;
  }
  if (ops.length !== 1 || !ops[0]) {
    throw new Error(`Expected 1 operation, got ${ops.length}`);
  }
  return ops[0];
}

function normalizeResult(result: ExecutionResult): string {
  return JSON.stringify(result);
}

async function expectParity(
  schema: InstanceType<typeof GraphQLSchema>,
  source: string,
  options: {
    variableValues?: Record<string, unknown>;
    rootValue?: unknown;
    contextValue?: unknown;
    operationName?: string;
  } = {}
): Promise<ExecutionResult> {
  const document = parse(source);
  const validationErrors = validate(schema, document);
  expect(validationErrors).toEqual([]);

  const operation = getSelectedOperation(document, options.operationName);
  const plan = compileOperationPlan(gql, schema, document, operation);
  expect(plan).not.toBeNull();

  const compiled = await executeCompiledPlan(plan!, {
    rootValue: options.rootValue,
    contextValue: options.contextValue,
    variableValues: options.variableValues,
  });

  const reference = await execute({
    schema,
    document,
    rootValue: options.rootValue,
    contextValue: options.contextValue,
    variableValues: options.variableValues,
    operationName: options.operationName,
  });

  expect(normalizeResult(compiled)).toBe(normalizeResult(reference));
  return compiled;
}

const isGraphQL17Plus = (gql.versionInfo?.major ?? 16) >= 17;

async function runCompiledOnly(
  schema: InstanceType<typeof GraphQLSchema>,
  source: string,
  options: {
    variableValues?: Record<string, unknown>;
    rootValue?: unknown;
    contextValue?: unknown;
    operationName?: string;
  } = {}
): Promise<ExecutionResult> {
  const document = parse(source);
  const validationErrors = validate(schema, document);
  expect(validationErrors).toEqual([]);

  const operation = getSelectedOperation(document, options.operationName);
  const plan = compileOperationPlan(gql, schema, document, operation);
  expect(plan).not.toBeNull();

  return executeCompiledPlan(plan!, {
    rootValue: options.rootValue,
    contextValue: options.contextValue,
    variableValues: options.variableValues,
  });
}

async function expectV17Parity(
  schema: InstanceType<typeof GraphQLSchema>,
  source: string,
  options: {
    variableValues?: Record<string, unknown>;
    rootValue?: unknown;
    contextValue?: unknown;
    operationName?: string;
  } = {}
): Promise<ExecutionResult> {
  return isGraphQL17Plus ? expectParity(schema, source, options) : runCompiledOnly(schema, source, options);
}

describe('AOT-safe precompiled GraphQL executor', () => {
  it('contains zero new Function() or eval() calls in executor source', () => {
    const source = readFileSync(resolve(import.meta.dir, '../../../src/graphql/executor.ts'), 'utf8');
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(codeOnly).not.toMatch(/\bnew\s+Function\b/);
    expect(codeOnly).not.toMatch(/\beval\s*\(/);
  });

  describe('byte-for-byte parity with graphql-js execute()', () => {
    const StatusEnum = new GraphQLEnumType({
      name: 'Status',
      values: {
        ACTIVE: { value: 1 },
        INACTIVE: { value: 0 },
        PENDING: { value: 'pending' },
      },
    });

    const UpperScalar = new GraphQLScalarType({
      name: 'Upper',
      serialize(value) {
        if (value === 'RETURN_NULL') {
          return null;
        }
        if (typeof value !== 'string') {
          throw new Error(`Upper expects string, got ${typeof value}`);
        }
        return value.toUpperCase();
      },
      parseValue(value) {
        return typeof value === 'string' ? value.toUpperCase() : value;
      },
    });

    const FilterInput = new GraphQLInputObjectType({
      name: 'FilterInput',
      fields: {
        tag: { type: GraphQLString },
        limit: { type: GraphQLInt, defaultValue: 5 },
      },
    });

    const NodeInterface = new GraphQLInterfaceType({
      name: 'Node',
      fields: {
        id: { type: new GraphQLNonNull(GraphQLID) },
        label: { type: GraphQLString },
      },
    });

    const DogType = new GraphQLObjectType({
      name: 'Dog',
      interfaces: [NodeInterface],
      isTypeOf: (val: unknown) => typeof val === 'object' && val !== null && 'bark' in val,
      fields: {
        id: { type: new GraphQLNonNull(GraphQLID) },
        label: { type: GraphQLString },
        bark: { type: GraphQLString },
      },
    });

    const CatType = new GraphQLObjectType({
      name: 'Cat',
      interfaces: [NodeInterface],
      isTypeOf: async (val: unknown) => typeof val === 'object' && val !== null && 'meow' in val,
      fields: {
        id: { type: new GraphQLNonNull(GraphQLID) },
        label: { type: GraphQLString },
        meow: { type: GraphQLString },
      },
    });

    const FederationEntityType = new GraphQLObjectType({
      name: 'Product',
      fields: {
        sku: { type: new GraphQLNonNull(GraphQLID) },
        title: { type: GraphQLString },
      },
    });

    const PetUnion = new GraphQLUnionType({
      name: 'Pet',
      types: [DogType, CatType],
    });

    const EntityUnion = new GraphQLUnionType({
      name: '_Entity',
      types: [FederationEntityType, DogType],
    });

    const CustomResolvedUnion = new GraphQLUnionType({
      name: 'CustomUnion',
      types: [DogType, CatType],
      resolveType(val: unknown) {
        const record = val as { kind?: unknown };
        if (record.kind === 'asyncDog') {
          return Promise.resolve('Dog');
        }
        return record.kind as string | undefined;
      },
    });

    const ProfileType = new GraphQLObjectType({
      name: 'Profile',
      fields: {
        bio: { type: GraphQLString },
        score: { type: GraphQLInt },
        requiredBio: { type: new GraphQLNonNull(GraphQLString) },
        asyncRequired: {
          type: new GraphQLNonNull(GraphQLString),
          resolve: async (parent: { asyncRequired?: unknown }) => {
            if (parent.asyncRequired === 'THROW') {
              throw new Error('async profile boom');
            }
            return parent.asyncRequired;
          },
        },
      },
    });

    const UserType = new GraphQLObjectType({
      name: 'User',
      fields: {
        id: { type: new GraphQLNonNull(GraphQLID) },
        name: { type: GraphQLString },
        optionalNote: { type: GraphQLString },
        age: { type: GraphQLInt },
        rating: { type: GraphQLFloat },
        active: { type: GraphQLBoolean },
        status: { type: StatusEnum },
        upper: { type: UpperScalar },
        profile: { type: ProfileType },
        requiredProfile: { type: new GraphQLNonNull(ProfileType) },
        greet: {
          type: GraphQLString,
          args: { prefix: { type: GraphQLString, defaultValue: 'Hi' } },
        },
        throwingGetter: { type: GraphQLString },
      },
    });

    const noInfoResolver = Object.assign(
      (_parent: unknown, args: { x?: string }, ctx: { tag?: string }, info?: GraphQLResolveInfo) =>
        `${args.x ?? 'none'}:${ctx?.tag ?? 'notag'}:${info === undefined ? 'no-info' : 'has-info'}`,
      { [GRAPHQL_NO_INFO_SYMBOL]: true }
    );

    const restParamResolver = (...allArgs: unknown[]) => {
      const info = allArgs[3] as GraphQLResolveInfo | undefined;
      return `len=${restParamResolver.length},field=${info?.fieldName ?? 'missing'}`;
    };

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString, resolve: () => 'yes' },
          rootEcho: { type: GraphQLString },
          scalarTest: {
            type: GraphQLString,
            args: { value: { type: GraphQLString } },
            resolve: (_p, args) => {
              const map: Record<string, unknown> = {
                str: 'hello',
                num: 123,
                bool: true,
                err: new Error('returned error instance'),
                obj: { toString: () => 'bad' },
                undef: undefined,
                nul: null,
              };
              return map[args.value as string];
            },
          },
          intTest: {
            type: GraphQLInt,
            args: { mode: { type: GraphQLString } },
            resolve: (_p, args) => {
              const map: Record<string, unknown> = {
                ok: 42,
                negZero: -0,
                max: 2147483647,
                min: -2147483648,
                overflow: 2147483648,
                float: 1.5,
                nan: Number.NaN,
                inf: Number.POSITIVE_INFINITY,
                strInt: '12',
                boolTrue: true,
              };
              return map[args.mode as string];
            },
          },
          floatTest: {
            type: GraphQLFloat,
            args: { mode: { type: GraphQLString } },
            resolve: (_p, args) => {
              const map: Record<string, unknown> = {
                ok: 3.14,
                nan: Number.NaN,
                inf: Number.POSITIVE_INFINITY,
                strFloat: '2.5',
              };
              return map[args.mode as string];
            },
          },
          boolTest: {
            type: GraphQLBoolean,
            args: { mode: { type: GraphQLString } },
            resolve: (_p, args) => {
              const map: Record<string, unknown> = {
                t: true,
                f: false,
                one: 1,
                bad: 'not-bool',
              };
              return map[args.mode as string];
            },
          },
          idTest: {
            type: GraphQLID,
            args: { mode: { type: GraphQLString } },
            resolve: (_p, args) => {
              const map: Record<string, unknown> = {
                str: 'abc',
                int: 99,
                bigSafe: 9007199254740991,
                badFloat: 1.5,
                valueOf: { valueOf: () => 'coerced-id' },
              };
              return map[args.mode as string];
            },
          },
          enumTest: {
            type: StatusEnum,
            args: { mode: { type: GraphQLString } },
            resolve: (_p, args) => {
              const map: Record<string, unknown> = {
                active: 1,
                inactive: 0,
                pending: 'pending',
                invalid: 999,
              };
              return map[args.mode as string];
            },
          },
          upperTest: {
            type: UpperScalar,
            args: { mode: { type: GraphQLString } },
            resolve: (_p, args) => {
              if (args.mode === 'ok') return 'abc';
              if (args.mode === 'nullOut') return 'RETURN_NULL';
              return 12345;
            },
          },
          user: {
            type: UserType,
            args: {
              id: { type: new GraphQLNonNull(GraphQLID) },
              filter: { type: FilterInput },
            },
            resolve: (_p, args) => {
              const userObj = {
                id: args.id,
                name: `User-${args.id}-${(args.filter as { tag?: string; limit?: number } | undefined)?.tag ?? 'none'}-${(args.filter as { limit?: number } | undefined)?.limit ?? 'nolimit'}`,
                optionalNote: undefined,
                age: 30,
                rating: 4.5,
                active: true,
                status: 1,
                upper: 'hello',
                profile: {
                  bio: 'Engineer',
                  score: 100,
                  requiredBio: args.id === 'bad-profile' ? null : 'ReqBio',
                  asyncRequired: args.id === 'async-bad-profile' ? 'THROW' : 'AsyncOk',
                },
                requiredProfile: {
                  bio: 'Req',
                  score: 50,
                  requiredBio: args.id === 'bubble-root' ? null : 'Ok',
                  asyncRequired: 'Ok',
                },
                greet(
                  this: { name: string },
                  methodArgs: { prefix?: string },
                  ctx: { suffix?: string },
                  info: GraphQLResolveInfo
                ) {
                  return `${methodArgs.prefix} ${this.name} ${ctx?.suffix ?? ''} (${info.fieldName})`.trim();
                },
                get throwingGetter() {
                  throw new Error('getter exploded');
                },
              };
              return userObj;
            },
          },
          requiredUser: {
            type: new GraphQLNonNull(UserType),
            args: { fail: { type: GraphQLBoolean } },
            resolve: (_p, args) =>
              args.fail
                ? null
                : {
                    id: 'u1',
                    name: 'Ada',
                    requiredProfile: { bio: 'b', score: 1, requiredBio: null, asyncRequired: 'ok' },
                  },
          },
          noInfoField: {
            type: GraphQLString,
            args: { x: { type: GraphQLString } },
            resolve: noInfoResolver,
          },
          restResolver: {
            type: GraphQLString,
            resolve: restParamResolver,
          },
          infoCheck: {
            type: GraphQLString,
            args: { v: { type: GraphQLString } },
            resolve: (_p, args, _c, info) => {
              const rawVars = info.variableValues as unknown as Record<string, unknown>;
              const varMap =
                rawVars &&
                typeof rawVars === 'object' &&
                'coerced' in rawVars &&
                rawVars.coerced &&
                typeof rawVars.coerced === 'object'
                  ? (rawVars.coerced as Record<string, unknown>)
                  : rawVars;
              return JSON.stringify({
                args,
                fieldName: info.fieldName,
                parentType: info.parentType.name,
                path: info.path,
                opName: info.operation.name?.value ?? null,
                varKeys: Object.keys(varMap),
                hasRoot: info.rootValue !== undefined,
              });
            },
          },
          nodes: {
            type: new GraphQLList(NodeInterface),
            resolve: () => [
              { id: '1', label: 'Rex', bark: 'woof' },
              { id: '2', label: 'Whiskers', meow: 'purr' },
              { __typename: 'Dog', id: '3', label: 'Spot', bark: 'arf' },
            ],
          },
          pets: {
            type: new GraphQLList(PetUnion),
            resolve: () => [
              { id: '1', label: 'Buddy', bark: 'woof' },
              { id: '2', label: 'Mittens', meow: 'meow' },
            ],
          },
          entities: {
            type: new GraphQLList(EntityUnion),
            resolve: () => [
              { __typename: 'Product', sku: 'SKU-1', title: 'Widget' },
              { __typename: 'Dog', id: 'd1', label: 'Fido', bark: 'bow' },
            ],
          },
          customUnion: {
            type: CustomResolvedUnion,
            args: { kind: { type: GraphQLString } },
            resolve: (_p, args) => {
              if (args.kind === 'badObj') {
                return { kind: 'Dog', id: '1', label: 'NotADog' }; // fails Dog.isTypeOf
              }
              if (args.kind === 'nullKind') {
                return { kind: null };
              }
              if (args.kind === 'unknownKind') {
                return { kind: 'Alien' };
              }
              if (args.kind === 'scalarKind') {
                return { kind: 'String' };
              }
              if (args.kind === 'wrongMember') {
                return { kind: 'Product' };
              }
              if (args.kind === 'numKind') {
                return { kind: 42 };
              }
              return { kind: args.kind, id: '1', label: 'Rex', bark: 'woof' };
            },
          },
          listField: {
            type: new GraphQLList(GraphQLString),
            args: { mode: { type: GraphQLString } },
            resolve: (_p, args) => {
              if (args.mode === 'string') return 'not-a-list';
              if (args.mode === 'set') return new Set(['a', 'b', 'c']);
              if (args.mode === 'gen') {
                return (function* () {
                  yield 'g1';
                  yield Promise.resolve('g2');
                  yield 'g3';
                })();
              }
              if (args.mode === 'asyncGen') {
                return (async function* () {
                  yield 'ag1';
                  yield 'ag2';
                })();
              }
              if (args.mode === 'asyncGenThrow') {
                return (async function* () {
                  yield 'ok';
                  throw new Error('async iter boom');
                })();
              }
              if (args.mode === 'mixedAsync') {
                return [Promise.resolve('p1'), Promise.reject(new Error('item reject')), 's3'];
              }
              return ['x', null, 'z'];
            },
          },
          nestedMatrix: {
            type: new GraphQLList(new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString)))),
            args: { failAt: { type: GraphQLString } },
            resolve: (_p, args) => {
              if (args.failAt === 'sync') {
                return [
                  ['a', 'b'],
                  ['c', null],
                ];
              }
              if (args.failAt === 'async') {
                return [
                  [Promise.resolve('a'), Promise.resolve('b')],
                  [Promise.resolve('c'), Promise.reject(new Error('matrix async boom'))],
                ];
              }
              return [
                ['a', 'b'],
                ['c', 'd'],
              ];
            },
          },
          nullableInnerMatrix: {
            type: new GraphQLList(new GraphQLList(new GraphQLNonNull(GraphQLString))),
            resolve: () => [
              ['ok', null],
              ['still', 'good'],
            ],
          },
          nonNullList: {
            type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
            args: { fail: { type: GraphQLBoolean } },
            resolve: (_p, args) => (args.fail ? ['ok', null] : ['a', 'b']),
          },
          siblingNullableErr: {
            type: GraphQLString,
            resolve: () => {
              throw new Error('nullable err');
            },
          },
          siblingNonNullErr: {
            type: new GraphQLNonNull(GraphQLString),
            resolve: () => {
              throw new Error('non-null err');
            },
          },
          asyncNullableErr: {
            type: GraphQLString,
            resolve: async () => {
              throw new Error('async nullable err');
            },
          },
          asyncNonNullErr: {
            type: new GraphQLNonNull(GraphQLString),
            resolve: async () => {
              throw new Error('async non-null err');
            },
          },
          promiseArrayWithNullAndReject: {
            type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
            resolve: () => [null, Promise.reject(new Error('trailing rejected promise'))],
          },
        },
      }),
      mutation: new GraphQLObjectType({
        name: 'Mutation',
        fields: {
          step1NonNull: {
            type: new GraphQLNonNull(GraphQLString),
            args: { fail: { type: GraphQLBoolean }, returnNull: { type: GraphQLBoolean } },
            resolve: async (_p, args, ctx: { log?: string[] }) => {
              ctx?.log?.push('step1-start');
              await Bun.sleep(5);
              ctx?.log?.push('step1-end');
              if (args.fail) {
                throw new Error('step1 exploded');
              }
              if (args.returnNull) {
                return null;
              }
              return 's1';
            },
          },
          step1Nullable: {
            type: GraphQLString,
            args: { fail: { type: GraphQLBoolean } },
            resolve: async (_p, args, ctx: { log?: string[] }) => {
              ctx?.log?.push('step1Nullable');
              if (args.fail) {
                throw new Error('step1 nullable fail');
              }
              return 's1n';
            },
          },
          step2: {
            type: GraphQLString,
            resolve: (_p, _a, ctx: { log?: string[] }) => {
              ctx?.log?.push('step2');
              return 's2';
            },
          },
        },
      }),
    });

    it('matches graphql-js on null-prototype response objects, __proto__ alias, and constructor op/fragment names', async () => {
      const result = await expectParity(
        schema,
        `query constructor {
          __typename
          __proto__: ok
          ...constructor
        }
        fragment constructor on Query {
          rootEcho
        }`,
        { operationName: 'constructor', rootValue: { rootEcho: 'from-root' } }
      );
      expect(Object.getPrototypeOf(result.data)).toBeNull();
      expect((result.data as Record<string, unknown>).__proto__).toBe('yes');
      expect((Object.prototype as Record<string, unknown>).ok).toBeUndefined();
    });

    it('matches graphql-js on variable coercion success and failure (without data property)', async () => {
      await expectParity(
        schema,
        `query GetUser($id: ID!, $filter: FilterInput) {
          user(id: $id, filter: $filter) { id name optionalNote age rating active status upper }
        }`,
        { variableValues: { id: '42', filter: { tag: 'vip' } } }
      );

      // Missing required variable -> { errors } WITHOUT data key!
      const badVarResult = await expectParity(schema, `query MissingVar($id: ID!) { user(id: $id) { id } }`, {
        variableValues: { id: null },
      });
      expect('data' in badVarResult).toBe(false);
      expect(badVarResult.errors?.length).toBeGreaterThan(0);

      // Wrong type for variable
      const wrongTypeResult = await expectParity(
        schema,
        `query WrongVar($filter: FilterInput) { user(id: "1", filter: $filter) { id } }`,
        { variableValues: { filter: { limit: 'not-an-int' } } }
      );
      expect('data' in wrongTypeResult).toBe(false);
    });

    it('matches graphql-js on merged nested selection sets and fragment spreads', async () => {
      await expectParity(
        schema,
        `query Merged {
          user(id: "7") { id name }
          user(id: "7") {
            age
            profile { bio }
          }
          ...UserPart
        }
        fragment UserPart on Query {
          user(id: "7") {
            profile { score }
            greet(prefix: "Hello")
          }
        }`,
        { contextValue: { suffix: '!' } }
      );
    });

    it('matches graphql-js on throwing getters, callable methods, rest-param resolvers, and GRAPHQL_NO_INFO_SYMBOL', async () => {
      await expectParity(
        schema,
        `query Resolvers($v: String) {
          user(id: "1") {
            greet
            throwingGetter
            optionalNote
          }
          restResolver
          infoCheck(v: $v)
        }`,
        { variableValues: { v: 'hello' }, rootValue: { rootEcho: 'r' }, contextValue: { suffix: 'world' } }
      );

      // Verify GRAPHQL_NO_INFO_SYMBOL skips info in compiled executor
      const doc = parse('{ noInfoField(x: "abc") }');
      const plan = compileOperationPlan(gql, schema, doc, getSelectedOperation(doc));
      const res = await executeCompiledPlan(plan!, { contextValue: { tag: 'ctx' } });
      expect(res).toEqual({ data: Object.assign(Object.create(null), { noInfoField: 'abc:ctx:no-info' }) });
    });

    it('matches graphql-js across built-in scalar fast paths, fallback coercions, custom scalars, and enums', async () => {
      for (const mode of ['str', 'num', 'bool', 'err', 'obj', 'undef', 'nul']) {
        await expectParity(schema, `query ($m: String) { scalarTest(value: $m) }`, { variableValues: { m: mode } });
      }
      for (const mode of ['ok', 'negZero', 'max', 'min', 'overflow', 'float', 'nan', 'inf', 'strInt', 'boolTrue']) {
        await expectParity(schema, `query ($m: String) { intTest(mode: $m) }`, { variableValues: { m: mode } });
      }
      for (const mode of ['ok', 'nan', 'inf', 'strFloat']) {
        await expectParity(schema, `query ($m: String) { floatTest(mode: $m) }`, { variableValues: { m: mode } });
      }
      for (const mode of ['t', 'f', 'one', 'bad']) {
        await expectParity(schema, `query ($m: String) { boolTest(mode: $m) }`, { variableValues: { m: mode } });
      }
      for (const mode of ['str', 'int', 'bigSafe', 'badFloat', 'valueOf']) {
        await expectParity(schema, `query ($m: String) { idTest(mode: $m) }`, { variableValues: { m: mode } });
      }
      for (const mode of ['active', 'inactive', 'pending', 'invalid']) {
        await expectParity(schema, `query ($m: String) { enumTest(mode: $m) }`, { variableValues: { m: mode } });
      }
      for (const mode of ['ok', 'nullOut', 'bad']) {
        await expectParity(schema, `query ($m: String) { upperTest(mode: $m) }`, { variableValues: { m: mode } });
      }
    });

    it('matches graphql-js on interfaces, unions, resolveType, async isTypeOf, and __typename (_Entity)', async () => {
      await expectParity(
        schema,
        `{
          nodes {
            __typename
            id
            label
            ... on Dog { bark }
            ... on Cat { meow }
          }
          pets {
            __typename
            ... on Node { id }
            ... on Dog { bark }
            ... on Cat { meow }
          }
          entities {
            __typename
            ... on Product { sku title }
            ... on Dog { id bark }
          }
          syncResolved: customUnion(kind: "Dog") { __typename ... on Dog { id bark } }
          asyncResolved: customUnion(kind: "asyncDog") { __typename ... on Dog { id bark } }
        }`
      );

      for (const badKind of ['badObj', 'nullKind', 'unknownKind', 'scalarKind', 'wrongMember', 'numKind']) {
        const doc = parse(`query ($k: String) { customUnion(kind: $k) { __typename ... on Dog { id } } }`);
        const plan = compileOperationPlan(gql, schema, doc, getSelectedOperation(doc));
        const compiled = await executeCompiledPlan(plan!, { variableValues: { k: badKind } });
        const reference = await execute({ schema, document: doc, variableValues: { k: badKind } });
        expect(compiled.data).toEqual(reference.data);
        expect(compiled.errors?.length).toBe(reference.errors?.length);
        expect(compiled.errors?.[0]?.path).toEqual(reference.errors?.[0]?.path);
      }
    });

    it('matches graphql-js on arrays, string rejection, sync/async iterables, and nested NonNull lists', async () => {
      for (const mode of ['arr', 'string', 'set', 'gen', 'mixedAsync']) {
        await expectParity(schema, `query ($m: String) { listField(mode: $m) }`, { variableValues: { m: mode } });
      }
      const asyncGenRes = await expectV17Parity(schema, `query ($m: String) { listField(mode: $m) }`, {
        variableValues: { m: 'asyncGen' },
      });
      expect(asyncGenRes.errors).toBeUndefined();
      expect(asyncGenRes.data).toEqual(Object.assign(Object.create(null), { listField: ['ag1', 'ag2'] }));

      const asyncThrowRes = await expectV17Parity(schema, `query ($m: String) { listField(mode: $m) }`, {
        variableValues: { m: 'asyncGenThrow' },
      });
      expect(asyncThrowRes.data).toEqual(Object.assign(Object.create(null), { listField: null }));
      expect(asyncThrowRes.errors?.[0]?.message).toBe('async iter boom');

      await expectParity(schema, `{ nestedMatrix }`);
      await expectParity(schema, `{ nestedMatrix(failAt: "sync") }`);
      await expectParity(schema, `{ nestedMatrix(failAt: "async") }`);
      await expectParity(schema, `{ nullableInnerMatrix }`);
      await expectParity(schema, `{ nonNullList(fail: false) }`);
      await expectParity(schema, `{ nonNullList(fail: true) }`);
    });

    it('matches graphql-js NonNull bubbling without any UnhandledPromiseRejection', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        await expectParity(schema, `{ siblingNullableErr siblingNonNullErr ok }`);
        await expectParity(schema, `{ asyncNullableErr asyncNonNullErr }`);
        await expectParity(schema, `{ user(id: "bad-profile") { id profile { requiredBio } } }`);
        await expectParity(schema, `{ user(id: "async-bad-profile") { id profile { asyncRequired } } }`);
        await expectParity(schema, `{ user(id: "bubble-root") { id requiredProfile { requiredBio } } }`);
        await expectParity(schema, `{ requiredUser(fail: true) { id } }`);
        await expectParity(schema, `{ requiredUser(fail: false) { id requiredProfile { requiredBio } } }`);
        const trailingRejectRes = await expectV17Parity(schema, `{ promiseArrayWithNullAndReject }`);
        expect(trailingRejectRes.data).toEqual(
          Object.assign(Object.create(null), { promiseArrayWithNullAndReject: null })
        );
        expect(trailingRejectRes.errors?.length).toBe(1);
        await Bun.sleep(10);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('executes root mutations strictly serially and aborts on NonNull failure while continuing on nullable failure', async () => {
      // Serial ordering check
      const orderLog: string[] = [];
      const orderResult = await expectParity(schema, `mutation { step1NonNull step2 }`, {
        contextValue: { log: orderLog },
      });
      expect(orderResult.data).toEqual(Object.assign(Object.create(null), { step1NonNull: 's1', step2: 's2' }));
      // Note: expectParity ran both compiled and reference -> check compiled alone for exact log!
      const soloLog: string[] = [];
      const doc = parse(`mutation { step1NonNull step2 }`);
      const plan = compileOperationPlan(gql, schema, doc, getSelectedOperation(doc));
      await executeCompiledPlan(plan!, { contextValue: { log: soloLog } });
      expect(soloLog).toEqual(['step1-start', 'step1-end', 'step2']);

      // NonNull mutation #1 throws -> step2 MUST NOT execute!
      const abortThrowLog: string[] = [];
      const failDoc = parse(`mutation { step1NonNull(fail: true) step2 }`);
      const failPlan = compileOperationPlan(gql, schema, failDoc, getSelectedOperation(failDoc));
      const failRes = await executeCompiledPlan(failPlan!, { contextValue: { log: abortThrowLog } });
      expect(abortThrowLog).toEqual(['step1-start', 'step1-end']);
      expect(failRes.data).toBeNull();
      expect(failRes.errors?.[0]?.message).toBe('step1 exploded');

      // NonNull mutation #1 returns null -> step2 MUST NOT execute!
      const abortNullLog: string[] = [];
      const nullDoc = parse(`mutation { step1NonNull(returnNull: true) step2 }`);
      const nullPlan = compileOperationPlan(gql, schema, nullDoc, getSelectedOperation(nullDoc));
      const nullRes = await executeCompiledPlan(nullPlan!, { contextValue: { log: abortNullLog } });
      expect(abortNullLog).toEqual(['step1-start', 'step1-end']);
      expect(nullRes.data).toBeNull();
      expect(nullRes.errors?.[0]?.message).toContain('Cannot return null for non-nullable field');

      // Nullable mutation #1 fails -> step2 MUST still execute!
      const continueLog: string[] = [];
      const contDoc = parse(`mutation { step1Nullable(fail: true) step2 }`);
      const contPlan = compileOperationPlan(gql, schema, contDoc, getSelectedOperation(contDoc));
      const contRes = await executeCompiledPlan(contPlan!, { contextValue: { log: continueLog } });
      expect(continueLog).toEqual(['step1Nullable', 'step2']);
      expect(contRes.data).toEqual(Object.assign(Object.create(null), { step1Nullable: null, step2: 's2' }));
      expect(contRes.errors?.[0]?.message).toBe('step1 nullable fail');
    });
  });

  describe('abortSignal, fallback detection, and graphql@16 compatibility', () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          fast: { type: GraphQLString, resolve: () => 'fast' },
          slow: {
            type: GraphQLString,
            resolve: async () => {
              await Bun.sleep(100);
              return 'done';
            },
          },
          slowStream: {
            type: new GraphQLList(GraphQLString),
            resolve: () =>
              (async function* () {
                yield 'a';
                await Bun.sleep(100);
                yield 'b';
              })(),
          },
        },
      }),
      subscription: new GraphQLObjectType({
        name: 'Subscription',
        fields: {
          ticks: { type: GraphQLInt },
        },
      }),
    });

    it('honors already-aborted and mid-flight AbortSignal in compiled plan', async () => {
      const fastDoc = parse('{ fast }');
      const fastPlan = compileOperationPlan(gql, schema, fastDoc, getSelectedOperation(fastDoc));
      const alreadyAborted = new AbortController();
      alreadyAborted.abort(new Error('already aborted'));
      expect(() => executeCompiledPlan(fastPlan!, { abortSignal: alreadyAborted.signal })).toThrow('already aborted');

      const slowDoc = parse('{ slow }');
      const slowPlan = compileOperationPlan(gql, schema, slowDoc, getSelectedOperation(slowDoc));
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('mid-flight abort')), 10);

      let caught: unknown;
      try {
        await executeCompiledPlan(slowPlan!, { abortSignal: controller.signal });
      } catch (err) {
        caught = err;
      }
      expect(isAbortedExecutionError(caught, gql)).toBe(true);

      const streamDoc = parse('{ slowStream }');
      const streamPlan = compileOperationPlan(gql, schema, streamDoc, getSelectedOperation(streamDoc));
      const streamCtrl = new AbortController();
      setTimeout(() => streamCtrl.abort(new Error('stream abort')), 10);
      let streamCaught: unknown;
      try {
        await executeCompiledPlan(streamPlan!, { abortSignal: streamCtrl.signal });
      } catch (err) {
        streamCaught = err;
      }
      expect(isAbortedExecutionError(streamCaught, gql)).toBe(true);

      // Verify helper without AbortedGraphQLExecutionError (graphql@16 shape)
      const v16LikeGql = { ...gql, AbortedGraphQLExecutionError: undefined } as unknown as typeof gql;
      const fallbackErr = createAbortedExecutionError(v16LikeGql, 'timeout');
      expect(fallbackErr.name).toBe('AbortedGraphQLExecutionError');
      expect(isAbortedExecutionError(fallbackErr, v16LikeGql)).toBe(true);
      expect(isAbortedExecutionError(null)).toBe(false);
    });

    it('returns null (fallback to graphql-js execute) for directives, introspection, subscriptions, fragment variables, and missing root type', () => {
      const directivesDoc = parse('query ($s: Boolean!) { fast @skip(if: $s) }');
      expect(compileOperationPlan(gql, schema, directivesDoc, getSelectedOperation(directivesDoc))).toBeNull();

      const includeDoc = parse('{ fast @include(if: true) }');
      expect(compileOperationPlan(gql, schema, includeDoc, getSelectedOperation(includeDoc))).toBeNull();

      const schemaIntrospection = parse('{ __schema { queryType { name } } }');
      expect(
        compileOperationPlan(gql, schema, schemaIntrospection, getSelectedOperation(schemaIntrospection))
      ).toBeNull();

      const typeIntrospection = parse('{ __type(name: "Query") { name } }');
      expect(compileOperationPlan(gql, schema, typeIntrospection, getSelectedOperation(typeIntrospection))).toBeNull();

      const subDoc = parse('subscription { ticks }');
      expect(compileOperationPlan(gql, schema, subDoc, getSelectedOperation(subDoc))).toBeNull();

      // Missing mutation root type
      const missingMutDoc = parse('mutation { fast }');
      expect(compileOperationPlan(gql, schema, missingMutDoc, getSelectedOperation(missingMutDoc))).toBeNull();

      // Synthetic graphql@17 fragment variable definitions
      const fragDoc = parse('{ ...F } fragment F on Query { fast }');
      const syntheticFragDoc = {
        ...fragDoc,
        definitions: fragDoc.definitions.map((d) =>
          d.kind === 'FragmentDefinition' ? { ...d, variableDefinitions: [{ kind: 'VariableDefinition' }] } : d
        ),
      } as unknown as DocumentNode;
      expect(compileOperationPlan(gql, schema, syntheticFragDoc, getSelectedOperation(syntheticFragDoc))).toBeNull();
    });

    it('supports graphql@16 getVariableValues `{ coerced }` return shape', async () => {
      const v16Schema = new GraphQLSchema({
        query: new GraphQLObjectType({
          name: 'Query',
          fields: {
            echo: {
              type: GraphQLString,
              args: { msg: { type: new GraphQLNonNull(GraphQLString) } },
              resolve: (_p, args) => String(args.msg),
            },
          },
        }),
      });
      const v16Peer = {
        ...gql,
        getVariableValues: (_s: unknown, _defs: unknown, inputs: Record<string, unknown>) => ({
          coerced: Object.assign(Object.create(null), inputs),
        }),
        getArgumentValues: (_def: unknown, _node: unknown, vars: Record<string, unknown>) =>
          Object.assign(Object.create(null), { msg: vars?.msg }),
      } as unknown as typeof gql;

      const doc = parse('query ($msg: String!) { echo(msg: $msg) }');
      const plan = compileOperationPlan(v16Peer, v16Schema, doc, getSelectedOperation(doc));
      expect(plan).not.toBeNull();
      const result = await executeCompiledPlan(plan!, { variableValues: { msg: 'v16-ok' } });
      expect(result).toEqual({ data: Object.assign(Object.create(null), { echo: 'v16-ok' }) });
    });

    it('prevents UnhandledPromiseRejection when a sibling aborts synchronously while another sibling is pending', async () => {
      const ac = new AbortController();
      const abortSchema = new GraphQLSchema({
        query: new GraphQLObjectType({
          name: 'Query',
          fields: {
            a: {
              type: GraphQLString,
              resolve: async () => {
                await Bun.sleep(10);
                return 'late';
              },
            },
            b: {
              type: GraphQLString,
              resolve: () => {
                ac.abort(new Error('sync sibling abort'));
                return 'aborted';
              },
            },
          },
        }),
      });

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const doc = parse('{ a b }');
        const plan = compileOperationPlan(gql, abortSchema, doc, getSelectedOperation(doc));
        expect(plan).not.toBeNull();

        let caught: unknown;
        try {
          await executeCompiledPlan(plan!, { abortSignal: ac.signal });
        } catch (err) {
          caught = err;
        }
        expect(isAbortedExecutionError(caught, gql)).toBe(true);

        await Bun.sleep(30);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('isolates nulled subtree errors and never mutates result.errors after completion', async () => {
      const SubType = new GraphQLObjectType({
        name: 'Sub',
        fields: {
          slowNullableFail: {
            type: GraphQLString,
            resolve: async () => {
              await Bun.sleep(20);
              throw new Error('sub-slow-nullable');
            },
          },
          syncNonNullFail: {
            type: new GraphQLNonNull(GraphQLString),
            resolve: () => {
              throw new Error('sub-sync-nonnull');
            },
          },
        },
      });
      const isolationSchema = new GraphQLSchema({
        query: new GraphQLObjectType({
          name: 'Query',
          fields: {
            sub: { type: SubType, resolve: () => ({}) },
            slowSibling: {
              type: GraphQLString,
              resolve: async () => {
                await Bun.sleep(40);
                return 'ok';
              },
            },
            slowNullableFail: {
              type: GraphQLString,
              resolve: async () => {
                await Bun.sleep(25);
                throw new Error('root-slow-nullable');
              },
            },
            fastNonNullFail: {
              type: new GraphQLNonNull(GraphQLString),
              resolve: async () => {
                await Bun.sleep(5);
                throw new Error('root-fast-nonnull');
              },
            },
          },
        }),
      });

      // Case 1: { sub { slowNullableFail syncNonNullFail } slowSibling }
      const r1 = await expectV17Parity(isolationSchema, '{ sub { slowNullableFail syncNonNullFail } slowSibling }');
      expect(r1.data).toEqual(Object.assign(Object.create(null), { sub: null, slowSibling: 'ok' }));
      expect(r1.errors?.map((e) => e.message)).toEqual(['sub-sync-nonnull']);
      await Bun.sleep(35);
      expect(r1.errors?.length).toBe(1);

      // Case 2: { slowNullableFail fastNonNullFail }
      const r2 = await expectV17Parity(isolationSchema, '{ slowNullableFail fastNonNullFail }');
      expect(r2.data).toBeNull();
      expect(r2.errors?.map((e) => e.message)).toEqual(['root-fast-nonnull']);
      await Bun.sleep(35);
      expect(r2.errors?.length).toBe(1);
    });

    it('safely formats Object.create(null) values in scalar, isTypeOf, resolveType, and abort error paths', async () => {
      const NullReturningScalar = new GraphQLScalarType({
        name: 'NullReturning',
        serialize: () => undefined,
      });

      const SyncStrictObj = new GraphQLObjectType({
        name: 'SyncStrictObj',
        isTypeOf: () => false,
        fields: { id: { type: GraphQLString } },
      });

      const AsyncStrictObj = new GraphQLObjectType({
        name: 'AsyncStrictObj',
        isTypeOf: async () => false,
        fields: { id: { type: GraphQLString } },
      });

      const NullProtoUnion = new GraphQLUnionType({
        name: 'NullProtoUnion',
        types: [SyncStrictObj],
        resolveType: () => Object.create(null),
      });

      const nullProtoSchema = new GraphQLSchema({
        query: new GraphQLObjectType({
          name: 'Query',
          fields: {
            badScalar: { type: NullReturningScalar, resolve: () => Object.create(null) },
            badSyncObj: { type: SyncStrictObj, resolve: () => Object.create(null) },
            badAsyncObj: { type: AsyncStrictObj, resolve: () => Object.create(null) },
            badUnion: { type: NullProtoUnion, resolve: () => Object.create(null) },
            frozenVars: {
              type: GraphQLBoolean,
              resolve: (_p, _a, _c, info) => {
                const vars = info.variableValues as unknown as Record<string, unknown>;
                const coerced = vars && typeof vars === 'object' && 'coerced' in vars ? vars.coerced : undefined;
                return Object.isFrozen(vars) && (coerced === undefined || Object.isFrozen(coerced));
              },
            },
          },
        }),
      });

      const doc = parse(
        '{ badScalar badSyncObj { id } badAsyncObj { id } badUnion { ... on SyncStrictObj { id } } frozenVars }'
      );
      const plan = compileOperationPlan(gql, nullProtoSchema, doc, getSelectedOperation(doc));
      expect(plan).not.toBeNull();

      const res = await executeCompiledPlan(plan!);
      expect((res.data as Record<string, unknown>).frozenVars).toBe(true);
      const errors = res.errors ?? [];
      expect(errors.length).toBe(4);
      const byPath = new Map<string, string>();
      for (const err of errors) {
        expect(err.message).not.toContain('No default value');
        byPath.set(String(err.path?.[0] ?? ''), err.message);
      }
      const expectedScalarMethod = isGraphQL17Plus ? 'coerceOutputValue' : 'serialize';
      expect(byPath.get('badScalar')).toBe(
        `Expected \`NullReturning.${expectedScalarMethod}({})\` to return non-nullable value, returned: undefined`
      );
      expect(byPath.get('badSyncObj')).toBe('Expected value of type "SyncStrictObj" but got: {}.');
      expect(byPath.get('badAsyncObj')).toBe('Expected value of type "AsyncStrictObj" but got: {}.');
      const expectedUnionSuffix = isGraphQL17Plus ? ', which is not a valid Object type name.' : '.';
      expect(byPath.get('badUnion')).toBe(
        `Abstract type "NullProtoUnion" must resolve to an Object type at runtime for field "Query.badUnion" with value {}, received "{}"${expectedUnionSuffix}`
      );

      // Verify exact parity with graphql-js execute() on Object.create(null).
      const refRes = await execute({ schema: nullProtoSchema, document: doc });
      const refByPath = new Map<string, string>();
      for (const err of refRes.errors ?? []) {
        refByPath.set(String(err.path?.[0] ?? ''), err.message);
      }
      expect(byPath).toEqual(refByPath);

      const v16LikeGql = { ...gql, AbortedGraphQLExecutionError: undefined } as unknown as typeof gql;
      const nullProtoAbort = createAbortedExecutionError(v16LikeGql, Object.create(null));
      expect(nullProtoAbort.name).toBe('AbortedGraphQLExecutionError');
      expect(nullProtoAbort.message).toBe('[Object: null prototype]');
    });

    it('formats rejected values identically to graphql-js inspect() across value kinds and survives hostile values (VEC-136)', async () => {
      class CustomBox {
        label = 'box';
      }
      const circular: Record<string, unknown> = { a: 1 };
      circular.self = circular;
      const sharedLeaf = { x: 1 };
      const selfToJson: Record<string, unknown> = {};
      selfToJson.toJSON = () => selfToJson;
      const toJsonObject = {
        toJSON() {
          return { ok: true };
        },
      };
      const toJsonString = {
        toJSON() {
          return 'CUSTOM_TAG';
        },
      };
      function namedFn() {}
      const anonFn = (() => () => {})();
      const nullProtoWithProps = Object.assign(Object.create(null) as Record<string, unknown>, {
        kind: 'other',
        id: 6,
      });
      const sparseArray: unknown[] = [];
      sparseArray[0] = 1;
      sparseArray[2] = 3;

      const parityCases: ReadonlyArray<readonly [string, unknown]> = [
        ['plainObj', { kind: 'other', id: 6, label: 'other 6' }],
        ['emptyObj', {}],
        ['nullProtoProps', nullProtoWithProps],
        ['nestedDepth', { a: { b: { c: 1 } } }],
        ['deepClass', { a: { b: new CustomBox() } }],
        ['deepArray', [[[1]]]],
        ['emptyArr', []],
        ['arr11', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
        ['arr12', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]],
        ['sparseArr', sparseArray],
        ['circular', circular],
        ['sharedLeaf', { left: sharedLeaf, right: sharedLeaf }],
        ['date', new Date('2025-01-01T00:00:00.000Z')],
        ['toJsonStr', toJsonString],
        ['toJsonObj', toJsonObject],
        ['toJsonSelf', selfToJson],
        ['namedFn', namedFn],
        ['anonFn', anonFn],
        ['symbol', Symbol('tag')],
        ['bigint', 42n],
        ['str', 'hello\n"world"'],
        ['num', 42],
        ['bool', true],
        ['nullVal', { nested: null }],
        ['undefVal', { nested: undefined }],
      ];

      const RejectedObj = new GraphQLObjectType({
        name: 'RejectedObj',
        isTypeOf: () => false,
        fields: { id: { type: GraphQLString } },
      });
      const AsyncRejectedObj = new GraphQLObjectType({
        name: 'AsyncRejectedObj',
        isTypeOf: async () => false,
        fields: { id: { type: GraphQLString } },
      });
      const NullScalar = new GraphQLScalarType({
        name: 'NullScalar',
        serialize: () => null,
      });
      const BadResolveUnion = new GraphQLUnionType({
        name: 'BadResolveUnion',
        types: [RejectedObj],
        resolveType: (value) => (value as { badType?: unknown }).badType as string,
      });

      const fields: Record<
        string,
        {
          type: typeof RejectedObj | typeof AsyncRejectedObj | typeof NullScalar | typeof BadResolveUnion;
          resolve: () => unknown;
        }
      > = {};
      for (const [name, val] of parityCases) {
        fields[name] = { type: RejectedObj, resolve: () => val };
      }
      fields.asyncRejected = { type: AsyncRejectedObj, resolve: () => ({ id: 9, nested: { a: [1, 2] } }) };
      fields.badScalarObj = { type: NullScalar, resolve: () => ({ secret: 'x', count: 2 }) };
      fields.badUnionObj = {
        type: BadResolveUnion,
        resolve: () => ({ kind: 'item', badType: { wrong: 1 } }),
      };
      fields.badUnionTypeObj = {
        type: BadResolveUnion,
        resolve: () => ({ kind: 'item', badType: RejectedObj }),
      };

      const paritySchema = new GraphQLSchema({
        query: new GraphQLObjectType({ name: 'Query', fields }),
      });

      const selections = [
        ...parityCases.map(([name]) => `${name} { id }`),
        'asyncRejected { id }',
        'badScalarObj',
        'badUnionObj { ... on RejectedObj { id } }',
        'badUnionTypeObj { ... on RejectedObj { id } }',
      ].join(' ');
      const doc = parse(`{ ${selections} }`);
      const plan = compileOperationPlan(gql, paritySchema, doc, getSelectedOperation(doc));
      expect(plan).not.toBeNull();

      const compiled = await executeCompiledPlan(plan!);
      const reference = await execute({ schema: paritySchema, document: doc });

      const mapErrors = (errs: readonly { path?: readonly (string | number)[]; message: string }[] | undefined) =>
        new Map((errs ?? []).map((e) => [String(e.path?.[0] ?? ''), e.message]));

      const compiledMap = mapErrors(compiled.errors);
      const refMap = mapErrors(reference.errors);
      expect(compiledMap.size).toBe(parityCases.length + 4);
      expect(compiledMap).toEqual(refMap);
      expect(compiledMap.get('plainObj')).toBe(
        'Expected value of type "RejectedObj" but got: { kind: "other", id: 6, label: "other 6" }.'
      );
      expect(compiledMap.get('circular')).toBe(
        'Expected value of type "RejectedObj" but got: { a: 1, self: [Circular] }.'
      );
      expect(compiledMap.get('arr11')).toBe(
        'Expected value of type "RejectedObj" but got: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, ... 1 more item].'
      );
      expect(compiledMap.get('arr12')).toBe(
        'Expected value of type "RejectedObj" but got: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, ... 2 more items].'
      );
      expect(compiledMap.get('deepClass')).toBe(
        'Expected value of type "RejectedObj" but got: { a: { b: [CustomBox] } }.'
      );

      // Verify graphql@16 resolveType non-string / GraphQLObjectType formatting via a v16-shaped peer.
      const v16Peer = { ...gql, versionInfo: { ...gql.versionInfo, major: 16 } } as unknown as typeof gql;
      const v16Doc = parse(
        '{ badUnionObj { ... on RejectedObj { id } } badUnionTypeObj { ... on RejectedObj { id } } }'
      );
      const v16Plan = compileOperationPlan(v16Peer, paritySchema, v16Doc, getSelectedOperation(v16Doc));
      const v16Res = await executeCompiledPlan(v16Plan!);
      const v16Map = mapErrors(v16Res.errors);
      expect(v16Map.get('badUnionObj')).toBe(
        'Abstract type "BadResolveUnion" must resolve to an Object type at runtime for field "Query.badUnionObj" with value { kind: "item", badType: { wrong: 1 } }, received "{ wrong: 1 }".'
      );
      expect(v16Map.get('badUnionTypeObj')).toBe(
        'Support for returning GraphQLObjectType from resolveType was removed in graphql-js@16.0.0 please return type name instead.'
      );

      // Hostile / unreadable values (VEC-148 invariant) must never crash formatValueForError.
      const revocableObj = Proxy.revocable({}, {});
      revocableObj.revoke();
      const revocableFn = Proxy.revocable(() => {}, {});
      revocableFn.revoke();
      const throwingAllTraps = new Proxy(
        {},
        {
          get() {
            throw new Error('get boom');
          },
          ownKeys() {
            throw new Error('ownKeys boom');
          },
          getOwnPropertyDescriptor() {
            throw new Error('desc boom');
          },
          getPrototypeOf() {
            throw new Error('proto boom');
          },
        }
      );
      const throwingEntries = {
        get bad() {
          throw new Error('getter boom');
        },
      };
      const throwingToJson = {
        toJSON() {
          throw new Error('toJSON boom');
        },
      };
      const infiniteToJson = (): Record<string, unknown> => ({
        toJSON() {
          return infiniteToJson();
        },
      });
      const throwingTagObj = Object.defineProperties(
        {},
        {
          [Symbol.toStringTag]: {
            get() {
              throw new Error('tag boom');
            },
          },
          bad: {
            enumerable: true,
            get() {
              throw new Error('prop boom');
            },
          },
        }
      );
      const throwingFnName = Object.defineProperty(() => {}, 'name', {
        get() {
          throw new Error('fn name boom');
        },
      });
      const throwingArrLen = new Proxy([] as unknown[], {
        get(target, prop, receiver) {
          if (prop === 'length') throw new Error('length boom');
          return Reflect.get(target, prop, receiver);
        },
      });
      const throwingArrElem = new Proxy([1, 2], {
        get(target, prop, receiver) {
          if (prop === '1') throw new Error('elem boom');
          return Reflect.get(target, prop, receiver);
        },
      });
      const revocableArr = Proxy.revocable([] as unknown[], {});
      revocableArr.revoke();

      const throwingNonThenProxy = new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'then') return undefined;
            throw new Error('get boom');
          },
          ownKeys() {
            throw new Error('ownKeys boom');
          },
          getOwnPropertyDescriptor() {
            throw new Error('desc boom');
          },
          getPrototypeOf() {
            throw new Error('proto boom');
          },
        }
      );

      const hostileCases: ReadonlyArray<readonly [string, unknown]> = [
        ['nestedRevokedObj', { inner: revocableObj.proxy }],
        ['nestedRevokedFn', { inner: revocableFn.proxy }],
        ['nestedRevokedArr', { inner: revocableArr.proxy }],
        ['nestedThrowingAllTraps', { inner: throwingAllTraps }],
        ['throwingNonThenProxy', throwingNonThenProxy],
        ['throwingEntries', throwingEntries],
        ['throwingToJson', throwingToJson],
        ['infiniteToJson', infiniteToJson()],
        ['throwingTagObj', throwingTagObj],
        ['throwingFnName', throwingFnName],
        ['throwingArrLen', throwingArrLen],
        ['throwingArrElem', throwingArrElem],
      ];

      const hostileFields: Record<
        string,
        { type: typeof RejectedObj | typeof GraphQLString | typeof BadResolveUnion; resolve: () => unknown }
      > = {
        ok: { type: GraphQLString, resolve: () => 'survived' },
        hostileResolveType: {
          type: BadResolveUnion,
          resolve: () => ({ badType: throwingNonThenProxy }),
        },
      };
      for (const [name, val] of hostileCases) {
        hostileFields[name] = { type: RejectedObj, resolve: () => val };
      }

      const hostileSchema = new GraphQLSchema({
        query: new GraphQLObjectType({ name: 'Query', fields: hostileFields }),
      });
      const hostileDoc = parse(
        `{ ok hostileResolveType { ... on RejectedObj { id } } ${hostileCases.map(([n]) => `${n} { id }`).join(' ')} }`
      );
      const hostilePlan = compileOperationPlan(v16Peer, hostileSchema, hostileDoc, getSelectedOperation(hostileDoc));
      const hostileRes = await executeCompiledPlan(hostilePlan!);
      expect((hostileRes.data as Record<string, unknown>).ok).toBe('survived');
      const hostileErrMap = mapErrors(hostileRes.errors);
      expect(hostileErrMap.size).toBe(hostileCases.length + 1);
      for (const [name] of hostileCases) {
        expect(hostileErrMap.get(name)).toMatch(/^Expected value of type "RejectedObj" but got: .+\.$/);
      }
      expect(hostileErrMap.get('throwingFnName')).toBe('Expected value of type "RejectedObj" but got: [function].');
      expect(hostileErrMap.get('throwingArrLen')).toBe('Expected value of type "RejectedObj" but got: [Array].');
      expect(hostileErrMap.get('throwingArrElem')).toBe('Expected value of type "RejectedObj" but got: [1, [Object]].');
    });
  });

  describe('performance sanity on 500-row object list', () => {
    it('executes a 500-row list synchronously and faster than graphql-js execute()', () => {
      const RowType = new GraphQLObjectType({
        name: 'Row',
        fields: {
          id: { type: new GraphQLNonNull(GraphQLID) },
          name: { type: new GraphQLNonNull(GraphQLString) },
          email: { type: new GraphQLNonNull(GraphQLString) },
          age: { type: GraphQLInt },
          active: { type: GraphQLBoolean },
        },
      });
      const rows = Array.from({ length: 500 }, (_, i) => ({
        id: String(i + 1),
        name: `User ${i + 1}`,
        email: `user${i + 1}@example.com`,
        age: 20 + (i % 50),
        active: i % 2 === 0,
      }));
      const listSchema = new GraphQLSchema({
        query: new GraphQLObjectType({
          name: 'Query',
          fields: {
            rows: {
              type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(RowType))),
              resolve: () => rows,
            },
          },
        }),
      });

      const doc = parse('{ rows { id name email age active } }');
      const plan = compileOperationPlan(gql, listSchema, doc, getSelectedOperation(doc));
      expect(plan).not.toBeNull();

      // Warm up JIT
      for (let i = 0; i < 5; i += 1) {
        executeCompiledPlan(plan!);
        execute({ schema: listSchema, document: doc });
      }

      // Alternate rounds of each executor and compare the fastest round of each, so a preemption
      // or GC pause during one round (common on a loaded machine) can't decide the comparison.
      const rounds = 7;
      const iterations = 25;
      let compiledMs = Number.POSITIVE_INFINITY;
      let refMs = Number.POSITIVE_INFINITY;
      let lastCompiled: ExecutionResult | Promise<ExecutionResult> | undefined;
      let lastRef: ExecutionResult | Promise<ExecutionResult> | undefined;
      for (let round = 0; round < rounds; round += 1) {
        const t0 = performance.now();
        for (let i = 0; i < iterations; i += 1) {
          lastCompiled = executeCompiledPlan(plan!);
        }
        compiledMs = Math.min(compiledMs, (performance.now() - t0) / iterations);

        const t1 = performance.now();
        for (let i = 0; i < iterations; i += 1) {
          lastRef = execute({ schema: listSchema, document: doc });
        }
        refMs = Math.min(refMs, (performance.now() - t1) / iterations);
      }

      expect(lastCompiled).not.toBeInstanceOf(Promise);
      expect(JSON.stringify(lastCompiled)).toBe(JSON.stringify(lastRef));
      if (timingChecksEnabled) {
        expect(compiledMs).toBeLessThan(refMs);
      }
    });
  });
});

describe('guardResolver', () => {
  const info = {} as GraphQLResolveInfo;
  const raise = (value: unknown): never => {
    throw value;
  };
  const caught = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (error) {
      return error;
    }
    throw new Error('did not throw');
  };
  const rejection = async (promise: unknown): Promise<unknown> => {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error('did not reject');
  };

  // @behaviour GQL-ERR-012
  it('passes results through and hands graphql-js every thrown value in a form locatedError() can read', async () => {
    expect(guardResolver(gql, () => 'value')(undefined, {}, undefined, info)).toBe('value');
    expect(await guardResolver(gql, async () => 'value')(undefined, {}, undefined, info)).toBe('value');

    for (const { label, value } of [{ label: 'an Error', value: new Error('boom') }, ...UNPRINTABLE]) {
      const sync = caught(() => guardResolver(gql, () => raise(value))(undefined, {}, undefined, info));
      const async = await rejection(guardResolver(gql, async () => raise(value))(undefined, {}, undefined, info));
      for (const handed of [sync, async]) {
        // The value itself when graphql-js can read it, or else an Error carrying it.
        const carried = handed === value ? value : (handed as { thrownValue?: unknown }).thrownValue;
        expect({ label, carried: carried === value }).toEqual({ label, carried: true });
        expect(gql.locatedError(handed, undefined, ['field']).path).toEqual(['field']);
      }
    }
    // An Error graphql-js can read reaches it as it was thrown.
    const readable = new Error('boom');
    expect(caught(() => guardResolver(gql, () => raise(readable))(undefined, {}, undefined, info))).toBe(readable);
  });

  // @behaviour GQL-ERR-012
  it('guards createAbortedExecutionError and isAbortedExecutionError against unreadable Proxies and throwing getters', () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const throwingNameErr = Object.defineProperty(new Error('secret'), 'name', {
      get() {
        throw new Error('name boom');
      },
    });
    const throwingMsgErr = Object.defineProperty(new Error('secret'), 'message', {
      get() {
        throw new Error('message boom');
      },
    });
    const throwingHasProxy = new Proxy(
      {},
      {
        has() {
          throw new Error('has boom');
        },
        get() {
          throw new Error('get boom');
        },
      }
    );

    for (const hostile of [revocable.proxy, throwingNameErr, throwingMsgErr, throwingHasProxy]) {
      expect(isAbortedExecutionError(hostile, gql)).toBe(false);
      const aborted = createAbortedExecutionError(gql, hostile);
      expect(aborted).toBeInstanceOf(Error);
      expect(typeof aborted.message).toBe('string');
      // Also test the v16 fallback path (without AbortedGraphQLExecutionError)
      const v16Peer = { ...gql, AbortedGraphQLExecutionError: undefined } as unknown as typeof gql;
      const v16Aborted = createAbortedExecutionError(v16Peer, hostile);
      expect(v16Aborted.name).toBe('AbortedGraphQLExecutionError');
      expect(isAbortedExecutionError(v16Aborted, v16Peer)).toBe(true);
    }
  });

  // @behaviour GQL-ERR-012
  it('supports Proxy resolvers with throwing has/get traps and avoids peer binding leaks across handlers', async () => {
    const { createGraphQLHandler } = await import('../../../src/graphql/handler');
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    let mode = 'ok';
    const proxyResolver = new Proxy(
      () => {
        if (mode === 'throw') {
          throw revocable.proxy;
        }
        return 'from-proxy';
      },
      {
        has() {
          throw new Error('has trap boom');
        },
        get() {
          throw new Error('get trap boom');
        },
      }
    );
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString, resolve: () => 'ok' },
          proxied: { type: GraphQLString, resolve: proxyResolver },
        },
      }),
    });

    const peerCalls: string[] = [];
    const makePeer = (tag: string) =>
      ({
        ...gql,
        locatedError: (raw: unknown, nodes: unknown, path: readonly (string | number)[]) => {
          peerCalls.push(tag);
          return gql.locatedError(raw, nodes as never, path);
        },
      }) as typeof gql;

    const handlerA = createGraphQLHandler({ schema, graphql: makePeer('A'), compiledExecution: false });
    const handlerB = createGraphQLHandler({ schema, graphql: makePeer('B'), compiledExecution: false });
    const compiledHandler = createGraphQLHandler({ schema, compiledExecution: true });

    const req = () => ({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ ok proxied }' }),
      }),
    });

    expect(await (await compiledHandler(req())).json()).toEqual({ data: { ok: 'ok', proxied: 'from-proxy' } });
    expect(await (await handlerA(req())).json()).toEqual({ data: { ok: 'ok', proxied: 'from-proxy' } });

    mode = 'throw';
    peerCalls.length = 0;
    const resB = await handlerB(req());
    expect(resB.status).toBe(200);
    expect(peerCalls).toContain('B');
    expect(peerCalls).not.toContain('A');

    peerCalls.length = 0;
    const resA = await handlerA(req());
    expect(resA.status).toBe(200);
    expect(peerCalls).toContain('A');
    expect(peerCalls).not.toContain('B');
  });

  // @behaviour GQL-ERR-012
  it('handles resolvers returning Proxies with throwing then or getPrototypeOf traps on compiled plan', async () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const throwingThen = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            throw new Error('then boom');
          }
          return undefined;
        },
      }
    );
    const throwingGetProto = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proto boom');
        },
      }
    );
    const Custom = new GraphQLScalarType({
      name: 'PassThrough',
      serialize: (v) => (v === 'nullish' ? null : v),
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString, resolve: () => 'fine' },
          retRevoked: { type: GraphQLString, resolve: () => revocable.proxy },
          retThen: { type: GraphQLString, resolve: () => throwingThen },
          retProto: { type: GraphQLString, resolve: () => throwingGetProto },
          propRevoked: { type: GraphQLString },
          scalarNull: { type: Custom, resolve: () => 'nullish' },
          scalarRevoked: { type: Custom, resolve: () => revocable.proxy },
          listHostile: { type: new GraphQLList(GraphQLString), resolve: () => ['ok', throwingThen] },
        },
      }),
    });

    const doc = parse('{ ok retRevoked retThen retProto propRevoked scalarNull listHostile }');
    const plan = compileOperationPlan(gql, schema, doc, getSelectedOperation(doc));
    expect(plan).not.toBeNull();
    const result = await executeCompiledPlan(plan!, { rootValue: { propRevoked: revocable.proxy } });
    expect(result.data).toEqual({
      ok: 'fine',
      retRevoked: null,
      retThen: null,
      retProto: null,
      propRevoked: null,
      scalarNull: null,
      listHostile: ['ok', null],
    });
    expect(result.errors?.map((e) => e.path)).toEqual([
      ['retRevoked'],
      ['retThen'],
      ['retProto'],
      ['propRevoked'],
      ['scalarNull'],
      ['listHostile', 1],
    ]);
  });

  // @behaviour GQL-ERR-012
  it('guards resolveType, isTypeOf, custom scalar hooks, iterables, and list items on execute() fallback', async () => {
    const { createGraphQLHandler } = await import('../../../src/graphql/handler');
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const throwingGet = new Proxy(
      {},
      {
        get() {
          throw new Error('trap boom');
        },
      }
    );
    const throwingMessageErr = Object.defineProperty(new Error('hidden'), 'message', {
      get() {
        throw new Error('msg boom');
      },
    });

    let scalarErr: unknown = revocable.proxy;
    const CustomIn = new GraphQLScalarType({
      name: 'CustomIn',
      serialize: () => {
        throw revocable.proxy;
      },
      parseValue: () => {
        throw scalarErr;
      },
      parseLiteral: () => {
        throw scalarErr;
      },
      ...(isGraphQL17Plus
        ? {
            coerceInputValue: () => {
              throw scalarErr;
            },
            coerceInputLiteral: () => {
              throw scalarErr;
            },
          }
        : {}),
    });
    const Obj = new GraphQLObjectType({
      name: 'Obj',
      isTypeOf: () => {
        throw revocable.proxy;
      },
      fields: { v: { type: GraphQLString } },
    });
    const GoodObj = new GraphQLObjectType({
      name: 'GoodObj',
      fields: { v: { type: GraphQLString } },
    });
    const Union = new GraphQLUnionType({
      name: 'U',
      types: [GoodObj],
      resolveType: () => Promise.reject(revocable.proxy),
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString, resolve: () => 'fine' },
          echo: { type: GraphQLString, args: { x: { type: CustomIn } }, resolve: () => 'ok' },
          outScalar: { type: CustomIn, resolve: () => 'raw' },
          obj: { type: Obj, resolve: () => ({ v: 'x' }) },
          union: { type: Union, resolve: () => ({ v: 'x' }) },
          asyncProxy: { type: GraphQLString, resolve: async () => throwingGet },
          retErr: { type: GraphQLString, resolve: () => throwingMessageErr },
          listItems: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ['ok', Promise.reject(revocable.proxy), revocable.proxy, throwingMessageErr],
          },
          syncGen: {
            type: new GraphQLList(GraphQLString),
            resolve: () =>
              (function* () {
                yield 'a';
                throw revocable.proxy;
              })(),
          },
          badSyncIter: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.iterator]() {
                throw revocable.proxy;
              },
            }),
          },
          asyncGen: {
            type: new GraphQLList(GraphQLString),
            resolve: () =>
              (async function* () {
                yield 'a';
                throw revocable.proxy;
              })(),
          },
          badAsyncIter: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.asyncIterator]() {
                throw revocable.proxy;
              },
            }),
          },
        },
      }),
    });

    const handler = createGraphQLHandler({ schema, maskErrors: true, compiledExecution: false });
    const post = (body: Record<string, unknown>) =>
      handler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
          body: JSON.stringify(body),
        }),
      });

    const res = await post({
      query:
        '{ ok outScalar obj { v } union { ... on GoodObj { v } } asyncProxy retErr listItems syncGen badSyncIter asyncGen badAsyncIter }',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown>; errors?: Array<{ path?: unknown[] }> };
    expect(body.data).toEqual({
      ok: 'fine',
      outScalar: null,
      obj: null,
      union: null,
      asyncProxy: null,
      retErr: null,
      listItems: ['ok', null, null, null],
      syncGen: null,
      badSyncIter: null,
      asyncGen: null,
      badAsyncIter: null,
    });
    expect(body.errors?.length).toBe(12);

    // Custom scalar input coercion: GraphQLError (preserved), primitive, empty-msg Error, and unreadable Proxy
    const inputCases: ReadonlyArray<readonly [unknown, string]> = [
      [new gql.GraphQLError('custom gql err'), 'custom gql err'],
      ['primitive-err', 'Argument "x" has invalid value.'],
      [new Error(''), 'Argument "x" has invalid value.'],
      [revocable.proxy, 'Argument "x" has invalid value.'],
    ];
    for (let i = 0; i < inputCases.length; i += 1) {
      const [val, expectedMsg] = inputCases[i]!;
      scalarErr = val;
      const litRes = await post({ query: `{ echo(x: "case-${i}") }` });
      expect(litRes.status).toBe(400);
      const litBody = (await litRes.json()) as { errors: Array<{ message: string }> };
      expect(litBody.errors[0]?.message).toBe(expectedMsg);
    }
    scalarErr = revocable.proxy;
    const varRes = await post({
      query: 'query ($v: CustomIn) { echo(x: $v) }',
      variables: { v: 'bad' },
    });
    expect(varRes.status).toBe(400);
    expect(((await varRes.json()) as { errors: Array<{ message: string }> }).errors[0]?.message).toBe(
      'Variable "$v" got invalid value.'
    );
  });

  // @behaviour GQL-ERR-012
  it('guards throwing done/value/return on sync and async iterators and preserves custom options.graphql peer across external callbacks', async () => {
    const { createGraphQLHandler } = await import('../../../src/graphql/handler');
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const throwRevoked = (): never => {
      throw revocable.proxy;
    };

    // External callback queue scheduled outside AsyncLocalStorage (simulates external timer / event queue losing ALS)
    let flushThenables: Array<() => void> = [];
    const scheduleOutsideAls = (cb: () => void) => {
      flushThenables.push(cb);
    };
    const makeExternalThenable = <T>(produce: () => { ok: true; value: T } | { ok: false; error: unknown }) => ({
      // oxlint-disable-next-line unicorn/no-thenable -- intentionally testing a custom thenable whose callback runs outside ALS
      then(onFulfilled?: (v: T) => unknown, onRejected?: (e: unknown) => unknown) {
        return new Promise((resolve, reject) => {
          scheduleOutsideAls(() => {
            const outcome = produce();
            try {
              if (outcome.ok) {
                resolve(onFulfilled ? onFulfilled(outcome.value) : outcome.value);
              } else {
                resolve(onRejected ? onRejected(outcome.error) : Promise.reject(outcome.error));
              }
            } catch (err) {
              reject(err);
            }
          });
        });
      },
    });

    const peerEvents: string[] = [];
    const customPeer = {
      ...gql,
      isListType: ((type: unknown) => {
        peerEvents.push('isListType');
        return gql.isListType(type);
      }) as typeof gql.isListType,
      locatedError: ((raw: unknown, nodes: unknown, path: readonly (string | number)[]) => {
        peerEvents.push('locatedError');
        return gql.locatedError(raw, nodes as never, path);
      }) as typeof gql.locatedError,
    } as typeof gql;

    const Good = new GraphQLObjectType({
      name: 'Good',
      fields: { name: { type: GraphQLString } },
    });
    const AsyncUnion = new GraphQLUnionType({
      name: 'AsyncUnion',
      types: [Good],
      resolveType: () =>
        makeExternalThenable<string>(() => ({ ok: false, error: revocable.proxy })) as unknown as Promise<string>,
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString, resolve: () => 'fine' },
          syncDoneThrows: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.iterator]: () => ({
                next: () => ({
                  get done() {
                    return throwRevoked();
                  },
                  value: undefined,
                }),
              }),
            }),
          },
          syncValueThrows: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.iterator]: () => ({
                next: () => ({
                  done: false,
                  get value() {
                    return throwRevoked();
                  },
                }),
              }),
            }),
          },
          syncReturnThrows: {
            type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
            resolve: () => ({
              [Symbol.iterator]: () => {
                let yielded = false;
                return {
                  next: () => {
                    if (yielded) {
                      return { done: true as const, value: undefined };
                    }
                    yielded = true;
                    return { done: false as const, value: null };
                  },
                  return: () => throwRevoked(),
                };
              },
            }),
          },
          asyncDoneThrows: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.asyncIterator]: () => ({
                next: async () => ({
                  get done() {
                    return throwRevoked();
                  },
                  value: undefined,
                }),
              }),
            }),
          },
          asyncValueThrows: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.asyncIterator]: () => ({
                next: async () => ({
                  done: false,
                  get value() {
                    return throwRevoked();
                  },
                }),
              }),
            }),
          },
          asyncReturnThrows: {
            type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
            resolve: () => ({
              [Symbol.asyncIterator]: () => {
                let yielded = false;
                return {
                  next: async () => {
                    if (yielded) {
                      return { done: true as const, value: undefined };
                    }
                    yielded = true;
                    return { done: false as const, value: null };
                  },
                  return: () => throwRevoked(),
                };
              },
            }),
          },
          thenableList: {
            type: new GraphQLList(GraphQLString),
            resolve: () =>
              makeExternalThenable(() => ({
                ok: true as const,
                value: ['a', Promise.reject(revocable.proxy)],
              })),
          },
          thenableUnion: {
            type: AsyncUnion,
            resolve: () => ({ name: 'x' }),
          },
        },
      }),
    });

    for (const compiledExecution of [false, true]) {
      flushThenables = [];
      peerEvents.length = 0;
      const handler = createGraphQLHandler({ schema, graphql: customPeer, maskErrors: true, compiledExecution });
      const resPromise = Promise.resolve(
        handler({
          request: new Request('http://localhost/graphql', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
            body: JSON.stringify({
              query:
                '{ ok syncDoneThrows syncValueThrows syncReturnThrows asyncDoneThrows asyncValueThrows asyncReturnThrows thenableList thenableUnion { ... on Good { name } } }',
            }),
          }),
        })
      );
      // Flush external callbacks completely outside runWithGraphQLPeer's ALS context
      await Bun.sleep(5);
      while (flushThenables.length > 0) {
        const pending = flushThenables.splice(0);
        for (const fn of pending) {
          fn();
        }
        await Bun.sleep(5);
      }

      const res = await resPromise;
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Record<string, unknown>;
        errors?: Array<{ path?: unknown[]; message: string }>;
      };
      expect(body.data).toEqual({
        ok: 'fine',
        syncDoneThrows: null,
        syncValueThrows: null,
        syncReturnThrows: null,
        asyncDoneThrows: null,
        asyncValueThrows: null,
        asyncReturnThrows: null,
        thenableList: ['a', null],
        thenableUnion: null,
      });
      const rootFields = new Set((body.errors ?? []).map((e) => e.path?.[0]));
      expect([...rootFields].sort()).toEqual([
        'asyncDoneThrows',
        'asyncReturnThrows',
        'asyncValueThrows',
        'syncDoneThrows',
        'syncReturnThrows',
        'syncValueThrows',
        'thenableList',
        'thenableUnion',
      ]);
      expect(body.errors?.some((e) => JSON.stringify(e.path) === '["thenableList",1]')).toBe(true);
      expect(compiledExecution || peerEvents.includes('isListType')).toBe(true);
      expect(compiledExecution || peerEvents.includes('locatedError')).toBe(true);
    }

    // Direct early-exit return() coverage for both sync (graphql@16 for..of) and async guarded iterables.
    const listInfo = { returnType: new GraphQLList(GraphQLString) } as never;
    const guardedSync = guardResolver(gql, () => ({
      [Symbol.iterator]: () => ({
        next: () => ({ done: false, value: 'a' }),
        return: () => throwRevoked(),
      }),
    }));
    const syncIter = guardedSync(undefined, {}, {}, listInfo) as Iterable<unknown>;
    let syncReturnCaught: unknown;
    try {
      for (const _item of syncIter) {
        break;
      }
    } catch (err) {
      syncReturnCaught = err;
    }
    expect(syncReturnCaught).toBeInstanceOf(Error);
    expect((syncReturnCaught as Error).name).toBe('NonErrorThrown');

    const guardedAsync = guardResolver(gql, () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false, value: 'a' }),
        return: () => throwRevoked(),
      }),
    }));
    const asyncIter = guardedAsync(undefined, {}, {}, listInfo) as AsyncIterable<unknown>;
    let asyncReturnCaught: unknown;
    try {
      for await (const _item of asyncIter) {
        break;
      }
    } catch (err) {
      asyncReturnCaught = err;
    }
    expect(asyncReturnCaught).toBeInstanceOf(Error);
    expect((asyncReturnCaught as Error).name).toBe('NonErrorThrown');
  });
});
