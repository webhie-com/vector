// Unit tests for the Explorer library against a real introspection result (graphql-js
// `introspectionFromSchema`): autocomplete in fragments, directives, argument values and
// selections; the operation and variables built when a field is clicked or a document declares
// variables; the sidebar's per-tab search; the SDL view; response parsing; and the JSON tree's caps.
import { describe, expect, test } from 'bun:test';
import { buildSchema, introspectionFromSchema } from 'graphql';
import {
  buildOperationFromField,
  buildVariablesForDocument,
  formatGraphQL,
  getGraphQLCompletions,
  type IndexedSchema,
  type IntrospectionSchema,
  indexIntrospectionSchema,
  parseGraphQLHttpResponse,
  renderIntrospectionToSDL,
  renderJsonTreeHtml,
  resolveEndpointUrl,
  searchSchema,
  tokenizeGraphQL,
} from '../../../src/graphql/ui/lib';

const SDL = `
  schema { query: RootQuery mutation: RootMutation subscription: RootSubscription }

  """
  Something with an id.

  Shared by every entity.
  """
  interface Node { id: ID! }
  enum Role { ADMIN MEMBER }
  input Range { from: Int = 1 to: Int }
  type User implements Node {
    id: ID!
    name(upper: Boolean, role: Role, limit: Int): String
    friends: [User!]!
    tags: [String!]
    best: Pet
  }
  type Cat { lives: Int }
  type Dog { barks: Boolean }
  union Pet = Cat | Dog
  union Nothing = Cat
  type Empty { _unused: Int }
  type RootQuery {
    user(id: ID!): User
    users(range: Range, roles: [Role!] = [ADMIN], first: Int = 10, name: String = "ann"): [User!]!
    node(id: ID!): Node
    pet: Pet
    total: Int
  }
  type RootMutation { rename(id: ID!, name: String!): User }
  type RootSubscription { userChanged: User }
`;

function indexed(sdl = SDL): IndexedSchema {
  const introspection = introspectionFromSchema(buildSchema(sdl)) as unknown as { __schema: IntrospectionSchema };
  const result = indexIntrospectionSchema(introspection);
  if (!result) throw new Error('introspection did not index');
  return result;
}

const schema = indexed();

/** Completion labels with the cursor at `|`. */
function complete(source: string, index: IndexedSchema | null = schema): string[] {
  const cursor = source.indexOf('|');
  return getGraphQLCompletions(index, source.replace('|', ''), cursor).map((c) => c.label);
}

describe('autocomplete', () => {
  test.each<[string, string, string[]]>([
    ['directives after @', 'query { user(id: 1) @| }', ['@include', '@skip', '@deprecated', '@specifiedBy', '@oneOf']],
    ['directives by prefix', 'query { user(id: 1) @sk| }', ['@skip']],
    ['Boolean argument values', 'query { user(id: 1) { name(upper: |) } }', ['true', 'false']],
    ['Boolean values by prefix', 'query { user(id: 1) { name(upper: f|) } }', ['false']],
    ['enum argument values', 'query { user(id: 1) { name(role: |) } }', ['ADMIN', 'MEMBER']],
    ['other argument values', 'query { user(id: 1) { name(limit: |) } }', []],
    ['field arguments', 'query { user(id: 1) { name(|) } }', ['upper', 'role', 'limit']],
    [
      'fields inside an inline fragment',
      'query { node(id: 1) { ... on User { |} } }',
      ['id', 'name', 'friends', 'tags', 'best', '__typename'],
    ],
    ['fields inside a named fragment', 'fragment F on User { na| }', ['name']],
    [
      'fields after a closed sibling selection',
      'query { user(id: 1) { best { __typename } | } }',
      ['id', 'name', 'friends', 'tags', 'best', '__typename'],
    ],
    ['root fields of a subscription', 'subscription { | }', ['userChanged', '__typename']],
    ['root fields of a mutation', 'mutation { re| }', ['rename']],
    ['__typename by prefix', 'query { user(id: 1) { __| } }', ['__typename']],
    ['built-in scalars in variable types', 'query ($a: Boo|) { total }', ['Boolean']],
    ['types after on', 'query { node(id: 1) { ... on U| } }', ['User']],
    ['nothing without a schema', 'query { u| }', []],
  ])('%s', (_label, source, expected) => {
    expect(complete(source, _label === 'nothing without a schema' ? null : schema)).toEqual(expected);
  });
});

