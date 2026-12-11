import { describe, expect, it, spyOn } from 'bun:test';
import { ConfigurationError, isVectorError } from '../../../src/errors';
import {
  aliasLimitRule,
  analyzeDocumentLimits,
  createGraphQLHandler,
  depthLimitRule,
  noIntrospectionRule,
  requireGraphqlPeer,
  resolveGraphQLLimits,
  selectionLimitRule,
  VECTOR_DEVELOPMENT_SYMBOL,
} from '../../../src/graphql';
import { INTROSPECTION_QUERY } from '../../../src/graphql/ui/lib';
import { expectElapsedBelow, timingTest } from '../../helpers/timing';

const gql = requireGraphqlPeer();
const {
  DirectiveLocation,
  getIntrospectionQuery,
  GraphQLDirective,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  parse,
  specifiedRules,
  validate,
} = gql;

interface ErrorBody {
  data?: Record<string, unknown> | null;
  errors?: Array<{
    message: string;
    locations?: Array<{ line: number; column: number }>;
    extensions?: Record<string, unknown>;
  }>;
}

function buildLimitsTestSchema() {
  const RoleEnum = new GraphQLEnumType({
    name: 'Role',
    values: {
      ADMIN: { value: 'ADMIN' },
      MEMBER: { value: 'MEMBER' },
      GUEST: { value: 'GUEST' },
    },
  });

  const UserFilterInput = new GraphQLInputObjectType({
    name: 'UserFilter',
    fields: {
      username: { type: GraphQLString },
      email: { type: GraphQLString },
      role: { type: RoleEnum },
    },
  });

  const NodeType: InstanceType<typeof GraphQLObjectType> = new GraphQLObjectType({
    name: 'Node',
    fields: () => ({
      id: { type: GraphQLString, resolve: () => 'n1' },
      name: { type: GraphQLString, resolve: () => 'node' },
      child: { type: NodeType, resolve: () => ({}) },
    }),
  });

  const SubType = new GraphQLObjectType({
    name: 'Sub',
    fields: {
      b: { type: GraphQLString, resolve: () => 'b' },
    },
  });

  const wideLeafFields: Record<string, { type: typeof GraphQLString; resolve: () => string }> = {};
  for (let i = 0; i < 100; i += 1) {
    wideLeafFields[`f${i}`] = { type: GraphQLString, resolve: () => 'v' };
  }
  const WideType = new GraphQLObjectType({
    name: 'Wide',
    fields: wideLeafFields,
  });

  const wideRootFields: Record<string, { type: typeof WideType; resolve: () => Record<string, never> }> = {};
  for (let i = 0; i < 12; i += 1) {
    wideRootFields[`w${i}`] = { type: WideType, resolve: () => ({}) };
  }

  const repeatableTag = new GraphQLDirective({
    name: 'tag',
    locations: [DirectiveLocation.FIELD],
    isRepeatable: true,
  });

  return new GraphQLSchema({
    directives: [...gql.specifiedDirectives, repeatableTag],
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        ...wideRootFields,
        hello: {
          type: GraphQLString,
          resolve: () => 'world',
        },
        users: {
          type: new GraphQLList(GraphQLString),
          args: {
            filter: { type: UserFilterInput },
            role: { type: RoleEnum },
          },
          resolve: () => ['alice'],
        },
        nums: {
          type: GraphQLInt,
          args: {
            values: { type: new GraphQLList(GraphQLInt) },
          },
          resolve: (_p, args) => ((args.values as number[] | undefined) ?? []).length,
        },
        node: {
          type: NodeType,
          resolve: () => ({}),
        },
        a: {
          type: SubType,
          resolve: () => ({}),
        },
        slow: {
          type: GraphQLString,
          args: { ms: { type: GraphQLInt } },
          resolve: async (_p, args) => {
            await Bun.sleep(Number(args.ms ?? 80));
            return 'done';
          },
        },
      },
    }),
  });
}

function buildNestedQuery(depth: number): string {
  // depth 1 -> "{ hello }", depth 2 -> "{ node { id } }", depth N -> "{ node { child { ... { id } } } }"
  if (depth === 1) {
    return '{ hello }';
  }
  let inner = 'id';
  for (let i = 0; i < depth - 2; i += 1) {
    inner = `child { ${inner} }`;
  }
  return `{ node { ${inner} } }`;
}

function buildExactSelectionsQuery(count: number): string {
  // Each w{i} { f0 .. f98 } contributes 1 + 99 = 100 distinct non-overlapping selections (depth 2, 0 aliases)
  const parts: string[] = [];
  let remaining = count;
  let group = 0;
  while (remaining >= 2 && group < 12) {
    const leafCount = Math.min(remaining - 1, 99);
    const leaves = Array.from({ length: leafCount }, (_, idx) => `f${idx}`).join(' ');
    parts.push(`w${group} { ${leaves} }`);
    remaining -= leafCount + 1;
    group += 1;
  }
  for (let i = 0; i < remaining; i += 1) {
    parts.push('hello');
  }
  return `{ ${parts.join(' ')} }`;
}

function postGraphQL(
  handler: ReturnType<typeof createGraphQLHandler>,
  body: Record<string, unknown>,
  extraCtx?: Record<symbol, unknown>
): Response | Promise<Response> {
  const request = new Request('http://localhost/graphql', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/graphql-response+json',
    },
    body: JSON.stringify(body),
  });
  const ctx: { request: Request } & Record<symbol, unknown> = { request };
  if (extraCtx) {
    for (const sym of Object.getOwnPropertySymbols(extraCtx)) {
      ctx[sym] = extraCtx[sym];
    }
  }
  return handler(ctx);
}

