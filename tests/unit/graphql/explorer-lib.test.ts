import { describe, expect, it } from 'bun:test';
import { requireGraphqlPeer } from '../../../src/graphql';
import {
  buildBasicAuthHeader,
  buildGraphQLCurl,
  buildOperationFromField,
  buildVariablesForDocument,
  buildVariablesSkeleton,
  escapeAttr,
  escapeHtml,
  extractOperationNames,
  formatByteSize,
  formatGraphQL,
  formatTypeRef,
  getGraphQLCompletions,
  highlightGraphQL,
  highlightJson,
  INTROSPECTION_QUERY,
  type IntrospectionSchema,
  type IntrospectionType,
  indexIntrospectionSchema,
  isSensitiveHeader,
  parseGraphQLHttpResponse,
  renderIntrospectionToSDL,
  renderJsonTreeHtml,
  resolveEndpointUrl,
  searchSchema,
  shellQuote,
  tokenizeGraphQL,
  unwrapTypeRef,
} from '../../../src/graphql/ui/lib';
import { expectElapsedBelow } from '../../helpers/timing';

function makeSampleIntrospection(): IntrospectionSchema {
  return {
    queryType: { name: 'Query' },
    mutationType: { name: 'Mutation' },
    subscriptionType: { name: 'Subscription' },
    directives: [
      {
        name: 'cacheControl',
        description: 'Cache hint',
        locations: ['FIELD_DEFINITION'],
        args: [{ name: 'maxAge', type: { kind: 'SCALAR', name: 'Int' }, defaultValue: '60' }],
      },
    ],
    types: [
      { kind: 'SCALAR', name: 'ID' },
      { kind: 'SCALAR', name: 'String' },
      { kind: 'SCALAR', name: 'Int' },
      { kind: 'SCALAR', name: 'Float' },
      { kind: 'SCALAR', name: 'Boolean' },
      { kind: 'SCALAR', name: 'DateTime', description: 'ISO-8601 timestamp' },
      { kind: 'OBJECT', name: '__Schema', fields: [] },
      {
        kind: 'ENUM',
        name: 'Role',
        description: 'Account role',
        enumValues: [
          { name: 'ADMIN', description: 'Administrator' },
          { name: 'MEMBER', isDeprecated: true, deprecationReason: 'Use USER' },
        ],
      },
      {
        kind: 'INTERFACE',
        name: 'Node',
        fields: [{ name: 'id', args: [], type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'ID' } } }],
        possibleTypes: [{ kind: 'OBJECT', name: 'User' }],
      },
      {
        kind: 'OBJECT',
        name: 'User',
        description: 'Registered user',
        interfaces: [{ kind: 'INTERFACE', name: 'Node' }],
        fields: [
          { name: 'id', args: [], type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'ID' } } },
          { name: 'name', args: [], type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'String' } } },
          { name: 'role', args: [], type: { kind: 'ENUM', name: 'Role' } },
          { name: 'createdAt', args: [], type: { kind: 'SCALAR', name: 'DateTime' } },
          {
            name: 'bestFriend',
            args: [],
            type: { kind: 'OBJECT', name: 'User' },
            description: 'Recursive self-reference',
          },
          {
            name: 'friends',
            args: [],
            type: {
              kind: 'NON_NULL',
              ofType: { kind: 'LIST', ofType: { kind: 'NON_NULL', ofType: { kind: 'OBJECT', name: 'User' } } },
            },
          },
          {
            name: 'legacyCode',
            args: [],
            type: { kind: 'SCALAR', name: 'String' },
            isDeprecated: true,
            deprecationReason: 'Removed in v2',
          },
        ],
      },
      {
        kind: 'OBJECT',
        name: 'LoopOnly',
        fields: [{ name: 'self', args: [], type: { kind: 'OBJECT', name: 'LoopOnly' } }],
      },
      {
        kind: 'UNION',
        name: 'SearchResult',
        possibleTypes: [{ kind: 'OBJECT', name: 'User' }],
      },
      {
        kind: 'INPUT_OBJECT',
        name: 'FilterInput',
        description: 'Recursive filter input',
        inputFields: [
          { name: 'query', type: { kind: 'SCALAR', name: 'String' } },
          { name: 'limit', type: { kind: 'SCALAR', name: 'Int' }, defaultValue: '20' },
          { name: 'role', type: { kind: 'ENUM', name: 'Role' } },
          {
            name: 'and',
            type: { kind: 'LIST', ofType: { kind: 'NON_NULL', ofType: { kind: 'INPUT_OBJECT', name: 'FilterInput' } } },
          },
        ],
      },
      {
        kind: 'OBJECT',
        name: 'Query',
        fields: [
          {
            name: 'user',
            description: 'Fetch a single user by ID',
            args: [
              { name: 'id', type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'ID' } } },
              { name: 'role', type: { kind: 'ENUM', name: 'Role' } },
              { name: 'active', type: { kind: 'SCALAR', name: 'Boolean' }, defaultValue: 'true' },
            ],
            type: { kind: 'OBJECT', name: 'User' },
          },
          {
            name: 'search',
            args: [
              { name: 'filter', type: { kind: 'NON_NULL', ofType: { kind: 'INPUT_OBJECT', name: 'FilterInput' } } },
            ],
            type: { kind: 'LIST', ofType: { kind: 'UNION', name: 'SearchResult' } },
          },
          {
            name: 'loop',
            args: [],
            type: { kind: 'OBJECT', name: 'LoopOnly' },
          },
          {
            name: 'ping',
            args: [],
            type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'String' } },
          },
        ],
      },
      {
        kind: 'OBJECT',
        name: 'Mutation',
        fields: [
          {
            name: 'createUser',
            args: [
              { name: 'name', type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'String' } } },
              { name: 'score', type: { kind: 'SCALAR', name: 'Float' } },
            ],
            type: { kind: 'NON_NULL', ofType: { kind: 'OBJECT', name: 'User' } },
          },
        ],
      },
      {
        kind: 'OBJECT',
        name: 'Subscription',
        fields: [
          {
            name: 'userUpdated',
            args: [],
            type: { kind: 'OBJECT', name: 'User' },
          },
        ],
      },
    ],
  };
}

