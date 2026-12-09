// Property tests for the GraphQL explorer's pure helpers (src/graphql/ui/lib.ts):
// - formatGraphQL keeps the meaning of any document it is given (the formatted text parses to the
//   same AST as the original, comments aside) and is idempotent; random documents mix operations
//   with variables and defaults, fragments, inline fragments, aliases, directives, arguments of every
//   literal kind (strings with escapes, block strings, numbers, enums, lists, objects, null) and
//   comments, with random whitespace between tokens.
// - renderIntrospectionToSDL, from an introspection result of a rich schema, prints SDL that builds
//   the same schema.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { requireGraphqlPeer } from '../../src/graphql';
import {
  formatGraphQL,
  indexIntrospectionSchema,
  renderIntrospectionToSDL,
  tokenizeGraphQL,
} from '../../src/graphql/ui/lib';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const gql = requireGraphqlPeer();

/** The document's AST without locations, for comparing two texts by meaning. */
function shape(source: string): unknown {
  return JSON.parse(JSON.stringify(gql.parse(source, { noLocation: true })));
}

const name = fc.constantFrom('a', 'b', 'node', 'items', 'first', 'x_1', 'on', 'query', 'fragment', 'true');
const enumValue = fc.constantFrom('RED', 'GREEN', 'ASC');
const stringValue = fc
  .array(fc.constantFrom('a', ' ', '"', '\\', '\n', '\t', 'é', '🚀', '{', '}', '#', '\u0000'), { maxLength: 6 })
  .map((chars) => JSON.stringify(chars.join('')));
const blockString = fc
  .array(fc.constantFrom('line', ' ', '\n', '\n\n\n', '\r\n', '"', '\\', '\\"""', '{ x }', '#'), { maxLength: 6 })
  .map((parts) => `"""${parts.join('').replace(/(?<!\\)"""/g, '')}"""`)
  .filter((text) => !text.endsWith('""""') && !text.slice(3, -3).endsWith('"') && !text.slice(3, -3).endsWith('\\'));

const { value } = fc.letrec<{ value: string }>((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.integer({ min: -1000, max: 1000 }).map(String),
    fc.constantFrom('1.5', '-0.25', '1e3', '2.5E-2'),
    stringValue,
    blockString,
    fc.constantFrom('true', 'false', 'null'),
    enumValue,
    fc.constant('$v'),
    fc.array(tie('value'), { maxLength: 3 }).map((items) => `[${items.join(', ')}]`),
    fc
      .uniqueArray(fc.tuple(name, tie('value')), { selector: ([key]) => key, maxLength: 3 })
      .map((fields) => `{${fields.map(([key, v]) => `${key}: ${v}`).join(', ')}}`)
  ),
}));

const args = fc
  .uniqueArray(fc.tuple(name, value), { selector: ([key]) => key, maxLength: 2 })
  .map((pairs) => (pairs.length ? `(${pairs.map(([key, v]) => `${key}: ${v}`).join(', ')})` : ''));
const directives = fc
  .array(fc.tuple(fc.constantFrom('include', 'skip', 'custom'), args), { maxLength: 2 })
  .map((list) => list.map(([d, a]) => ` @${d}${a}`).join(''));
const comment = fc.constantFrom('', '', ' # note', ' # { not a brace');

const { selectionSet } = fc.letrec<{ selectionSet: string; selection: string }>((tie) => ({
  selectionSet: fc
    .tuple(fc.array(tie('selection'), { minLength: 1, maxLength: 3 }), comment)
    .map(([items, c]) => `{${c}\n${items.join('\n')}\n}`),
  selection: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc
      .tuple(fc.option(name, { nil: undefined }), name, args, directives)
      .map(([alias, field, a, d]) => `${alias ? `${alias}: ` : ''}${field}${a}${d}`),
    fc
      .tuple(fc.option(name, { nil: undefined }), name, args, directives, tie('selectionSet'))
      .map(([alias, field, a, d, set]) => `${alias ? `${alias}: ` : ''}${field}${a}${d} ${set}`),
    fc
      .tuple(fc.option(name, { nil: undefined }), directives, tie('selectionSet'))
      .map(([type, d, set]) => `...${type ? ` on ${type}` : ''}${d} ${set}`),
    name.map((fragment) => `...F${fragment}`)
  ),
}));

const variableDefs = fc
  .uniqueArray(
    fc.tuple(
      name,
      fc.constantFrom('Int', 'String!', '[ID!]', '[[Boolean]!]!', 'Color'),
      fc.option(value, { nil: undefined })
    ),
    { selector: ([v]) => v, maxLength: 3 }
  )
  .map((defs) =>
    defs.length
      ? `(${defs.map(([v, type, def]) => `$${v}: ${type}${def !== undefined && !def.includes('$') ? ` = ${def}` : ''}`).join(', ')})`
      : ''
  );