describe('click-to-build operations', () => {
  const rootField = (name: string, type: 'queries' | 'mutations' | 'subscriptions' = 'queries') => {
    const field = schema[type].find((f) => f.name === name);
    if (!field) throw new Error(`no field ${name}`);
    return field.field;
  };

  test('selections list scalar fields, expand unions into fragments and skip fields that cycle back', () => {
    expect(buildOperationFromField(schema, 'query', rootField('user')).query).toBe(
      [
        'query QueryUser($id: ID!) {',
        '  user(id: $id) {',
        '    id',
        '    name',
        '    tags',
        '    best {',
        '      __typename',
        '      ... on Cat {',
        '        lives',
        '      }',
        '      ... on Dog {',
        '        barks',
        '      }',
        '    }',
        '  }',
        '}',
      ].join('\n')
    );
    expect(buildOperationFromField(schema, 'query', rootField('total')).query).toBe('query QueryTotal {\n  total\n}');
  });

  test('argument defaults from the schema prefill the variables', () => {
    expect(buildOperationFromField(schema, 'query', rootField('users')).variables).toEqual({
      range: { from: 1, to: 0 },
      roles: ['ADMIN'],
      first: 10,
      name: 'ann',
    });
  });

  test('a document’s variable definitions, list types and literal defaults build the variables', () => {
    expect(
      buildVariablesForDocument(
        schema,
        'query Q($ids: [ID!]!, $nested: [[Int]], $role: Role = MEMBER, $n: Int = 3, $s: String = "x", $r: Range = {from: 2}, $u) { total }'
      )
    ).toEqual({ ids: [''], nested: [[0]], role: 'MEMBER', n: 3, s: 'x', r: { from: 1, to: 0 } });
  });
});

describe('schema sidebar search', () => {
  test('each tab searches its own root fields', () => {
    const labels = (tab: 'queries' | 'mutations' | 'subscriptions', query?: string) =>
      searchSchema(schema, { tab, query }).items.map((item) => item.name);
    expect(labels('queries', 'u')).toEqual(['user', 'users']);
    expect(labels('mutations')).toEqual(['rename']);
    expect(labels('subscriptions')).toEqual(['userChanged']);
  });
});

describe('SDL view', () => {
  test('non-default root type names get a schema block, and multi-line descriptions stay block strings', () => {
    const sdl = renderIntrospectionToSDL(schema);
    expect(sdl).toContain(
      'schema {\n  query: RootQuery\n  mutation: RootMutation\n  subscription: RootSubscription\n}'
    );
    expect(sdl).toContain('"""\nSomething with an id.\n\nShared by every entity.\n"""\ninterface Node {');
    expect(renderIntrospectionToSDL(indexed('type Query { a: Int }'))).not.toContain('schema {');
  });
});

describe('response parsing', () => {
  test('error items without a message are dropped, and path segments given as objects keep their key', () => {
    const parsed = parseGraphQLHttpResponse(
      JSON.stringify({
        data: null,
        errors: [
          {
            message: 'bad input',
            extensions: { issues: [{ message: 'too short', path: [{ key: 'name' }, 0, { nope: 1 }] }] },
          },
          { noMessage: true },
          'not an object',
        ],
      }),
      'application/json',
      200
    );
    expect(parsed.kind).toBe('graphql');
    if (parsed.kind !== 'graphql') return;
    expect(parsed.errors.map((e) => e.message)).toEqual(['bad input']);
    expect(parsed.errors[0]?.issues?.[0]?.path).toEqual(['name', 0]);
  });
});

describe('JSON tree view', () => {
  test('deep values collapse to a count, and long arrays and objects are cut off with a note', () => {
    let deepArray: unknown = 'leaf';
    let deepObject: unknown = 'leaf';
    for (let i = 0; i < 13; i += 1) {
      deepArray = [deepArray];
      deepObject = { level: deepObject };
    }
    expect(renderJsonTreeHtml(deepArray)).toContain('[1 items]');
    expect(renderJsonTreeHtml(deepObject)).toContain('{1 keys}');
    expect(renderJsonTreeHtml(deepArray)).not.toContain('leaf');

    const longArray = renderJsonTreeHtml(Array.from({ length: 205 }, (_, i) => i));
    expect(longArray).toMatch(/\.\.\. \d+ more items \(switch to Raw view\)/);
    const longObject = renderJsonTreeHtml(Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`k${i}`, i])));
    expect(longObject).toMatch(/\.\.\. \d+ more keys/);
    expect(renderJsonTreeHtml(10n as never)).toContain('10');
  });
});

describe('lexer, formatter and endpoint edge cases', () => {
  test('a comment ends at a carriage return, and an exponent without digits is not part of the number', () => {
    expect(tokenizeGraphQL('# note\r{ a }').map((t) => [t.kind, t.value])).toContainEqual(['comment', '# note']);
    const numberTokens = tokenizeGraphQL('{ a(n: 1e) }').filter((t) => t.kind === 'number');
    expect(numberTokens.map((t) => t.value)).toEqual(['1']);
  });

  test('trailing comments stay on their line, and values after comments are kept', () => {
    expect(formatGraphQL('query { a # first\n b }')).toBe('query {\n  a # first\n  b\n}');
    expect(formatGraphQL('query { f(x: # why\n 1, y: 2) }')).toContain('# why');
    expect(formatGraphQL('{ f(a: [1 2] b: "s") }')).toBe('{\n  f(a: [1, 2], b: "s")\n}');
  });

  test('the endpoint is the configured path when the explorer is served at the root of its own path', () => {
    expect(resolveEndpointUrl('/graphql', '/explorer', '/explorer')).toBe('/graphql');
  });
});