describe('GraphQL Explorer pure library (src/graphql/ui/lib.ts)', () => {
  describe('strict XSS escaping', () => {
    it('escapes HTML metacharacters, quotes, script close tags, and U+2028/U+2029 separators', () => {
      const payload = `</script><script>alert("xss"&'1')</script>\u2028\u2029`;
      const escaped = escapeHtml(payload);
      expect(escaped).not.toContain('<script');
      expect(escaped).not.toContain('</script');
      expect(escaped).not.toContain('"');
      expect(escaped).not.toContain("'");
      expect(escaped).not.toContain('\u2028');
      expect(escaped).not.toContain('\u2029');
      expect(escaped).toBe(
        '&lt;/script&gt;&lt;script&gt;alert(&quot;xss&quot;&amp;&#39;1&#39;)&lt;/script&gt;&#x2028;&#x2029;'
      );
      expect(escapeAttr(payload)).toBe(escaped);
    });
  });

  describe('lexer & syntax highlighter', () => {
    it('tokenizes keywords, types, variables, directives, strings, block strings, comments, numbers, booleans, null', () => {
      const doc = `# Header comment
query GetUser($id: ID!, $flag: Boolean = true) {
  user(id: $id, note: "hello \\"world\\"", bio: """multi
line \\"""block""") @include(if: $flag) {
    id
    score: count(limit: -42.5e2, empty: null, active: false)
    ... on User { name }
  }
}`;
      const tokens = tokenizeGraphQL(doc);
      const kinds = new Set(tokens.map((t) => t.kind));
      expect(kinds.has('comment')).toBe(true);
      expect(kinds.has('keyword')).toBe(true);
      expect(kinds.has('variable')).toBe(true);
      expect(kinds.has('type')).toBe(true);
      expect(kinds.has('string')).toBe(true);
      expect(kinds.has('directive')).toBe(true);
      expect(kinds.has('number')).toBe(true);
      expect(kinds.has('boolean')).toBe(true);
      expect(kinds.has('null')).toBe(true);
      expect(kinds.has('punctuator')).toBe(true);
      expect(kinds.has('name')).toBe(true);

      // Lossless round-trip across every character
      expect(tokens.map((t) => t.value).join('')).toBe(doc);
      expect(tokens.find((t) => t.value === '$id')?.kind).toBe('variable');
      expect(tokens.find((t) => t.value === '@include')?.kind).toBe('directive');
      expect(tokens.find((t) => t.value === 'ID')?.kind).toBe('type');
      expect(tokens.find((t) => t.value === 'query')?.kind).toBe('keyword');
      expect(tokens.find((t) => t.value === '-42.5e2')?.kind).toBe('number');
    });

    it('never emits raw unescaped HTML when highlighting XSS payloads in queries or JSON', () => {
      const maliciousGql = `# <img src=x onerror=alert(1)>
query { field(arg: "</script><script>alert(1)</script>") }`;
      const html = highlightGraphQL(maliciousGql);
      expect(html).not.toContain('<img');
      expect(html).not.toContain('<script>');
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(html).toContain('&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;');

      const jsonHtml = highlightJson('{"html":"<b><script>alert(1)</script></b>","n":42,"ok":true,"nil":null}');
      expect(jsonHtml).not.toContain('<script>');
      expect(jsonHtml).toContain('json-key');
      expect(jsonHtml).toContain('json-string');
      expect(jsonHtml).toContain('json-number');
      expect(jsonHtml).toContain('json-boolean');
      expect(jsonHtml).toContain('json-null');
    });
  });

  describe('formatter / prettifier & operation extractor', () => {
    it('formats nested selections, args, inline input objects, directives, fragments, block strings, and comments', () => {
      const messy = `# Fetch user
query GetUser($id:ID!,$withPosts:Boolean=true){user(id:$id,filter:{active:true,tags:["a","b"]}){id name posts(limit:5)@include(if:$withPosts){...PostFields ... on Post{title}}}}
fragment PostFields on Post{id bio:"""line1
line2"""}`;
      const formatted = formatGraphQL(messy);
      expect(formatted).toContain('# Fetch user\nquery GetUser($id: ID!, $withPosts: Boolean = true) {');
      expect(formatted).toContain('  user(id: $id, filter: { active: true, tags: ["a", "b"] }) {');
      expect(formatted).toContain('    posts(limit: 5) @include(if: $withPosts) {');
      expect(formatted).toContain('      ...PostFields');
      expect(formatted).toContain('      ... on Post {');
      expect(formatted).toContain('fragment PostFields on Post {');
      expect(formatted).toContain('"""line1\nline2"""');

      expect(formatGraphQL('   \n\t  ')).toBe('');
      expect(formatGraphQL('{hello}')).toBe('{\n  hello\n}');
    });

    it('preserves block string contents byte-for-byte including blank lines, escapes, and quotes (VEC-136)', () => {
      const gql = requireGraphqlPeer();
      const shape = (source: string): unknown => JSON.parse(JSON.stringify(gql.parse(source, { noLocation: true })));

      const cases: ReadonlyArray<readonly [string, string, readonly string[]]> = [
        ['single blank line', '{ a(text: """line1\n\nline2""") }', ['"""line1\n\nline2"""']],
        ['two blank lines', '{ a(text: """line1\n\n\nline2""") }', ['"""line1\n\n\nline2"""']],
        ['four blank lines', '{ a(text: """line1\n\n\n\n\nline2""") }', ['"""line1\n\n\n\n\nline2"""']],
        [
          'leading and trailing blank lines with indentation',
          '{ a(text: """\n\n\n    line 1\n\n\n    line 2\n\n\n  """) }',
          ['"""\n\n\n    line 1\n\n\n    line 2\n\n\n  """'],
        ],
        ['CRLF blank lines', '{ a(text: """line1\r\n\r\n\r\nline2""") }', ['"""line1\r\n\r\n\r\nline2"""']],
        [
          'escaped triple quote with blank lines',
          '{ a(text: """before \\"""\n\n\nafter""") }',
          ['"""before \\"""\n\n\nafter"""'],
        ],
        ['backslash before escaped triple quote', '{ a(text: """a\\\\"""\n\n\nb""") }', ['"""a\\\\"""\n\n\nb"""']],
        [
          'single and double quotes inside block string',
          '{ a(text: """a " b "" c\n\n\nd""") }',
          ['"""a " b "" c\n\n\nd"""'],
        ],
        ['leading extra quote in block string', '{ a(text: """"hello\n\n\nworld""") }', ['""""hello\n\n\nworld"""']],
        ['empty block string', '{ a(text: """""") }', ['""""""']],
        ['blank-lines-only block string', '{ a(text: """\n\n\n""") }', ['"""\n\n\n"""']],
        [
          'regular string containing triple quotes before block string',
          '{ a(x: "\\"\\"\\"", y: """a\n\n\nb""") }',
          ['"""a\n\n\nb"""'],
        ],
        [
          'comment containing triple quotes before block string',
          '# """\n{ a(text: """a\n\n\nb""") }',
          ['"""a\n\n\nb"""'],
        ],
        [
          'multiple block strings in args, lists, input objects, defaults, and directives',
          'query ($d: String = """def\n\n\nval""") { a(x: """one\n\n\ntwo""", ys: ["""l1\n\n\nl2"""], inp: { k: """in\n\n\nput""" }) @dir(msg: """dir\n\n\nmsg""") }',
          ['"""def\n\n\nval"""', '"""one\n\n\ntwo"""', '"""l1\n\n\nl2"""', '"""in\n\n\nput"""', '"""dir\n\n\nmsg"""'],
        ],
        [
          'SDL block string descriptions',
          '"""\nType docs\n\n\nMore docs\n"""\ntype Query {\n  """\n  Field docs\n\n\n  Paragraph 2\n  """\n  hello: String\n}',
          ['"""\nType docs\n\n\nMore docs\n"""', '"""\n  Field docs\n\n\n  Paragraph 2\n  """'],
        ],
      ];

      for (const [label, source, literals] of cases) {
        const formatted = formatGraphQL(source);
        for (const literal of literals) {
          expect(formatted, label).toContain(literal);
        }
        expect(shape(formatted), label).toEqual(shape(source));
        expect(formatGraphQL(formatted), `${label} (idempotent)`).toBe(formatted);
      }

      // Excess blank lines outside block strings are still normalized to a single blank line.
      expect(formatGraphQL('query A { a }\n\n\n\nquery B { b }')).toBe('query A {\n  a\n}\n\nquery B {\n  b\n}');
      expect(formatGraphQL('query { a\r# note\rb }')).toBe('query {\n  a\n  # note\n  b\n}');
      // Unterminated single-line string stops at newline and does not swallow a block string on the next line.
      const afterUnterminated = formatGraphQL('{\n  a(x: "unterminated\n  y: """keep\n\n\nblanks""")\n}');
      expect(afterUnterminated).toContain('"""keep\n\n\nblanks"""');
      // Comment inside inline args before a block-string argument preserves the block string.
      const withInlineComment = formatGraphQL('{ a(\n  # note\n  text: """a\n\n\nb"""\n) }');
      expect(withInlineComment).toContain('"""a\n\n\nb"""');
      expect(shape(withInlineComment)).toEqual(shape('{ a(text: """a\n\n\nb""") }'));
    });

    it('extracts named operations and ignores fragments', () => {
      const doc = `
        query FirstOp { ping }
        mutation SecondOp { createUser(name: "a") { id } }
        fragment UserFrag on User { id }
        subscription ThirdOp { userUpdated { id } }
      `;
      expect(extractOperationNames(doc)).toEqual(['FirstOp', 'SecondOp', 'ThirdOp']);
      expect(extractOperationNames('{ __typename }')).toEqual([]);
    });
  });

  describe('introspection indexer & 1,000+ type schema pagination/cap', () => {
    it('indexes queries, mutations, subscriptions, and user types while excluding __* built-ins', () => {
      const indexed = indexIntrospectionSchema({ data: { __schema: makeSampleIntrospection() } });
      expect(indexed).not.toBeNull();
      expect(indexed!.queryTypeName).toBe('Query');
      expect(indexed!.mutationTypeName).toBe('Mutation');
      expect(indexed!.subscriptionTypeName).toBe('Subscription');
      expect(indexed!.queries.map((q) => q.name)).toEqual(['user', 'search', 'loop', 'ping']);
      expect(indexed!.mutations.map((m) => m.name)).toEqual(['createUser']);
      expect(indexed!.subscriptions.map((s) => s.name)).toEqual(['userUpdated']);
      expect(indexed!.types.some((t) => t.name === '__Schema')).toBe(false);
      expect(indexed!.typesByName.has('__Schema')).toBe(true);
      expect(indexIntrospectionSchema(null)).toBeNull();
      expect(indexIntrospectionSchema({})).toBeNull();
      expect(INTROSPECTION_QUERY).toContain('IntrospectionQuery');
    });

    it('paginates and caps 1,250+ type schemas instantaneously without returning unbounded slices', () => {
      const generatedTypes: IntrospectionType[] = [
        { kind: 'SCALAR', name: 'ID' },
        { kind: 'SCALAR', name: 'String' },
        {
          kind: 'OBJECT',
          name: 'Query',
          fields: Array.from({ length: 120 }, (_, i) => ({
            name: `field_${String(i)}`,
            args: [],
            type: { kind: 'SCALAR', name: 'String' },
          })),
        },
      ];
      for (let i = 0; i < 1250; i += 1) {
        generatedTypes.push({
          kind: 'OBJECT',
          name: `EntityType_${String(i).padStart(4, '0')}`,
          description: i % 5 === 0 ? 'Billing domain record' : 'Core record',
          fields: [{ name: 'id', args: [], type: { kind: 'SCALAR', name: 'ID' } }],
        });
      }

      const start = performance.now();
      const indexed = indexIntrospectionSchema({ __schema: { queryType: { name: 'Query' }, types: generatedTypes } });
      const page1 = searchSchema(indexed!, { tab: 'types' });
      const page2 = searchSchema(indexed!, { tab: 'types', offset: 100, limit: 100 });
      const capped = searchSchema(indexed!, { tab: 'types', limit: 9999 });
      const filtered = searchSchema(indexed!, { tab: 'types', query: 'billing entitytype_0010' });
      const elapsedMs = performance.now() - start;

      expect(indexed!.types.length).toBeGreaterThan(1250);
      expect(page1.items).toHaveLength(100);
      expect(page1.hasMore).toBe(true);
      expect(page2.items).toHaveLength(100);
      expect(page2.offset).toBe(100);
      expect(capped.limit).toBe(500);
      expect(capped.items).toHaveLength(500);
      expect(filtered.total).toBe(1);
      expect(filtered.items[0]?.name).toBe('EntityType_0010');
      expectElapsedBelow(elapsedMs, 250);
    });
  });

  describe('click-to-build query & cycle-safe variable skeleton generator', () => {
    it('builds valid query + JSON variable skeleton for objects, lists, non-nulls, enums, and unions', () => {
      const indexed = indexIntrospectionSchema(makeSampleIntrospection())!;
      const userField = indexed.queries.find((q) => q.name === 'user')!.field;
      const built = buildOperationFromField(indexed, 'query', userField);

      expect(built.operationName).toBe('QueryUser');
      expect(built.query).toContain('query QueryUser($id: ID!, $role: Role, $active: Boolean)');
      expect(built.query).toContain('user(id: $id, role: $role, active: $active)');
      expect(built.query).toContain('id');
      expect(built.query).toContain('name');
      expect(built.query).toContain('role');
      // Recursive `bestFriend: User` and `friends: [User!]!` must NOT loop infinitely
      expect(built.query).not.toContain('bestFriend {');
      expect(built.variables).toEqual({ id: '', role: 'ADMIN', active: true });
      expect(JSON.parse(built.variablesJson)).toEqual(built.variables);

      // Union return type emits inline fragments + cycle-safe recursive input variable skeleton
      const searchField = indexed.queries.find((q) => q.name === 'search')!.field;
      const searchBuilt = buildOperationFromField(indexed, 'query', searchField);
      expect(searchBuilt.query).toContain('... on User {');
      expect(searchBuilt.variables).toEqual({
        filter: {
          query: '',
          limit: 20,
          role: 'ADMIN',
          and: [],
        },
      });

      // Pure recursive loop type falls back to `__typename` instead of empty `{}`
      const loopField = indexed.queries.find((q) => q.name === 'loop')!.field;
      const loopBuilt = buildOperationFromField(indexed, 'query', loopField);
      expect(loopBuilt.query).toContain('__typename');

      // Scalar return type needs no selection braces
      const pingField = indexed.queries.find((q) => q.name === 'ping')!.field;
      const pingBuilt = buildOperationFromField(indexed, 'query', pingField);
      expect(pingBuilt.query).toBe('query QueryPing {\n  ping\n}');
      expect(pingBuilt.variablesJson).toBe('{}');
    });

    it('extracts variables from an edited document via buildVariablesForDocument', () => {
      const indexed = indexIntrospectionSchema(makeSampleIntrospection())!;
      const vars = buildVariablesForDocument(
        indexed,
        'mutation Create($name: String!, $score: Float, $filter: FilterInput!) { createUser(name: $name, score: $score) { id } }'
      );
      expect(vars).toEqual({
        name: '',
        score: 0,
        filter: { query: '', limit: 20, role: 'ADMIN', and: [] },
      });

      const directSkeleton = buildVariablesSkeleton(indexed, [
        { name: 'tags', type: { kind: 'LIST', ofType: { kind: 'SCALAR', name: 'String' } } },
      ]);
      expect(directSkeleton).toEqual({ tags: [''] });
    });

    it('formats and unwraps nested type refs', () => {
      const ref = {
        kind: 'NON_NULL' as const,
        ofType: {
          kind: 'LIST' as const,
          ofType: { kind: 'NON_NULL' as const, ofType: { kind: 'OBJECT' as const, name: 'User' } },
        },
      };
      expect(formatTypeRef(ref)).toBe('[User!]!');
      expect(unwrapTypeRef(ref)).toEqual({ name: 'User', kind: 'OBJECT' });
      expect(formatTypeRef(null)).toBe('Unknown');
      expect(unwrapTypeRef(null)).toBeNull();
    });
  });

  describe('schema-aware autocomplete', () => {
    it('suggests keywords, root fields, nested fields, field args, enum values, input types, type conditions, and directives', () => {
      const indexed = indexIntrospectionSchema(makeSampleIntrospection())!;

      // Top-level keywords
      const top = getGraphQLCompletions(indexed, 'qu', 2);
      expect(top.map((c) => c.label)).toEqual(['query']);

      // Query root fields
      const rootDoc = 'query { us';
      const rootFields = getGraphQLCompletions(indexed, rootDoc, rootDoc.length);
      expect(rootFields.map((c) => c.label)).toContain('user');

      // Mutation root fields
      const mutDoc = 'mutation { cr';
      const mutFields = getGraphQLCompletions(indexed, mutDoc, mutDoc.length);
      expect(mutFields.map((c) => c.label)).toContain('createUser');

      // Nested object fields
      const nestedDoc = 'query { user(id: "1") { be';
      const nestedFields = getGraphQLCompletions(indexed, nestedDoc, nestedDoc.length);
      expect(nestedFields.map((c) => c.label)).toEqual(['bestFriend']);

      // Field arguments
      const argDoc = 'query { user(';
      const args = getGraphQLCompletions(indexed, argDoc, argDoc.length);
      expect(args.map((c) => c.label)).toEqual(['id', 'role', 'active']);

      // Enum arg value
      const enumDoc = 'query { user(role: A';
      const enumVals = getGraphQLCompletions(indexed, enumDoc, enumDoc.length);
      expect(enumVals.map((c) => c.label)).toEqual(['ADMIN']);

      // Variable input types
      const varTypeDoc = 'query ($f: Fil';
      const inputTypes = getGraphQLCompletions(indexed, varTypeDoc, varTypeDoc.length);
      expect(inputTypes.map((c) => c.label)).toEqual(['FilterInput']);

      // Inline fragment type condition after `on`
      const onDoc = 'query { search(filter: {}) { ... on Us';
      const onTypes = getGraphQLCompletions(indexed, onDoc, onDoc.length);
      expect(onTypes.map((c) => c.label)).toEqual(['User']);

      // Directives after `@`
      const dirDoc = 'query { ping @ca';
      const dirs = getGraphQLCompletions(indexed, dirDoc, dirDoc.length);
      expect(dirs.map((c) => c.label)).toEqual(['@cacheControl']);

      // Suppresses completions inside strings and comments
      expect(getGraphQLCompletions(indexed, 'query { user(id: "abc") }', 20)).toEqual([]);
      expect(getGraphQLCompletions(indexed, '# comment here', 14)).toEqual([]);
    });
  });

  describe('SDL renderer & Copy as cURL builder', () => {
    it('renders clean GraphQL SDL from introspection schema', () => {
      const indexed = indexIntrospectionSchema(makeSampleIntrospection())!;
      const sdl = renderIntrospectionToSDL(indexed);
      expect(sdl).toContain('scalar DateTime');
      expect(sdl).toContain('enum Role {');
      expect(sdl).toContain('MEMBER @deprecated(reason: "Use USER")');
      expect(sdl).toContain('interface Node {');
      expect(sdl).toContain('type User implements Node {');
      expect(sdl).toContain('union SearchResult = User');
      expect(sdl).toContain('input FilterInput {');
      expect(sdl).toContain('limit: Int = 20');
      expect(sdl).not.toContain('scalar String');
      expect(sdl).not.toContain('__Schema');
    });

    it('omits sensitive auth headers from cURL by default and includes them only when explicitly opted in', () => {
      expect(isSensitiveHeader('Authorization')).toBe(true);
      expect(isSensitiveHeader('cookie')).toBe(true);
      expect(isSensitiveHeader('X-API-Key')).toBe(true);
      expect(isSensitiveHeader('x-vector-checkpoint-version')).toBe(false);

      const headers = {
        Authorization: 'Bearer super-secret-jwt',
        Cookie: 'session=secret-cookie',
        'X-API-Key': 'sk_live_secret',
        'x-vector-checkpoint-version': 'v2',
        'X-Client': "O'Reilly $HOME",
      };

      const defaultCurl = buildGraphQLCurl({
        url: 'http://localhost:3000/graphql',
        query: 'query Ping { ping }',
        operationName: 'Ping',
        variables: { a: 1 },
        headers,
      });

      expect(defaultCurl).not.toContain('super-secret-jwt');
      expect(defaultCurl).not.toContain('secret-cookie');
      expect(defaultCurl).not.toContain('sk_live_secret');
      expect(defaultCurl).not.toContain('Authorization');
      expect(defaultCurl).not.toContain('Cookie');
      expect(defaultCurl).not.toContain('X-API-Key');
      expect(defaultCurl).toContain(`-H 'x-vector-checkpoint-version: v2'`);
      expect(defaultCurl).toContain(`-H 'X-Client: O'\\''Reilly $HOME'`);
      expect(defaultCurl).toContain(`-H 'Accept: application/graphql-response+json, application/json'`);
      expect(defaultCurl).toContain(`--data-raw '`);
      expect(shellQuote("a'b")).toBe("'a'\\''b'");

      const optedInCurl = buildGraphQLCurl({
        url: 'http://localhost:3000/graphql',
        query: 'query Ping { ping }',
        headers,
        includeSensitiveHeaders: true,
      });
      expect(optedInCurl).toContain('Authorization: Bearer super-secret-jwt');
      expect(optedInCurl).toContain('Cookie: session=secret-cookie');
      expect(optedInCurl).toContain('X-API-Key: sk_live_secret');
    });
  });

  describe('relative proxy-path endpoint resolution', () => {
    it('preserves reverse-proxy prefixes and normalizes trailing slashes cleanly', () => {
      expect(resolveEndpointUrl('/graphql', '/graphql')).toBe('/graphql');
      expect(resolveEndpointUrl('/graphql', '/graphql/')).toBe('/graphql');
      expect(resolveEndpointUrl('/graphql', '/proxy/v1/graphql')).toBe('/proxy/v1/graphql');
      expect(resolveEndpointUrl('/graphql', '/proxy/v1/graphql/')).toBe('/proxy/v1/graphql');
      expect(resolveEndpointUrl('/api/graphql', '/tenant/a/api/graphql/')).toBe('/tenant/a/api/graphql');
      expect(resolveEndpointUrl('/graphql', '/proxy/v1/graphql/explorer')).toBe('/proxy/v1/graphql');
      expect(resolveEndpointUrl('/graphql', '/proxy/v1/studio/', '/studio')).toBe('/proxy/v1/graphql');
      expect(resolveEndpointUrl('/graphql', '/unrelated/path')).toBe('/graphql');
      expect(resolveEndpointUrl('/', '/proxy/')).toBe('/proxy');
      expect(resolveEndpointUrl('https://api.example.com/graphql', '/proxy/graphql')).toBe(
        'https://api.example.com/graphql'
      );
    });
  });

  describe('non-JSON HTTP response handling & formatting utilities', () => {
    it('parses GraphQL errors (including withArgs issues), REST JSON 401, 413 text, and nginx 502 HTML without crashing', () => {
      const gqlResp = parseGraphQLHttpResponse(
        JSON.stringify({
          data: null,
          errors: [
            {
              message: 'Invalid argument',
              locations: [{ line: 2, column: 5 }],
              path: ['createUser'],
              extensions: {
                code: 'BAD_USER_INPUT',
                issues: [{ path: ['email'], message: 'Invalid email address' }],
              },
            },
          ],
        }),
        'application/graphql-response+json; charset=utf-8',
        200
      );
      expect(gqlResp.kind).toBe('graphql');
      if (gqlResp.kind === 'graphql') {
        expect(gqlResp.errors).toHaveLength(1);
        expect(gqlResp.errors[0]?.code).toBe('BAD_USER_INPUT');
        expect(gqlResp.errors[0]?.locations).toEqual([{ line: 2, column: 5 }]);
        expect(gqlResp.errors[0]?.path).toEqual(['createUser']);
        expect(gqlResp.errors[0]?.issues).toEqual([{ path: ['email'], message: 'Invalid email address' }]);
      }

      // REST JSON 401
      const rest401 = parseGraphQLHttpResponse('{"error":"Unauthorized","statusCode":401}', 'application/json', 401);
      expect(rest401.kind).toBe('json');
      expect(rest401.status).toBe(401);

      // 413 plain text
      const text413 = parseGraphQLHttpResponse('Payload Too Large', 'text/plain', 413);
      expect(text413.kind).toBe('text');
      if (text413.kind === 'text') {
        expect(text413.raw).toBe('Payload Too Large');
      }

      // Nginx 502 HTML
      const html502 = parseGraphQLHttpResponse(
        '<html><head><title>502 Bad Gateway</title></head></html>',
        'text/html',
        502
      );
      expect(html502.kind).toBe('text');
      expect(html502.status).toBe(502);

      // Empty body
      const empty = parseGraphQLHttpResponse('', null, 204);
      expect(empty.kind).toBe('text');

      // Formatting & Basic auth
      expect(formatByteSize(512)).toBe('512 B');
      expect(formatByteSize(2048)).toBe('2.0 KB');
      expect(formatByteSize(2 * 1024 * 1024)).toBe('2.00 MB');
      expect(buildBasicAuthHeader('alice', 'p@ss:ü')).toBe(
        `Basic ${Buffer.from('alice:p@ss:ü', 'utf8').toString('base64')}`
      );

      // Collapsible JSON tree renderer escapes XSS payloads and handles primitives/empty collections
      const treeHtml = renderJsonTreeHtml({
        user: { name: '<script>alert(1)</script>', tags: ['a', 'b'], emptyArr: [], emptyObj: {} },
        count: 3,
        ok: true,
        nil: null,
      });
      expect(treeHtml).toContain('<details open>');
      expect(treeHtml).not.toContain('<script>');
      expect(treeHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(treeHtml).toContain('json-boolean');
      expect(treeHtml).toContain('json-null');
    });
  });
});