const definition = fc.oneof(
  selectionSet,
  fc
    .tuple(
      fc.constantFrom('query', 'mutation', 'subscription'),
      fc.option(name, { nil: undefined }),
      variableDefs,
      directives,
      selectionSet
    )
    .map(([kind, opName, vars, d, set]) => `${kind}${opName ? ` Op${opName}` : ''}${vars}${d} ${set}`),
  fc
    .tuple(name, name, directives, selectionSet)
    .map(([fragment, type, d, set]) => `fragment F${fragment} on ${type}${d} ${set}`)
);

/** Spreads random whitespace and commas between tokens without touching strings or comments. */
function respace(source: string, seed: number): string {
  let i = 0;
  return source
    .split(/("""(?:\\"""|[\s\S])*?"""|"(?:[^"\\\n]|\\.)*"|#[^\n]*)/)
    .map((part, index) =>
      index % 2 === 1 ? part : part.replace(/ /g, () => [' ', '  ', '\n', ' , ', '\t'][(seed + (i += 1)) % 5] as string)
    )
    .join('');
}

describe('formatGraphQL over random documents', () => {
  // Not in the spec: the Explorer's Prettify must not change what a document means.
  test('the formatted document parses to the same AST and formatting it again changes nothing', () => {
    fc.assert(
      fc.property(fc.array(definition, { minLength: 1, maxLength: 3 }), fc.nat(), (definitions, seed) => {
        const source = respace(definitions.join('\n'), seed);
        let original: unknown;
        try {
          original = shape(source);
        } catch {
          fc.pre(false); // the generator only aims at valid syntax
          return;
        }
        const formatted = formatGraphQL(source);
        expect({ source, formatted, shape: shape(formatted) }).toEqual({ source, formatted, shape: original });
        const blockStrings = (doc: string) =>
          tokenizeGraphQL(doc)
            .filter((t) => t.kind === 'string' && t.value.startsWith('"""'))
            .map((t) => t.value);
        expect(blockStrings(formatted)).toEqual(blockStrings(source));
        expect(formatGraphQL(formatted)).toBe(formatted);
      }),
      { numRuns }
    );
  });
});

describe('formatGraphQL and block strings', () => {
  // Regression (VEC-136): Prettify preserves block-string contents byte-for-byte, including
  // repeated blank lines, so formatting never alters a block-string literal's value.
  // Not in the spec: as above (VEC-136).
  test('keeps repeated blank lines inside a block string (VEC-136)', () => {
    const literal = '"""line\n\n\nline"""';
    const source = `{ a(text: ${literal}) }`;
    const formatted = formatGraphQL(source);
    expect(formatted).toContain(literal);
    expect(shape(formatted)).toEqual(shape(source));
    expect(formatGraphQL(formatted)).toBe(formatted);
  });
});

describe('renderIntrospectionToSDL', () => {
  // Not in the spec: the Explorer's SDL tab must describe the schema the server has.
  test('prints SDL that builds the same schema as the one introspected', () => {
    const sdl = `
      """A colour"""
      enum Color { RED GREEN @deprecated(reason: "Use RED") BLUE }
      """Anything with an id"""
      interface Node { id: ID! }
      interface Named implements Node { id: ID! name(upper: Boolean = false): String }
      type User implements Node & Named {
        id: ID!
        name(upper: Boolean = false): String
        "Favourite colour" color: Color @deprecated
        friends(first: Int = 10, after: String): [User!]!
        matrix: [[Float]]!
      }
      type Org implements Node { id: ID! members(filter: Filter = { color: RED, tags: ["a"] }): [User] }
      union Owner = User | Org
      input Filter { color: Color = GREEN, tags: [String!], nested: Filter, "Free text" q: String = "x\\"y" }
      scalar DateTime
      type Query { node(id: ID!): Node owner: Owner now: DateTime search(filter: Filter!): [Node!] }
      type Mutation { rename(id: ID!, name: String!): User }
      type Subscription { ticks: Int }
    `;
    const schema = gql.buildSchema(sdl);
    const introspection = gql.graphqlSync({ schema, source: gql.getIntrospectionQuery() });
    const indexed = indexIntrospectionSchema(introspection.data);
    expect(indexed).not.toBeNull();
    const printed = renderIntrospectionToSDL(indexed!);
    const sorted = (s: ReturnType<typeof gql.buildSchema>) => gql.printSchema(gql.lexicographicSortSchema(s));
    expect(sorted(gql.buildSchema(printed))).toBe(sorted(schema));
  });
});