describe('VEC-51 GraphQL security limits, introspection, suggestion hiding, and timeouts', () => {
  it('enforces exact default boundaries for depth, aliases, directives, selections, and tokens', async () => {
    const schema = buildLimitsTestSchema();
    const handler = createGraphQLHandler({ schema });

    // 1. Depth: 12 passes, 13 rejects with DEPTH_LIMIT_EXCEEDED
    const depth12Res = await postGraphQL(handler, { query: buildNestedQuery(12) });
    expect(depth12Res.status).toBe(200);
    const depth12Body = (await depth12Res.json()) as ErrorBody;
    expect(depth12Body.errors).toBeUndefined();

    // Inline fragments add 0 depth (12 fields + 4 inline fragments still passes!)
    const inlineDepth12 =
      '{ ... on Query { node { ... on Node { child { child { child { child { child { child { child { child { child { ... { child { id } } } } } } } } } } } } } } }';
    const inlineDepth12Res = await postGraphQL(handler, { query: inlineDepth12 });
    expect(inlineDepth12Res.status).toBe(200);

    const depth13Res = await postGraphQL(handler, { query: buildNestedQuery(13) });
    expect(depth13Res.status).toBe(400);
    const depth13Body = (await depth13Res.json()) as ErrorBody;
    expect(depth13Body.errors?.[0]?.extensions?.code).toBe('DEPTH_LIMIT_EXCEEDED');

    // 2. Aliases: 30 passes, 31 rejects with ALIAS_LIMIT_EXCEEDED
    const aliases30 = `{ ${Array.from({ length: 30 }, (_, i) => `a${i}: hello`).join(' ')} }`;
    const aliases30Res = await postGraphQL(handler, { query: aliases30 });
    expect(aliases30Res.status).toBe(200);

    const aliases31 = `{ ${Array.from({ length: 31 }, (_, i) => `a${i}: hello`).join(' ')} }`;
    const aliases31Res = await postGraphQL(handler, { query: aliases31 });
    expect(aliases31Res.status).toBe(400);
    const aliases31Body = (await aliases31Res.json()) as ErrorBody;
    expect(aliases31Body.errors?.[0]?.extensions?.code).toBe('ALIAS_LIMIT_EXCEEDED');

    // 3. Directives per field: 50 passes, 51 rejects with DIRECTIVE_LIMIT_EXCEEDED
    const dirs50 = `{ hello ${'@tag '.repeat(50)} }`;
    const dirs50Res = await postGraphQL(handler, { query: dirs50 });
    expect(dirs50Res.status).toBe(200);

    const dirs51 = `{ hello ${'@tag '.repeat(51)} }`;
    const dirs51Res = await postGraphQL(handler, { query: dirs51 });
    expect(dirs51Res.status).toBe(400);
    const dirs51Body = (await dirs51Res.json()) as ErrorBody;
    expect(dirs51Body.errors?.[0]?.extensions?.code).toBe('DIRECTIVE_LIMIT_EXCEEDED');

    // 4. Selections: 1000 passes, 1001 rejects with SELECTION_LIMIT_EXCEEDED
    const sel1000 = buildExactSelectionsQuery(1000);
    const sel1000Res = await postGraphQL(handler, { query: sel1000 });
    expect(sel1000Res.status).toBe(200);

    const sel1001 = buildExactSelectionsQuery(1001);
    const sel1001Res = await postGraphQL(handler, { query: sel1001 });
    expect(sel1001Res.status).toBe(400);
    const sel1001Body = (await sel1001Res.json()) as ErrorBody;
    expect(sel1001Body.errors?.[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');

    // 5. Tokens: 5000 passes, 5001 rejects with TOKEN_LIMIT_EXCEEDED (preserving message & locations)
    // `{` `nums` `(` `values` `:` `[` + 4991 ints + `]` `)` `}` = 5000 tokens, 1 selection, depth 1
    const tok5000 = `{ nums(values: [${'1 '.repeat(4991)}]) }`;
    const tok5000Res = await postGraphQL(handler, { query: tok5000 });
    expect(tok5000Res.status).toBe(200);
    expect(await tok5000Res.json()).toEqual({ data: { nums: 4991 } });

    const tok5001 = `{ nums(values: [${'1 '.repeat(4992)}]) }`;
    const tok5001Res = await postGraphQL(handler, { query: tok5001 });
    expect(tok5001Res.status).toBe(400);
    const tok5001Body = (await tok5001Res.json()) as ErrorBody;
    expect(tok5001Body.errors?.[0]?.message).toMatch(/Document contains more tha[nt] 5000 tokens/);
    expect(tok5001Body.errors?.[0]?.locations?.length).toBeGreaterThan(0);
    expect(tok5001Body.errors?.[0]?.extensions?.code).toBe('TOKEN_LIMIT_EXCEEDED');
  });

  // @behaviour GQL-LIMIT-007 GQL-LIMIT-009
  it('supports false and 0 disable flags for all optional limits and rejects invalid bodyBytes cleanly', async () => {
    const schema = buildLimitsTestSchema();

    // Disable with false
    const disabledFalse = createGraphQLHandler({
      schema,
      limits: {
        depth: false,
        tokens: false,
        aliases: false,
        directives: false,
        selections: false,
        executionMs: false,
      },
    });
    expect((await postGraphQL(disabledFalse, { query: buildNestedQuery(15) })).status).toBe(200);
    expect(
      (
        await postGraphQL(disabledFalse, {
          query: `{ ${Array.from({ length: 35 }, (_, i) => `a${i}: hello`).join(' ')} }`,
        })
      ).status
    ).toBe(200);
    expect((await postGraphQL(disabledFalse, { query: `{ hello ${'@tag '.repeat(55)} }` })).status).toBe(200);
    expect((await postGraphQL(disabledFalse, { query: buildExactSelectionsQuery(1005) })).status).toBe(200);
    expect((await postGraphQL(disabledFalse, { query: `{ nums(values: [${'1 '.repeat(5010)}]) }` })).status).toBe(200);

    // Disable with 0
    const disabledZero = createGraphQLHandler({
      schema,
      limits: {
        depth: 0,
        tokens: 0,
        aliases: 0,
        directives: 0,
        selections: 0,
        executionMs: 0,
      },
    });
    expect((await postGraphQL(disabledZero, { query: buildNestedQuery(15) })).status).toBe(200);
    expect(
      (
        await postGraphQL(disabledZero, {
          query: `{ ${Array.from({ length: 35 }, (_, i) => `a${i}: hello`).join(' ')} }`,
        })
      ).status
    ).toBe(200);
    expect((await postGraphQL(disabledZero, { query: `{ hello ${'@tag '.repeat(55)} }` })).status).toBe(200);
    expect((await postGraphQL(disabledZero, { query: buildExactSelectionsQuery(1005) })).status).toBe(200);
    expect((await postGraphQL(disabledZero, { query: `{ nums(values: [${'1 '.repeat(5010)}]) }` })).status).toBe(200);

    // Invalid bodyBytes throws ConfigurationError
    for (const invalidBodyBytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      let caught: unknown;
      try {
        createGraphQLHandler({ schema, limits: { bodyBytes: invalidBodyBytes } });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigurationError);
      expect(isVectorError(caught)).toBe(true);
    }

    // Invalid negative/NaN/Infinity optional limits throw ConfigurationError
    expect(() => resolveGraphQLLimits({ depth: -1 })).toThrow(ConfigurationError);
    expect(() => resolveGraphQLLimits({ aliases: Number.NaN })).toThrow(ConfigurationError);
    expect(() => resolveGraphQLLimits({ selections: Number.POSITIVE_INFINITY })).toThrow(ConfigurationError);
    expect(() => resolveGraphQLLimits({ executionMs: -5 })).toThrow(ConfigurationError);
  });

  it('exempts __schema/__type subtrees from depth while enforcing introspection toggle and other limits', async () => {
    const schema = buildLimitsTestSchema();
    const introspectionQuery = getIntrospectionQuery();

    // 1. Real getIntrospectionQuery() (15 levels deep) passes under default depth: 12 when introspection: true
    const introOn = createGraphQLHandler({ schema, introspection: true });
    const introOnRes = await postGraphQL(introOn, { query: introspectionQuery });
    expect(introOnRes.status).toBe(200);
    const introOnBody = (await introOnRes.json()) as ErrorBody;
    expect(introOnBody.errors).toBeUndefined();
    expect(introOnBody.data?.__schema).toBeDefined();

    // 2. __type deep subtree also passes under default depth: 12 when introspection: true
    const deepTypeQuery = `
      query {
        __type(name: "Query") {
          fields {
            type {
              ofType { ofType { ofType { ofType { ofType { ofType { ofType { ofType { ofType { ofType { ofType { name } } } } } } } } } } }
            }
          }
        }
      }
    `;
    const deepTypeRes = await postGraphQL(introOn, { query: deepTypeQuery });
    expect(deepTypeRes.status).toBe(200);

    // 3. Aliases, directives, and selections STILL count inside __schema subtrees!
    const introAliases = `{ __schema { ${Array.from({ length: 31 }, (_, i) => `t${i}: types { name }`).join(' ')} } }`;
    const introAliasesRes = await postGraphQL(introOn, { query: introAliases });
    expect(introAliasesRes.status).toBe(400);
    expect(((await introAliasesRes.json()) as ErrorBody).errors?.[0]?.extensions?.code).toBe('ALIAS_LIMIT_EXCEEDED');

    const introDirs = `{ __schema ${'@tag '.repeat(51)} { types { name } } }`;
    const introDirsRes = await postGraphQL(introOn, { query: introDirs });
    expect(introDirsRes.status).toBe(400);
    expect(((await introDirsRes.json()) as ErrorBody).errors?.[0]?.extensions?.code).toBe('DIRECTIVE_LIMIT_EXCEEDED');

    const introSels = `{ __schema { ${'types { name } '.repeat(501)} } }`;
    const introSelsRes = await postGraphQL(introOn, { query: introSels });
    expect(introSelsRes.status).toBe(400);
    expect(((await introSelsRes.json()) as ErrorBody).errors?.[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');

    // 4. Shared named fragment: depth-exempt under __schema, STILL depth-counted under non-introspection field!
    const sharedDeepFragmentQuery = `
      query {
        __schema { ...SharedDeep }
        node { ...SharedDeep }
      }
      fragment SharedDeep on Node {
        child { child { child { child { child { child { child { child { child { child { child { id } } } } } } } } } } }
      }
    `;
    const sharedErrors = analyzeDocumentLimits(parse(sharedDeepFragmentQuery), { depth: 12 });
    expect(sharedErrors.length).toBe(1);
    expect(sharedErrors[0]?.extensions?.code).toBe('DEPTH_LIMIT_EXCEEDED');

    // Same deep fragment ONLY under __schema passes depth limit!
    const onlyIntroFragmentQuery = `
      query {
        __schema { ...SharedDeep }
      }
      fragment SharedDeep on __Schema {
        types {
          fields {
            args {
              type {
                ofType { ofType { ofType { ofType { ofType { ofType { ofType { ofType { ofType { name } } } } } } } } }
              }
            }
          }
        }
      }
    `;
    expect(analyzeDocumentLimits(parse(onlyIntroFragmentQuery), { depth: 12 })).toEqual([]);

    // 5. introspection: false rejects getIntrospectionQuery(), __type, aliases, and fragments with INTROSPECTION_DISABLED
    const introOff = createGraphQLHandler({ schema, introspection: false });

    const blockedQueries = [
      introspectionQuery,
      '{ __type(name: "Query") { name } }',
      '{ s: __schema { queryType { name } } }',
      '{ t: __type(name: "Query") { name } }',
      'query { ...IntroFrag } fragment IntroFrag on Query { __schema { queryType { name } } }',
      'query { ... on Query { __type(name: "Query") { name } } }',
    ];
    for (const q of blockedQueries) {
      const res = await postGraphQL(introOff, { query: q });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ErrorBody;
      expect(body.errors?.[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');
    }

    // 6. __typename remains allowed when introspection: false
    const typenameRes = await postGraphQL(introOff, { query: '{ __typename node { __typename } }' });
    expect(typenameRes.status).toBe(200);
    expect(await typenameRes.json()).toEqual({ data: { __typename: 'Query', node: { __typename: 'Node' } } });
  });

  it('bounds cyclic introspection depth while allowing standard getIntrospectionQuery and Explorer INTROSPECTION_QUERY', async () => {
    const schema = buildLimitsTestSchema();
    let validateCalls = 0;
    const instrumentedPeer = {
      ...gql,
      validate: (...args: Parameters<typeof gql.validate>) => {
        validateCalls += 1;
        return gql.validate(...args);
      },
    };
    const handler = createGraphQLHandler({ schema, introspection: true, graphql: instrumentedPeer });

    // Standard introspection queries succeed under default limits.
    for (const query of [getIntrospectionQuery(), INTROSPECTION_QUERY]) {
      const res = await postGraphQL(handler, { query });
      expect(res.status).toBe(200);
      const body = (await res.json()) as ErrorBody;
      expect(body.errors).toBeUndefined();
      expect(body.data?.__schema).toBeDefined();
    }

    // Deeply nested cyclic introspection (3+ transitions across fields/inputFields/interfaces/possibleTypes)
    // is rejected with DEPTH_LIMIT_EXCEEDED BEFORE graphql.validate() runs.
    const cyclicIntrospectionQueries = [
      '{ __schema { types { fields { type { fields { type { fields { name } } } } } } } }',
      '{ __schema { types { fields { type { ofType { ofType { fields { type { fields { name } } } } } } } } } }',
      '{ __type(name: "Query") { interfaces { possibleTypes { inputFields { name } } } } }',
      'query { __schema { types { ...A } } } fragment A on __Type { fields { type { ...B } } } fragment B on __Type { interfaces { ...C } } fragment C on __Type { possibleTypes { name } }',
      'query { __schema { types { ...A } } } fragment A on __Type { fields { type { ...A } } }',
      'query { ...IntroFrag } fragment IntroFrag on Query { __schema { types { fields { type { fields { type { fields { name } } } } } } } }',
      'query { __schema { ...CycA } } fragment CycA on __Schema { types { fields { type { ...CycB } } } } fragment CycB on __Type { fields { type { ...CycA } } }',
      // Orphan fragment with cyclic introspection inside __schema
      'query { hello } fragment OrphanIntro on Query { __schema { types { fields { type { fields { type { fields { name } } } } } } } }',
      // Duplicate fragment with cyclic introspection
      'query { ...F } fragment F on __Type { name } fragment F on __Type { __schema { types { fields { type { fields { type { fields { name } } } } } } } }',
      // Cyclic SCC that itself enters __schema internally (zero non-introspection depth along cycle)
      'query { ...C1 } fragment C1 on Query { __schema { types { fields { type { ...C2 } } } } } fragment C2 on __Type { ...C1 }',
      // Cyclic SCC with cross-SCC outgoing edge to a fragment carrying cyclic introspection fields
      'query { __schema { types { ...S1 } } } fragment S1 on __Type { ...S2 ...Leaf } fragment S2 on __Type { ...S1 } fragment Leaf on __Type { fields { type { fields { type { fields { name } } } } } }',
      // Cyclic SCC whose member directly triggers cyclic introspection inside __schema
      'query { ...T1 } fragment T1 on Query { __schema { types { fields { type { fields { type { fields { name } } } } } } } ...T2 } fragment T2 on Query { ...T1 }',
      // Duplicate fragment spreading cyclic introspection fragment under __schema
      'query { ...F } fragment F on Query { hello } fragment F on Query { __schema { types { ...DeepIntro } } } fragment DeepIntro on __Type { fields { type { fields { type { fields { name } } } } } }',
    ];
    for (const query of cyclicIntrospectionQueries) {
      const beforeValidate = validateCalls;
      const res = await postGraphQL(handler, { query });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ErrorBody;
      expect(body.errors?.[0]?.extensions?.code).toBe('DEPTH_LIMIT_EXCEEDED');
      expect(body.errors?.[0]?.message).toBe('Introspection query exceeds maximum allowed cyclic depth of 2.');
      expect(validateCalls).toBe(beforeValidate);
    }

    // Exact boundary: introCycleDepth === 2 passes; regular depth === depthLimit passes;
    // benign cycles under __schema without cyclic fields pass; non-introspection cycles with `fields`
    // within depthLimit pass; depth: false disables cyclic introspection depth.
    expect(
      analyzeDocumentLimits(parse('{ __schema { types { fields { type { fields { name } } } } } }'), { depth: 12 })
    ).toEqual([]);
    expect(
      analyzeDocumentLimits(parse('{ __schema { types { fields { type { fields { name } } } } } }'), { depth: 2 })
    ).toEqual([]);
    expect(analyzeDocumentLimits(parse('{ node { id } }'), { depth: 2 })).toEqual([]);
    expect(
      analyzeDocumentLimits(
        parse(
          'query { __schema { types { ...A } } } fragment A on __Type { name ...B } fragment B on __Type { kind ...A }'
        ),
        { depth: 12 }
      )
    ).toEqual([]);
    expect(
      analyzeDocumentLimits(
        parse('query { ...A } fragment A on Query { __schema { types { ...B } } } fragment B on __Type { ...A }'),
        { depth: 12 }
      )
    ).toEqual([]);
    expect(
      analyzeDocumentLimits(
        parse(
          'query { ...A } fragment A on Node { fields { fields { fields { name } } } ...B } fragment B on Node { ...A }'
        ),
        { depth: 12 }
      )
    ).toEqual([]);
    expect(
      analyzeDocumentLimits(
        parse('{ ...UserFields } fragment UserFields on Node { fields { fields { fields { name } } } }'),
        { depth: 12 }
      )
    ).toEqual([]);
    expect(
      analyzeDocumentLimits(
        parse('{ __schema { types { fields { type { fields { type { fields { name } } } } } } } }'),
        { depth: false }
      )
    ).toEqual([]);

    // Depth offender attribution & error message distinction across multi-operation documents:
    // an earlier operation at the exact boundary (`=== limit`) must NOT be attributed as the offender,
    // and the first offending operation is attributed (not a later offending op).
    const multiDepthErrors = analyzeDocumentLimits(
      parse(
        'query AtLimit { node { id } }\nquery Bad1 { node { child { id } } }\nquery Bad2 { node { child { id } } }'
      ),
      { depth: 2 }
    );
    expect(multiDepthErrors).toHaveLength(1);
    expect(multiDepthErrors[0]?.message).toBe('Query depth exceeds maximum allowed depth of 2.');
    expect(multiDepthErrors[0]?.locations?.[0]?.line).toBe(2);

    const multiIntroErrors = analyzeDocumentLimits(
      parse(
        'query AtLimitIntro { __schema { types { fields { type { fields { name } } } } } }\nquery BadIntro1 { __schema { types { fields { type { fields { type { fields { name } } } } } } } }\nquery BadIntro2 { __schema { types { fields { type { fields { type { fields { name } } } } } } } }'
      ),
      { depth: 12 }
    );
    expect(multiIntroErrors).toHaveLength(1);
    expect(multiIntroErrors[0]?.message).toBe('Introspection query exceeds maximum allowed cyclic depth of 2.');
    expect(multiIntroErrors[0]?.locations?.[0]?.line).toBe(2);

    // When normal depth is AT the exact limit (`=== depthLimit`) while cyclic introspection exceeds its limit,
    // the error message must report the introspection cyclic depth (not general depth).
    const boundaryDepthWithCyclicIntro = analyzeDocumentLimits(
      parse('{ node { id } __schema { types { fields { type { fields { type { fields { name } } } } } } } }'),
      { depth: 2 }
    );
    expect(boundaryDepthWithCyclicIntro).toHaveLength(1);
    expect(boundaryDepthWithCyclicIntro[0]?.message).toBe(
      'Introspection query exceeds maximum allowed cyclic depth of 2.'
    );

    // Normal non-introspection query with a user field named `fields` nested 3 deep is NOT affected.
    expect(analyzeDocumentLimits(parse('{ fields { fields { fields { name } } } }'), { depth: 12 })).toEqual([]);
  });

  it('enforces limits.directives across all 6 executable directive locations before validate()', async () => {
    const schema = buildLimitsTestSchema();
    let validateCalls = 0;
    const instrumentedPeer = {
      ...gql,
      validate: (...args: Parameters<typeof gql.validate>) => {
        validateCalls += 1;
        return gql.validate(...args);
      },
    };
    const handler = createGraphQLHandler({ schema, limits: { directives: 2 }, graphql: instrumentedPeer });
    const d3 = '@tag @tag @tag';

    const overLimitLocations: Array<[string, string, string]> = [
      ['anonymous OperationDefinition', `query ${d3} { hello }`, 'Operation exceeds maximum allowed directives of 2.'],
      [
        'named OperationDefinition',
        `query MyOp ${d3} { hello }`,
        'Operation "MyOp" exceeds maximum allowed directives of 2.',
      ],
      [
        'VariableDefinition',
        `query ($x: Int ${d3}) { hello }`,
        'Variable "$x" exceeds maximum allowed directives of 2.',
      ],
      ['Field', `{ hello ${d3} }`, 'Field "hello" exceeds maximum allowed directives of 2.'],
      [
        'InlineFragment',
        `{ ... on Query ${d3} { hello } }`,
        'Inline fragment exceeds maximum allowed directives of 2.',
      ],
      [
        'FragmentSpread (defined)',
        `{ ...F ${d3} } fragment F on Query { hello }`,
        'Fragment spread "...F" exceeds maximum allowed directives of 2.',
      ],
      [
        'FragmentSpread (undefined fast path)',
        `{ ...Missing ${d3} }`,
        'Fragment spread "...Missing" exceeds maximum allowed directives of 2.',
      ],
      [
        'FragmentDefinition',
        `{ ...F } fragment F on Query ${d3} { hello }`,
        'Fragment "F" exceeds maximum allowed directives of 2.',
      ],
      [
        'Duplicate FragmentDefinition',
        `{ ...F } fragment F on Query { hello } fragment F on Query ${d3} { hello }`,
        'Fragment "F" exceeds maximum allowed directives of 2.',
      ],
      [
        'OperationDefinition with fragments present',
        `query OpWithFrag ${d3} { ...F } fragment F on Query { hello }`,
        'Operation "OpWithFrag" exceeds maximum allowed directives of 2.',
      ],
    ];

    for (const [_label, query, expectedMessage] of overLimitLocations) {
      const beforeValidate = validateCalls;
      const res = await postGraphQL(handler, { query });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ErrorBody;
      expect(body.errors?.[0]?.extensions?.code).toBe('DIRECTIVE_LIMIT_EXCEEDED');
      expect(body.errors?.[0]?.message).toBe(expectedMessage);
      expect(validateCalls).toBe(beforeValidate);
    }

    // Exact boundary (2 directives when directives: 2) and disabled (directives: false) pass on every location.
    const d2 = '@tag @tag';
    const atLimitAndDisabledQueries = [
      `query ${d2} { hello }`,
      `query ($x: Int ${d2}) { hello }`,
      `{ hello ${d2} }`,
      `{ ... on Query ${d2} { hello } }`,
      `{ ...F ${d2} } fragment F on Query { hello }`,
      `{ ...F } fragment F on Query ${d2} { hello }`,
      `{ ...F } fragment F on Query { hello } fragment F on Query ${d2} { hello }`,
    ];
    for (const query of atLimitAndDisabledQueries) {
      expect(analyzeDocumentLimits(parse(query), { directives: 2 })).toEqual([]);
      expect(analyzeDocumentLimits(parse(query), { directives: false })).toEqual([]);
    }

    // First offending node wins when multiple executable locations exceed directiveLimit.
    const inlineFirst = analyzeDocumentLimits(parse(`{ ... on Query ${d3} { hello ${d3} } }`), { directives: 2 });
    expect(inlineFirst[0]?.message).toBe('Inline fragment exceeds maximum allowed directives of 2.');
    const fieldBeforeInline = analyzeDocumentLimits(parse(`{ hello ${d3} ... on Query ${d3} { hello } }`), {
      directives: 2,
    });
    expect(fieldBeforeInline[0]?.message).toBe('Field "hello" exceeds maximum allowed directives of 2.');
    const spreadFirst = analyzeDocumentLimits(parse(`{ ...F ${d3} hello ${d3} } fragment F on Query { hello }`), {
      directives: 2,
    });
    expect(spreadFirst[0]?.message).toBe('Fragment spread "...F" exceeds maximum allowed directives of 2.');
    const fieldBeforeSpread = analyzeDocumentLimits(parse(`{ hello ${d3} ...F ${d3} } fragment F on Query { hello }`), {
      directives: 2,
    });
    expect(fieldBeforeSpread[0]?.message).toBe('Field "hello" exceeds maximum allowed directives of 2.');

    // Synthetic AST nodes with `directives: undefined` do not throw when directives limit is active.
    const syntheticDoc = {
      kind: 'Document',
      definitions: [
        {
          kind: 'OperationDefinition',
          operation: 'query',
          directives: undefined,
          variableDefinitions: [
            {
              kind: 'VariableDefinition',
              variable: { kind: 'Variable', name: { kind: 'Name', value: 'x' } },
              type: { kind: 'NamedType', name: { kind: 'Name', value: 'Int' } },
              directives: undefined,
            },
          ],
          selectionSet: {
            kind: 'SelectionSet',
            selections: [{ kind: 'Field', name: { kind: 'Name', value: 'hello' }, directives: undefined }],
          },
        },
      ],
    } as unknown as ReturnType<typeof parse>;
    expect(analyzeDocumentLimits(syntheticDoc, { directives: 2 })).toEqual([]);
  });

  it('isolates dual dev/prod validation and cache pipelines under introspection: "development"', async () => {
    const schema = buildLimitsTestSchema();
    let parseCount = 0;
    const instrumentedPeer = {
      ...gql,
      parse: (...args: Parameters<typeof gql.parse>) => {
        parseCount += 1;
        return gql.parse(...args);
      },
    };

    const handler = createGraphQLHandler({
      schema,
      graphql: instrumentedPeer,
      introspection: 'development',
    });

    const devCtx = { [VECTOR_DEVELOPMENT_SYMBOL]: true };
    const prodCtx = { [VECTOR_DEVELOPMENT_SYMBOL]: false };
    const schemaQuery = '{ __schema { queryType { name } } }';

    // 1. Warm dev validCache with __schema
    const devRes1 = await postGraphQL(handler, { query: schemaQuery }, devCtx);
    expect(devRes1.status).toBe(200);
    expect(await devRes1.json()).toEqual({ data: { __schema: { queryType: { name: 'Query' } } } });
    const parsesAfterDev1 = parseCount;

    // Dev cache hit -> zero extra parse
    const devRes2 = await postGraphQL(handler, { query: schemaQuery }, devCtx);
    expect(devRes2.status).toBe(200);
    expect(parseCount).toBe(parsesAfterDev1);

    // 2. Subsequent prod request MUST NOT receive cached dev __schema document!
    const prodRes1 = await postGraphQL(handler, { query: schemaQuery }, prodCtx);
    expect(prodRes1.status).toBe(400);
    const prodBody1 = (await prodRes1.json()) as ErrorBody;
    expect(prodBody1.errors?.[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');
    const parsesAfterProd1 = parseCount;
    expect(parsesAfterProd1).toBe(parsesAfterDev1 + 1);

    // Prod errorCache hit -> zero extra parse, and dev still succeeds!
    const prodRes2 = await postGraphQL(handler, { query: schemaQuery }, prodCtx);
    expect(prodRes2.status).toBe(400);
    expect(parseCount).toBe(parsesAfterProd1);

    const devRes3 = await postGraphQL(handler, { query: schemaQuery }, devCtx);
    expect(devRes3.status).toBe(200);

    // 3. Reverse direction: prod errorCache for { usrs } (no suggestion) vs dev errorCache (with suggestion)
    const devTypoRes = await postGraphQL(handler, { query: '{ usrs }' }, devCtx);
    expect(devTypoRes.status).toBe(400);
    const devTypoBody = (await devTypoRes.json()) as ErrorBody;
    expect(devTypoBody.errors?.[0]?.message).toContain('Did you mean');

    const prodTypoRes = await postGraphQL(handler, { query: '{ usrs }' }, prodCtx);
    expect(prodTypoRes.status).toBe(400);
    const prodTypoBody = (await prodTypoRes.json()) as ErrorBody;
    expect(prodTypoBody.errors?.[0]?.message).not.toContain('Did you mean');
  });

  it('rejects 700-repeat OverlappingFieldsCanBeMergedRule, cyclic fragments, and 30-level fragment bombs before validate(), without blowing up', async () => {
    const schema = buildLimitsTestSchema();
    let validateCalls = 0;
    const instrumentedPeer = {
      ...gql,
      validate: (...args: Parameters<typeof gql.validate>) => {
        validateCalls += 1;
        return gql.validate(...args);
      },
    };
    const handler = createGraphQLHandler({ schema, graphql: instrumentedPeer });

    // 1. 700 repeated `a { b }` -> SELECTION_LIMIT_EXCEEDED before validate() (never "Validation aborted.")
    const overlapping700 = `{ ${'a { b } '.repeat(700)} }`;
    validateCalls = 0;
    const t0 = performance.now();
    const res700 = await postGraphQL(handler, { query: overlapping700 });
    const dt700 = performance.now() - t0;
    expect(res700.status).toBe(400);
    const body700 = (await res700.json()) as ErrorBody;
    expect(body700.errors?.[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');
    expect(body700.errors?.[0]?.message).not.toContain('Validation aborted');
    expect(validateCalls).toBe(0);
    expectElapsedBelow(dt700, 250);

    // 2. 30-level ALIASED fragment bomb (F30 -> ...F29 ...F29, F1 -> { x: hello })
    let aliasedBomb = 'query { ...F30 }\nfragment F1 on Query { x: hello }\n';
    for (let i = 2; i <= 30; i += 1) {
      aliasedBomb += `fragment F${i} on Query { ...F${i - 1} ...F${i - 1} }\n`;
    }
    validateCalls = 0;
    const t1 = performance.now();
    const aliasedRes = await postGraphQL(handler, { query: aliasedBomb });
    const dtAliased = performance.now() - t1;
    expect(aliasedRes.status).toBe(400);
    const aliasedBody = (await aliasedRes.json()) as ErrorBody;
    expect(aliasedBody.errors?.[0]?.extensions?.code).toBe('ALIAS_LIMIT_EXCEEDED');
    expect(validateCalls).toBe(0);
    expectElapsedBelow(dtAliased, 250);

    // 3. 30-level UNALIASED fragment bomb (F30 -> ...F29 ...F29, F1 -> { hello })
    let unaliasedBomb = 'query { ...F30 }\nfragment F1 on Query { hello }\n';
    for (let i = 2; i <= 30; i += 1) {
      unaliasedBomb += `fragment F${i} on Query { ...F${i - 1} ...F${i - 1} }\n`;
    }
    validateCalls = 0;
    const t2 = performance.now();
    const unaliasedRes = await postGraphQL(handler, { query: unaliasedBomb });
    const dtUnaliased = performance.now() - t2;
    expect(unaliasedRes.status).toBe(400);
    const unaliasedBody = (await unaliasedRes.json()) as ErrorBody;
    expect(unaliasedBody.errors?.[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');
    expect(validateCalls).toBe(0);
    expectElapsedBelow(dtUnaliased, 250);

    // 4. Cyclic fragments (A -> B -> A) -> zero stack overflow, no blow-up
    const cyclicQuery = `
      query { ...A }
      fragment A on Query { hello ...B }
      fragment B on Query { hello ...A }
    `;
    const t3 = performance.now();
    const cyclicRes = await postGraphQL(handler, { query: cyclicQuery });
    const dtCyclic = performance.now() - t3;
    expect(cyclicRes.status).toBe(400);
    const cyclicBody = (await cyclicRes.json()) as ErrorBody;
    expect(cyclicBody.errors?.[0]?.message).toContain('Cannot spread fragment');
    expectElapsedBelow(dtCyclic, 250);

    // 5. Adversarial cyclic 30-level DAG bomb (F30 -> ...F29 ...F29, F0 -> { hello ...F30 }) -> O(V+E), no blow-up
    let cyclicBomb = 'query { ...F30 }\nfragment F0 on Query { hello ...F30 }\n';
    for (let i = 1; i <= 30; i += 1) {
      cyclicBomb += `fragment F${i} on Query { ...F${i - 1} ...F${i - 1} }\n`;
    }
    validateCalls = 0;
    const t4 = performance.now();
    const cyclicBombRes = await postGraphQL(handler, { query: cyclicBomb });
    const dtCyclicBomb = performance.now() - t4;
    expect(cyclicBombRes.status).toBe(400);
    const cyclicBombBody = (await cyclicBombRes.json()) as ErrorBody;
    expect(cyclicBombBody.errors?.[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');
    expect(validateCalls).toBe(0);
    expectElapsedBelow(dtCyclicBomb, 250);

    // 6. Cycle-safe memoization never poisons unrelated paths:
    // Evaluating A visits B which skips back-edge A (depth 0 inside A),
    // then evaluating `node { child { child { ...B } } }` MUST still see B -> A -> Depth10 = depth 13!
    const nonPoisoningQuery = `
      query {
        ...A
        node { child { child { ...B } } }
      }
      fragment A on Node { ...B ...Depth10 }
      fragment B on Node { ...A }
      fragment Depth10 on Node {
        child { child { child { child { child { child { child { child { child { id } } } } } } } } }
      }
    `;
    const poisonErrors = analyzeDocumentLimits(parse(nonPoisoningQuery), { depth: 12 });
    expect(poisonErrors.length).toBe(1);
    expect(poisonErrors[0]?.extensions?.code).toBe('DEPTH_LIMIT_EXCEEDED');

    // 7. Orphan (unreferenced) 30-level fragment bomb still rejected before validate()
    let orphanBomb = 'query { hello }\nfragment F1 on Query { hello }\n';
    for (let i = 2; i <= 30; i += 1) {
      orphanBomb += `fragment F${i} on Query { ...F${i - 1} ...F${i - 1} }\n`;
    }
    validateCalls = 0;
    const orphanRes = await postGraphQL(handler, { query: orphanBomb });
    expect(orphanRes.status).toBe(400);
    expect(((await orphanRes.json()) as ErrorBody).errors?.[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');
    expect(validateCalls).toBe(0);
  });

  it('suppresses "Did you mean" schema suggestions when introspection is off across graphql@17 and simulated graphql@16', async () => {
    const schema = buildLimitsTestSchema();
    const introOffCompiled = createGraphQLHandler({ schema, introspection: false, compiledExecution: true });
    const introOffFallback = createGraphQLHandler({ schema, introspection: false, compiledExecution: false });
    const introOn = createGraphQLHandler({ schema, introspection: true });

    // 1. Typo field `{ usrs }`
    const offFieldBody = (await (await postGraphQL(introOffCompiled, { query: '{ usrs }' })).json()) as ErrorBody;
    expect(offFieldBody.errors?.[0]?.message).toContain('Cannot query field "usrs"');
    expect(offFieldBody.errors?.[0]?.message).not.toContain('Did you mean');

    const onFieldBody = (await (await postGraphQL(introOn, { query: '{ usrs }' })).json()) as ErrorBody;
    expect(onFieldBody.errors?.[0]?.message).toContain('Did you mean "users"?');

    // 2. ScalarLeafsRule (`{ node }`) — even when graphql@17 rule ignores hideSuggestions, regex strips it!
    const offLeafBody = (await (await postGraphQL(introOffCompiled, { query: '{ node }' })).json()) as ErrorBody;
    expect(offLeafBody.errors?.[0]?.message).toContain('must have a selection of subfields');
    expect(offLeafBody.errors?.[0]?.message).not.toContain('Did you mean');

    const onLeafBody = (await (await postGraphQL(introOn, { query: '{ node }' })).json()) as ErrorBody;
    expect(onLeafBody.errors?.[0]?.message).toContain('Did you mean');

    // 3. Invalid enum & input-object variables (compiled AND fallback execution!)
    const varQuery = 'query($r: Role, $f: UserFilter) { users(role: $r, filter: $f) }';
    const badVars = { r: 'ADMN', f: { usernam: 'alice' } };

    const offCompiledVarBody = (await (
      await postGraphQL(introOffCompiled, { query: varQuery, variables: badVars })
    ).json()) as ErrorBody;
    expect(offCompiledVarBody.errors?.length).toBeGreaterThan(0);
    for (const err of offCompiledVarBody.errors ?? []) {
      expect(err.message).not.toContain('Did you mean');
    }

    const offFallbackVarBody = (await (
      await postGraphQL(introOffFallback, { query: varQuery, variables: badVars })
    ).json()) as ErrorBody;
    expect(offFallbackVarBody.errors?.length).toBeGreaterThan(0);
    for (const err of offFallbackVarBody.errors ?? []) {
      expect(err.message).not.toContain('Did you mean');
    }

    const onVarBody = (await (await postGraphQL(introOn, { query: varQuery, variables: badVars })).json()) as ErrorBody;
    expect(onVarBody.errors?.some((err) => err.message.includes('Did you mean'))).toBe(true);

    // 4. Simulated graphql@16 peer (ignores hideSuggestions in validate, getVariableValues, and execute)
    const v16Peer = {
      ...gql,
      validate: (
        s: Parameters<typeof gql.validate>[0],
        doc: Parameters<typeof gql.validate>[1],
        rules?: Parameters<typeof gql.validate>[2],
        opts?: Parameters<typeof gql.validate>[3]
      ) => gql.validate(s, doc, rules, { maxErrors: opts?.maxErrors }),
      getVariableValues: (
        s: Parameters<typeof gql.getVariableValues>[0],
        defs: Parameters<typeof gql.getVariableValues>[1],
        inputs: Parameters<typeof gql.getVariableValues>[2]
      ) => gql.getVariableValues(s, defs, inputs),
      execute: (args: Parameters<typeof gql.execute>[0] & { hideSuggestions?: boolean }) => {
        const { hideSuggestions: _ignored, ...rest } = args;
        return gql.execute(rest);
      },
    } as unknown as typeof gql;

    const v16IntroOff = createGraphQLHandler({ schema, graphql: v16Peer, introspection: false });
    const v16FieldBody = (await (await postGraphQL(v16IntroOff, { query: '{ usrs }' })).json()) as ErrorBody;
    expect(v16FieldBody.errors?.[0]?.message).toContain('Cannot query field "usrs"');
    expect(v16FieldBody.errors?.[0]?.message).not.toContain('Did you mean');

    const v16VarBody = (await (
      await postGraphQL(v16IntroOff, { query: varQuery, variables: badVars })
    ).json()) as ErrorBody;
    expect(v16VarBody.errors?.length).toBeGreaterThan(0);
    for (const err of v16VarBody.errors ?? []) {
      expect(err.message).not.toContain('Did you mean');
    }
  });

  it('enforces executionMs timeout on compiled, fallback, and graphql@16 execution and cleans up timers', async () => {
    const schema = buildLimitsTestSchema();

    // 1. Compiled execution timeout -> HTTP 504 + TIMEOUT
    const compiledTimeout = createGraphQLHandler({
      schema,
      compiledExecution: true,
      limits: { executionMs: 15 },
    });
    const compiledRes = await postGraphQL(compiledTimeout, { query: '{ slow(ms: 100) }' });
    expect(compiledRes.status).toBe(504);
    expect(await compiledRes.json()).toEqual({
      errors: [{ message: 'GraphQL execution timed out', extensions: { code: 'TIMEOUT' } }],
    });

    // 2. Fallback execution timeout -> HTTP 504 + TIMEOUT
    const fallbackTimeout = createGraphQLHandler({
      schema,
      compiledExecution: false,
      limits: { executionMs: 15 },
    });
    const fallbackRes = await postGraphQL(fallbackTimeout, { query: '{ slow(ms: 100) }' });
    expect(fallbackRes.status).toBe(504);
    expect(await fallbackRes.json()).toEqual({
      errors: [{ message: 'GraphQL execution timed out', extensions: { code: 'TIMEOUT' } }],
    });

    // 3. Simulated graphql@16 fallback (ignores abortSignal) -> HTTP 504 + TIMEOUT + zero unhandled rejections
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const v16Peer = {
        ...gql,
        AbortedGraphQLExecutionError: undefined,
        execute: (args: Parameters<typeof gql.execute>[0] & { abortSignal?: AbortSignal }) => {
          const { abortSignal: _ignored, ...rest } = args;
          return gql.execute(rest);
        },
      } as unknown as typeof gql;

      const v16Timeout = createGraphQLHandler({
        schema,
        graphql: v16Peer,
        compiledExecution: false,
        limits: { executionMs: 15 },
      });
      const v16Res = await postGraphQL(v16Timeout, { query: '{ slow(ms: 80) }' });
      expect(v16Res.status).toBe(504);
      expect(await v16Res.json()).toEqual({
        errors: [{ message: 'GraphQL execution timed out', extensions: { code: 'TIMEOUT' } }],
      });
      await Bun.sleep(90);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    // 4. Timer cleanup on fast synchronous AND fast asynchronous completion (never leaks a timer)
    const clearSpy = spyOn(globalThis, 'clearTimeout');
    try {
      const fastTimeout = createGraphQLHandler({ schema, limits: { executionMs: 60_000 } });
      clearSpy.mockClear();

      // Synchronous GET completion
      const syncRes = fastTimeout({
        request: new Request('http://localhost/graphql?query=%7Bhello%7D', { method: 'GET' }),
      });
      expect(syncRes).toBeInstanceOf(Response);
      expect(clearSpy).toHaveBeenCalledTimes(1);

      // Asynchronous POST completion
      clearSpy.mockClear();
      const asyncRes = await postGraphQL(fastTimeout, { query: '{ slow(ms: 1) }' });
      expect(asyncRes.status).toBe(200);
      expect(clearSpy).toHaveBeenCalledTimes(1);
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('rejects GET and HEAD with HTTP 405 and Allow: POST when allowGet is false', async () => {
    const schema = buildLimitsTestSchema();
    const handler = createGraphQLHandler({ schema, allowGet: false });

    const getRes = await handler({
      request: new Request('http://localhost/graphql?query=%7Bhello%7D', { method: 'GET' }),
    });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    const headRes = await handler({
      request: new Request('http://localhost/graphql?query=%7Bhello%7D', { method: 'HEAD' }),
    });
    expect(headRes.status).toBe(405);
    expect(headRes.headers.get('allow')).toBe('POST');

    const postRes = await postGraphQL(handler, { query: '{ hello }' });
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ data: { hello: 'world' } });
  });

  // @behaviour GQL-LIMIT-013
  it('works with standalone depthLimitRule, aliasLimitRule, selectionLimitRule, and noIntrospectionRule via graphql validate()', () => {
    const schema = buildLimitsTestSchema();

    // depthLimitRule
    expect(validate(schema, parse(buildNestedQuery(3)), [...specifiedRules, depthLimitRule(3)])).toEqual([]);
    const depthErrs = validate(schema, parse(buildNestedQuery(4)), [...specifiedRules, depthLimitRule(3)]);
    expect(depthErrs.length).toBe(1);
    expect(depthErrs[0]?.extensions?.code).toBe('DEPTH_LIMIT_EXCEEDED');

    // getIntrospectionQuery passes standalone depthLimitRule(12)
    expect(validate(schema, parse(getIntrospectionQuery()), [...specifiedRules, depthLimitRule(12)])).toEqual([]);

    // aliasLimitRule (both aliases and maxDirectivesPerField)
    expect(
      validate(schema, parse('{ a: hello b: hello }'), [
        ...specifiedRules,
        aliasLimitRule(2, { maxDirectivesPerField: 2 }),
      ])
    ).toEqual([]);
    const aliasErrs = validate(schema, parse('{ a: hello b: hello c: hello }'), [
      ...specifiedRules,
      aliasLimitRule(2, { maxDirectivesPerField: 2 }),
    ]);
    expect(aliasErrs.length).toBe(1);
    expect(aliasErrs[0]?.extensions?.code).toBe('ALIAS_LIMIT_EXCEEDED');

    const dirErrs = validate(schema, parse('{ hello @tag @tag @tag }'), [
      ...specifiedRules,
      aliasLimitRule(2, { maxDirectivesPerField: 2 }),
    ]);
    expect(dirErrs.length).toBe(1);
    expect(dirErrs[0]?.extensions?.code).toBe('DIRECTIVE_LIMIT_EXCEEDED');

    // selectionLimitRule
    expect(validate(schema, parse('{ hello hello hello }'), [...specifiedRules, selectionLimitRule(3)])).toEqual([]);
    const selErrs = validate(schema, parse('{ hello hello hello hello }'), [...specifiedRules, selectionLimitRule(3)]);
    expect(selErrs.length).toBe(1);
    expect(selErrs[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');

    // noIntrospectionRule
    const introErrs = validate(schema, parse('{ __schema { queryType { name } } }'), [
      ...specifiedRules,
      noIntrospectionRule,
    ]);
    expect(introErrs.length).toBe(1);
    expect(introErrs[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');
    expect(validate(schema, parse('{ __typename }'), [...specifiedRules, noIntrospectionRule])).toEqual([]);

    // Default maxDirectivesPerField = 50 on aliasLimitRule, 0 disables individual standalone rules
    expect(validate(schema, parse(`{ hello ${'@tag '.repeat(50)} }`), [aliasLimitRule(30)])).toEqual([]);
    const defaultDirErrs = validate(schema, parse(`{ hello ${'@tag '.repeat(51)} }`), [aliasLimitRule(30)]);
    expect(defaultDirErrs.length).toBe(1);
    expect(defaultDirErrs[0]?.extensions?.code).toBe('DIRECTIVE_LIMIT_EXCEEDED');
    expect(
      validate(schema, parse(`{ hello ${'@tag '.repeat(55)} }`), [aliasLimitRule(30, { maxDirectivesPerField: 0 })])
    ).toEqual([]);
    expect(validate(schema, parse(buildNestedQuery(15)), [depthLimitRule(0)])).toEqual([]);
    expect(validate(schema, parse(buildExactSelectionsQuery(50)), [selectionLimitRule(0)])).toEqual([]);
    expect(validate(schema, parse('{ a: hello b: hello }'), [aliasLimitRule(0, { maxDirectivesPerField: 0 })])).toEqual(
      []
    );
  });

  // @behaviour GQL-LIMIT-009
  it('covers analyzer edge cases: defaults, unknown spreads, duplicate fragments, self-cycles, MAX_SAFE_INTEGER saturation, and NODE_ENV fallback', async () => {
    // 1. Exact default limits
    expect(resolveGraphQLLimits()).toEqual({
      depth: 12,
      tokens: 5000,
      aliases: 30,
      directives: 50,
      selections: 1000,
      bodyBytes: 1_000_000,
      executionMs: undefined,
      maxCost: 10_000,
      defaultListSize: 10,
    });

    // 2. All limits disabled returns [] immediately
    expect(
      analyzeDocumentLimits(parse(buildNestedQuery(15)), {
        depth: false,
        aliases: false,
        directives: false,
        selections: false,
      })
    ).toEqual([]);

    // 3. Document with no operations or fragments (SDL type definition) returns []
    expect(analyzeDocumentLimits(parse('type Foo { id: ID }'), resolveGraphQLLimits())).toEqual([]);

    // 4. Unknown fragment spread does not crash
    expect(analyzeDocumentLimits(parse('{ ...DoesNotExist hello }'), resolveGraphQLLimits())).toEqual([]);

    // 5. Self-referential fragment and nested self-contained cycle spread multiple times
    const selfCycleDoc = parse(`
      query { ...Outer ...Self ...Self }
      fragment Outer on Query { ...Self ...Self }
      fragment Self on Query { hello ...Self }
    `);
    expect(analyzeDocumentLimits(selfCycleDoc, { depth: 12, selections: 100 })).toEqual([]);

    // 6. Duplicate fragment definitions: second definition is still scanned
    const dupFragDoc = parse(`
      query { ...Dup }
      fragment Dup on Query { hello }
      fragment Dup on Query { a: hello b: hello c: hello }
    `);
    const dupErrs = analyzeDocumentLimits(dupFragDoc, { aliases: 2 });
    expect(dupErrs.length).toBe(1);
    expect(dupErrs[0]?.extensions?.code).toBe('ALIAS_LIMIT_EXCEEDED');

    // 7. Saturating arithmetic with Number.MAX_SAFE_INTEGER never overflows to Infinity/NaN
    expect(
      analyzeDocumentLimits(parse('{ hello node { id } }'), {
        depth: Number.MAX_SAFE_INTEGER,
        aliases: Number.MAX_SAFE_INTEGER,
        selections: Number.MAX_SAFE_INTEGER,
      })
    ).toEqual([]);

    // 8. Default introspection: 'development' falls back to NODE_ENV when VECTOR_DEVELOPMENT_SYMBOL is absent
    const schema = buildLimitsTestSchema();
    const handler = createGraphQLHandler({ schema });
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      const prodRes = await postGraphQL(handler, { query: '{ __schema { queryType { name } } }' });
      expect(prodRes.status).toBe(400);
      expect(((await prodRes.json()) as ErrorBody).errors?.[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');

      process.env.NODE_ENV = 'development';
      const devRes = await postGraphQL(handler, { query: '{ __schema { queryType { name } } }' });
      expect(devRes.status).toBe(200);
      expect(await devRes.json()).toEqual({ data: { __schema: { queryType: { name: 'Query' } } } });
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
    }
  });

  it('defends against cyclic diamond CPU hangs, cache-poisoning bypasses, 20,000-fragment chains, token error spoofing, and invalid rule configs', async () => {
    const schema = buildLimitsTestSchema();
    const limits = resolveGraphQLLimits();

    // 1. Cyclic diamond bomb n=30 (self-loop F0 -> ...F0) -> no blow-up, SELECTION_LIMIT_EXCEEDED
    const buildCyclicDiamond = (n: number, baseFragments: string, extraFEdge = ''): string => {
      const lines = [`query { ...F${n} }`, baseFragments];
      for (let i = 1; i <= n; i += 1) {
        lines.push(`fragment A${i} on Query { ...F${i - 1} }`);
        lines.push(`fragment B${i} on Query { ...F${i - 1} }`);
        const upward = extraFEdge && i < n ? ` ...A${i + 1}` : '';
        lines.push(`fragment F${i} on Query { ...A${i} ...B${i}${upward} }`);
      }
      return lines.join('\n');
    };

    const selfLoopDiamond30 = parse(buildCyclicDiamond(30, 'fragment F0 on Query { hello ...F0 }'));
    const tSelf = performance.now();
    const selfErrs = analyzeDocumentLimits(selfLoopDiamond30, limits);
    expectElapsedBelow(performance.now() - tSelf, 250);
    expect(selfErrs.length).toBe(1);
    expect(selfErrs[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');

    // 2. Cyclic diamond bomb n=30 (2-cycle F0 -> G0 -> F0) -> no blow-up, SELECTION_LIMIT_EXCEEDED
    const twoCycleDiamond30 = parse(
      buildCyclicDiamond(30, 'fragment F0 on Query { hello ...G0 }\nfragment G0 on Query { ...F0 }')
    );
    const tTwo = performance.now();
    const twoErrs = analyzeDocumentLimits(twoCycleDiamond30, limits);
    expectElapsedBelow(performance.now() - tTwo, 250);
    expect(twoErrs.length).toBe(1);
    expect(twoErrs[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');

    // 3. Single-SCC chained diamond n=30 (F_i -> ...A_i ...B_i ...A_{i+1}, F0 -> ...A1) -> no blow-up
    const chainedDiamond30 = parse(buildCyclicDiamond(30, 'fragment F0 on Query { hello ...A1 }', 'up'));
    const tChained = performance.now();
    const chainedErrs = analyzeDocumentLimits(chainedDiamond30, limits);
    expectElapsedBelow(performance.now() - tChained, 250);
    expect(chainedErrs.length).toBe(1);
    expect(chainedErrs[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');

    // 4. True single-SCC diamond n=30 (F0 -> ...F30), tested from BOTH F30 AND F0 entry points -> no blow-up
    const singleSccBase = buildCyclicDiamond(30, 'fragment F0 on Query { hello ...F30 }');
    const singleSccFromF30 = parse(singleSccBase);
    const tScc30 = performance.now();
    const scc30Errs = analyzeDocumentLimits(singleSccFromF30, limits);
    expectElapsedBelow(performance.now() - tScc30, 250);
    expect(scc30Errs[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');

    const singleSccFromF0 = parse(singleSccBase.replace('query { ...F30 }', 'query { ...F0 }'));
    const tScc0 = performance.now();
    const scc0Errs = analyzeDocumentLimits(singleSccFromF0, limits);
    expectElapsedBelow(performance.now() - tScc0, 250);
    expect(scc0Errs[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');

    // 4b. Adversarial single-SCC diamond where every F_i also has a direct shortcut to F0 (exercises iterative forward-DAG DFS DP)
    const shortcutLines = ['query { ...F0 }', 'fragment F0 on Query { hello ...F30 }'];
    for (let i = 1; i <= 30; i += 1) {
      shortcutLines.push(`fragment A${i} on Query { ...F${i - 1} }`);
      shortcutLines.push(`fragment B${i} on Query { ...F${i - 1} }`);
      shortcutLines.push(`fragment F${i} on Query { ...A${i} ...B${i} ...F0 }`);
    }
    const tShortcut = performance.now();
    const shortcutErrs = analyzeDocumentLimits(parse(shortcutLines.join('\n')), limits);
    expectElapsedBelow(performance.now() - tShortcut, 250);
    expect(shortcutErrs[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');

    // 5. All 3 cache-poisoning topologies (A, P, N, X, Y) -> reject with exact extensions.code!
    // 5a. Depth bypass repro (limit 12, actual depth 14)
    const poisonedDepth = parse(`
      query { ...A }
      fragment A on Query { ...P  node { child { child { child { ...N } } } } }
      fragment P on Query { ...N  node { child { child { child { child { child { child { child { child { id } } } } } } } } } }
      fragment N on Query { ...X ...A }
      fragment X on Query { ...Y }
      fragment Y on Query { ...P ...X }
    `);
    const poisonedDepthErrs = analyzeDocumentLimits(poisonedDepth, { depth: 12 });
    expect(poisonedDepthErrs.length).toBe(1);
    expect(poisonedDepthErrs[0]?.extensions?.code).toBe('DEPTH_LIMIT_EXCEEDED');

    // 5b. Alias bypass repro (limit 30, 20 aliases in P reached via both P and N -> 40)
    const twentyAliases = Array.from({ length: 20 }, (_, i) => `a${i}: hello`).join(' ');
    const poisonedAliases = parse(`
      query { ...A }
      fragment A on Query { ...P ...N }
      fragment P on Query { ...N ${twentyAliases} }
      fragment N on Query { ...X ...A }
      fragment X on Query { ...Y }
      fragment Y on Query { ...P ...X }
    `);
    const poisonedAliasErrs = analyzeDocumentLimits(poisonedAliases, { aliases: 30 });
    expect(poisonedAliasErrs.length).toBe(1);
    expect(poisonedAliasErrs[0]?.extensions?.code).toBe('ALIAS_LIMIT_EXCEEDED');

    // 5c. Selection bypass repro (limit 1000, 600 selections in P reached via both P and N -> 1200)
    const sixHundredSelections = buildExactSelectionsQuery(600).slice(1, -1);
    const poisonedSelections = parse(`
      query { ...A }
      fragment A on Query { ...P ...N }
      fragment P on Query { ...N ${sixHundredSelections} }
      fragment N on Query { ...X ...A }
      fragment X on Query { ...Y }
      fragment Y on Query { ...P ...X }
    `);
    const poisonedSelErrs = analyzeDocumentLimits(poisonedSelections, { selections: 1000 });
    expect(poisonedSelErrs.length).toBe(1);
    expect(poisonedSelErrs[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');

    // 6. 20,000-fragment linear chain: iterative Tarjan never overflows the JS call stack, and the
    // walk stays linear. Linear takes about 6 ms here; a walk that is quadratic in the number of
    // fragments (e.g. a fragment lookup that scans instead of `Map.get`) takes over a second.
    const chainLines = ['query { ...C19999 }', 'fragment C0 on Query { hello }'];
    for (let i = 1; i < 20_000; i += 1) {
      chainLines.push(`fragment C${i} on Query { ...C${i - 1} }`);
    }
    const chainDoc = parse(chainLines.join('\n'), { maxTokens: 200_000 });
    const tChain = performance.now();
    expect(analyzeDocumentLimits(chainDoc, limits)).toEqual([]);
    expectElapsedBelow(performance.now() - tChain, 250);

    // 7. Syntax error containing "Document contains more than 5000 tokens" MUST NOT be misclassified as TOKEN_LIMIT_EXCEEDED
    const spoofedQuery = '{ "Document contains more than 5000 tokens" }';
    const defaultHandler = createGraphQLHandler({ schema });
    const spoofResDefault = await postGraphQL(defaultHandler, { query: spoofedQuery });
    expect(spoofResDefault.status).toBe(400);
    const spoofBodyDefault = (await spoofResDefault.json()) as ErrorBody;
    expect(spoofBodyDefault.errors?.[0]?.message).toContain('Syntax Error:');
    expect(spoofBodyDefault.errors?.[0]?.extensions?.code).toBeUndefined();

    const noTokenLimitHandler = createGraphQLHandler({ schema, limits: { tokens: false } });
    const spoofResNoLimit = await postGraphQL(noTokenLimitHandler, { query: spoofedQuery });
    expect(spoofResNoLimit.status).toBe(400);
    const spoofBodyNoLimit = (await spoofResNoLimit.json()) as ErrorBody;
    expect(spoofBodyNoLimit.errors?.[0]?.extensions?.code).toBeUndefined();

    // 8. Standalone rule factories fail-closed on negative, NaN, and Infinity while 0 disables cleanly
    expect(() => depthLimitRule(-1)).toThrow(ConfigurationError);
    expect(() => depthLimitRule(Number.NaN)).toThrow(ConfigurationError);
    expect(() => depthLimitRule(Number.POSITIVE_INFINITY)).toThrow(ConfigurationError);
    expect(() => aliasLimitRule(-1)).toThrow(ConfigurationError);
    expect(() => aliasLimitRule(Number.NaN)).toThrow(ConfigurationError);
    expect(() => aliasLimitRule(Number.POSITIVE_INFINITY)).toThrow(ConfigurationError);
    expect(() => aliasLimitRule(30, { maxDirectivesPerField: -1 })).toThrow(ConfigurationError);
    expect(() => aliasLimitRule(30, { maxDirectivesPerField: Number.NaN })).toThrow(ConfigurationError);
    expect(() => selectionLimitRule(-5)).toThrow(ConfigurationError);
    expect(() => selectionLimitRule(Number.NaN)).toThrow(ConfigurationError);
    expect(() => selectionLimitRule(Number.POSITIVE_INFINITY)).toThrow(ConfigurationError);

    expect(typeof depthLimitRule(0)).toBe('function');
    expect(typeof aliasLimitRule(0, { maxDirectivesPerField: 0 })).toBe('function');
    expect(typeof selectionLimitRule(0)).toBe('function');
  });

  // VEC-51's budget (a 4 KB document in under 50 µs) is a regression guard in `bun run
  // bench:graphql`, measured on a quiet machine. Here the analysis is timed against graphql-js
  // parsing the same document, which a loaded machine slows just as much: the analysis is about
  // 8x faster than the parse (5 µs vs 40 µs), so a walk 8x slower than today fails (VEC-131).
  // This leans on graphql-js: parse lexes and allocates every node, the analysis walks the finished
  // AST once. Folding schema-aware work into the analysis, or a much faster parser, breaks it.
  timingTest('analyzes a 4 KB valid GraphQL document faster than graphql-js parses it', () => {
    // Build a realistic >4 KB valid document with nested selections and fragment spreads
    const blocks: string[] = [];
    for (let i = 0; i < 80; i += 1) {
      blocks.push(`node { id name child { id name ...LeafFrag } }`);
    }
    const query = `
      query LargeValidDocument {
        ${blocks.join('\n        ')}
        hello
      }
      fragment LeafFrag on Node {
        id
        name
        child { id name }
      }
    `;
    const byteSize = Buffer.byteLength(query, 'utf8');
    expect(byteSize).toBeGreaterThanOrEqual(4000);

    const doc = parse(query);
    const resolved = resolveGraphQLLimits();

    // Verify correctness once, then warm up JIT (FTL tier-up) of both before timing.
    expect(analyzeDocumentLimits(doc, resolved)).toEqual([]);
    for (let i = 0; i < 1000; i += 1) {
      analyzeDocumentLimits(doc, resolved);
      parse(query);
    }

    // Alternate batches of each and keep each one's fastest batch average, so a single OS
    // preemption or GC pause on a shared CI runner decides nothing (any real algorithmic
    // regression slows every batch equally).
    const batchCount = 7;
    const iterationsPerBatch = 200;
    let analyzeMs = Number.POSITIVE_INFINITY;
    let parseMs = Number.POSITIVE_INFINITY;
    for (let batch = 0; batch < batchCount; batch += 1) {
      let start = performance.now();
      for (let i = 0; i < iterationsPerBatch; i += 1) {
        analyzeDocumentLimits(doc, resolved);
      }
      analyzeMs = Math.min(analyzeMs, (performance.now() - start) / iterationsPerBatch);
      start = performance.now();
      for (let i = 0; i < iterationsPerBatch; i += 1) {
        parse(query);
      }
      parseMs = Math.min(parseMs, (performance.now() - start) / iterationsPerBatch);
    }

    expectElapsedBelow(analyzeMs, 1);
    expect(analyzeMs).toBeLessThan(parseMs);
  });
});
