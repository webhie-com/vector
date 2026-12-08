// Property tests: random GraphQL documents checked against the depth, alias, directive, selection
// and cost rules. Each document is generated together with an independent model that expands it
// (fragments inlined where they are spread) and measures it as the behaviour spec describes; the
// rules must accept exactly the documents whose measured value is within the limit.
//
// - Acyclic documents (operation + a DAG of named fragments + inline fragments + introspection
//   subtrees): `analyzeDocumentLimits` and the standalone validation rules agree with the model.
// - Cyclic fragment groups: the analysis terminates, a cycle through a field always exceeds the
//   depth limit, a simple cycle is measured exactly (one pass around it), and a branching cycle is
//   measured at least that much.
// - Cost: random selections over a schema with lists, nested lists, sizing arguments and
//   `cost` / `listSize` overrides, measured with BigInt so overflowing multipliers stay exact.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import type { DocumentNode, OperationDefinitionNode, ValidationRule } from 'graphql';
import {
  aliasLimitRule,
  analyzeDocumentLimits,
  depthLimitRule,
  requireGraphqlPeer,
  selectionLimitRule,
} from '../../src/graphql';
import { analyzeOperationCost } from '../../src/graphql/rules';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const gql = requireGraphqlPeer();
const { buildSchema, parse, validate } = gql;

// ---------------------------------------------------------------------------------------------
// Document model
// ---------------------------------------------------------------------------------------------

type Sel =
  | { kind: 'field'; name: string; alias: boolean; directives: number; children?: Sel[] }
  | { kind: 'inline'; typed: boolean; children: Sel[] }
  | { kind: 'spread'; target: number };

interface Metrics {
  depth: number;
  aliases: number;
  selections: number;
  maxDirectives: number;
}

const ZERO: Metrics = { depth: 0, aliases: 0, selections: 0, maxDirectives: 0 };

/**
 * Measures a selection set with every fragment spread expanded where it appears. Fields count one
 * level of depth; inline fragments and spreads add none; `__schema` / `__type` and everything under
 * them add no depth but still count aliases, directives and selections.
 */
function measure(selections: readonly Sel[], fragments: readonly Sel[][], inIntrospection = false): Metrics {
  const total = { ...ZERO };
  for (const sel of selections) {
    let part: Metrics;
    if (sel.kind === 'field') {
      const exempt = inIntrospection || sel.name === '__schema' || sel.name === '__type';
      const child = sel.children ? measure(sel.children, fragments, exempt) : ZERO;
      part = {
        depth: exempt ? 0 : 1 + child.depth,
        aliases: (sel.alias ? 1 : 0) + child.aliases,
        selections: 1 + child.selections,
        maxDirectives: Math.max(sel.directives, child.maxDirectives),
      };
    } else {
      const body = sel.kind === 'inline' ? sel.children : (fragments[sel.target] ?? []);
      part = measure(body, fragments, inIntrospection);
    }
    total.depth = Math.max(total.depth, part.depth);
    total.aliases += part.aliases;
    total.selections += part.selections;
    total.maxDirectives = Math.max(total.maxDirectives, part.maxDirectives);
  }
  return total;
}

let aliasCounter = 0;
function render(selections: readonly Sel[]): string {
  return selections
    .map((sel) => {
      if (sel.kind === 'spread') return `...F${sel.target}`;
      if (sel.kind === 'inline') return `...${sel.typed ? ' on Query' : ''} { ${render(sel.children)} }`;
      const alias = sel.alias ? `x${(aliasCounter += 1)}: ` : '';
      const directives = Array.from({ length: sel.directives }, (_, i) => ` @d${i}`).join('');
      const children = sel.children ? ` { ${render(sel.children)} }` : '';
      return `${alias}${sel.name}${directives}${children}`;
    })
    .join(' ');
}

/** Raw selections whose spreads carry a number that is mapped onto a valid fragment later. */
type RawSel =
  | { kind: 'field'; name: string; alias: boolean; directives: number; children?: RawSel[] }
  | { kind: 'inline'; typed: boolean; children: RawSel[] }
  | { kind: 'spread'; pick: number };

const leafName = fc.constantFrom('a', 'b', '__typename');
const parentName = fc.constantFrom('node', 'other', '__schema', '__type');

const rawSelections: fc.Arbitrary<RawSel[]> = fc.letrec<{ set: RawSel[]; sel: RawSel }>((tie) => ({
  set: fc.array(tie('sel'), { minLength: 1, maxLength: 4 }),
  sel: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.record({
      kind: fc.constant('field' as const),
      name: leafName,
      alias: fc.boolean(),
      directives: fc.nat({ max: 4 }),
    }),
    fc.record({
      kind: fc.constant('field' as const),
      name: parentName,
      alias: fc.boolean(),
      directives: fc.nat({ max: 4 }),
      children: tie('set'),
    }),
    fc.record({ kind: fc.constant('inline' as const), typed: fc.boolean(), children: tie('set') }),
    fc.record({ kind: fc.constant('spread' as const), pick: fc.nat() })
  ),
})).set as fc.Arbitrary<RawSel[]>;

/** Maps spreads to fragment `targets`; with no target a spread becomes a leaf field. */
function resolveSpreads(raw: readonly RawSel[], targets: readonly number[]): Sel[] {
  return raw.map((sel): Sel => {
    if (sel.kind === 'spread') {
      const target = targets[sel.pick % Math.max(targets.length, 1)];
      return target === undefined
        ? { kind: 'field', name: 'a', alias: false, directives: 0 }
        : { kind: 'spread', target };
    }
    if (sel.kind === 'inline')
      return { kind: 'inline', typed: sel.typed, children: resolveSpreads(sel.children, targets) };
    const { children, ...field } = sel;
    return children ? { ...field, children: resolveSpreads(children, targets) } : field;
  });
}

function spreadsOf(selections: readonly Sel[], out: number[] = []): number[] {
  for (const sel of selections) {
    if (sel.kind === 'spread') out.push(sel.target);
    else if (sel.children) spreadsOf(sel.children, out);
  }
  return out;
}

interface AcyclicDocument {
  operation: Sel[];
  fragments: Sel[][];
}

/**
 * An operation and a DAG of fragments: fragment `i` spreads only fragments after it. Every
 * fragment is reachable from the operation (unreachable ones are spread at its root), so the
 * document has no orphan fragments.
 */
const acyclicDocument: fc.Arbitrary<AcyclicDocument> = fc
  .tuple(rawSelections, fc.array(rawSelections, { maxLength: 4 }))
  .map(([rawOperation, rawFragments]) => {
    const count = rawFragments.length;
    const fragments = rawFragments.map((raw, i) =>
      resolveSpreads(
        raw,
        Array.from({ length: count - i - 1 }, (_, j) => i + 1 + j)
      )
    );
    const operation = resolveSpreads(
      rawOperation,
      Array.from({ length: count }, (_, j) => j)
    );
    const reached = new Set<number>();
    const queue = spreadsOf(operation);
    while (queue.length > 0) {
      const next = queue.pop() as number;
      if (reached.has(next)) continue;
      reached.add(next);
      queue.push(...spreadsOf(fragments[next] ?? []));
    }
    for (let i = 0; i < count; i += 1) {
      if (!reached.has(i)) {
        operation.push({ kind: 'spread', target: i });
        reached.add(i);
        for (const target of spreadsOf(fragments[i] ?? [])) reached.add(target);
      }
    }
    return { operation, fragments };
  });

function renderDocument(operation: readonly Sel[], fragments: readonly (Sel[] | undefined)[]): string {
  const fragmentText = fragments
    .map((body, i) => (body === undefined ? '' : `fragment F${i} on Query { ${render(body)} }`))
    .join('\n');
  return `query { ${render(operation)} }\n${fragmentText}`;
}

type Limit = number | false;

/** A limit off (`false` or `0`), near the measured value, or anywhere in a small range. */
const limitChoice = fc.oneof(
  fc.constant({ kind: 'off' as const, value: false as const }),
  fc.constant({ kind: 'off' as const, value: 0 }),
  fc.record({ kind: fc.constant('near' as const), offset: fc.integer({ min: -2, max: 2 }) }),
  fc.record({ kind: fc.constant('abs' as const), value: fc.integer({ min: 1, max: 40 }) })
);
type LimitChoice = typeof limitChoice extends fc.Arbitrary<infer T> ? T : never;

function pickLimit(choice: LimitChoice, measured: number): Limit {
  if (choice.kind === 'off') return choice.value;
  if (choice.kind === 'abs') return choice.value;
  return Math.max(1, measured + choice.offset);
}

const exceeds = (limit: Limit, measured: number): boolean => limit !== false && limit > 0 && measured > limit;
const codes = (errors: readonly { extensions?: Record<string, unknown> }[]): string[] =>
  errors.map((error) => String(error.extensions?.code)).sort();

const RULE_SCHEMA = buildSchema('type Query { a: String }');
function validateWith(document: DocumentNode, rule: ValidationRule): string[] {
  return codes(validate(RULE_SCHEMA, document, [rule]));
}

describe('analyzeDocumentLimits over random acyclic documents', () => {
  // @behaviour GQL-LIMIT-011
  test('rejects exactly the limits the expanded document exceeds', () => {
    fc.assert(
      fc.property(
        acyclicDocument,
        fc.record({ depth: limitChoice, aliases: limitChoice, directives: limitChoice, selections: limitChoice }),
        ({ operation, fragments }, choices) => {
          const measured = measure(operation, fragments);
          const limits = {
            depth: pickLimit(choices.depth, measured.depth),
            aliases: pickLimit(choices.aliases, measured.aliases),
            directives: pickLimit(choices.directives, measured.maxDirectives),
            selections: pickLimit(choices.selections, measured.selections),
          };
          const expected = [
            ...(exceeds(limits.depth, measured.depth) ? ['DEPTH_LIMIT_EXCEEDED'] : []),
            ...(exceeds(limits.aliases, measured.aliases) ? ['ALIAS_LIMIT_EXCEEDED'] : []),
            ...(exceeds(limits.directives, measured.maxDirectives) ? ['DIRECTIVE_LIMIT_EXCEEDED'] : []),
            ...(exceeds(limits.selections, measured.selections) ? ['SELECTION_LIMIT_EXCEEDED'] : []),
          ].sort();
          const document = parse(renderDocument(operation, fragments));
          expect({ limits, measured, codes: codes(analyzeDocumentLimits(document, limits)) }).toEqual({
            limits,
            measured,
            codes: expected,
          });
        }
      ),
      { numRuns }
    );
  });

  // @behaviour GQL-LIMIT-012
  test('the standalone validation rules agree with the model through graphql-js validate()', () => {
    fc.assert(
      fc.property(
        acyclicDocument,
        fc.integer({ min: -1, max: 1 }),
        fc.integer({ min: -1, max: 1 }),
        ({ operation, fragments }, offset, directiveOffset) => {
          const measured = measure(operation, fragments);
          const document = parse(renderDocument(operation, fragments));
          const depth = Math.max(1, measured.depth + offset);
          const aliases = Math.max(1, measured.aliases + offset);
          const selections = Math.max(1, measured.selections + offset);
          const directives = Math.max(1, measured.maxDirectives + directiveOffset);

          expect(validateWith(document, depthLimitRule(depth))).toEqual(
            measured.depth > depth ? ['DEPTH_LIMIT_EXCEEDED'] : []
          );
          expect(validateWith(document, selectionLimitRule(selections))).toEqual(
            measured.selections > selections ? ['SELECTION_LIMIT_EXCEEDED'] : []
          );
          expect(validateWith(document, aliasLimitRule(aliases, { maxDirectivesPerField: directives }))).toEqual(
            [
              ...(measured.aliases > aliases ? ['ALIAS_LIMIT_EXCEEDED'] : []),
              ...(measured.maxDirectives > directives ? ['DIRECTIVE_LIMIT_EXCEEDED'] : []),
            ].sort()
          );
          // Without maxDirectivesPerField only the alias limit applies here: no generated field comes
          // near aliasLimitRule's default of 50 directives (tested at 50/51 in limits.test.ts).
          expect(validateWith(document, aliasLimitRule(aliases))).toEqual(
            measured.aliases > aliases ? ['ALIAS_LIMIT_EXCEEDED'] : []
          );
          // 0 turns a standalone rule off.
          expect(validateWith(document, depthLimitRule(0))).toEqual([]);
          expect(validateWith(document, selectionLimitRule(0))).toEqual([]);
          expect(validateWith(document, aliasLimitRule(0, { maxDirectivesPerField: 0 }))).toEqual([]);
        }
      ),
      { numRuns }
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Cyclic fragment groups
// ---------------------------------------------------------------------------------------------

interface CyclicDocument {
  /** Fragment bodies: cycle members first (C0 -> C1 -> ... -> C0), then external fragments. */
  fragments: Sel[][];
  cycleSize: number;
  /** Where each cycle member spreads the next one. */
  placements: ('top' | 'inline' | 'field')[];
  /** Extra spreads from a cycle member back into the cycle (branching), at the top level. */
  extra: { from: number; to: number }[];
  operationFields: Sel[];
}

const leafField = fc.record({
  kind: fc.constant('field' as const),
  name: fc.constantFrom('a', 'b'),
  alias: fc.boolean(),
  directives: fc.nat({ max: 4 }),
});

const cyclicDocument: fc.Arbitrary<CyclicDocument> = fc
  .record({
    cycleSize: fc.integer({ min: 1, max: 4 }),
    bases: fc.array(fc.array(leafField, { maxLength: 3 }), { minLength: 4, maxLength: 4 }),
    placements: fc.array(fc.constantFrom('top' as const, 'inline' as const, 'field' as const), {
      minLength: 4,
      maxLength: 4,
    }),
    extra: fc.array(fc.record({ from: fc.nat(), to: fc.nat() }), { maxLength: 3 }),
    externals: fc.array(fc.array(leafField, { minLength: 1, maxLength: 3 }), { maxLength: 2 }),
    externalUses: fc.array(fc.record({ from: fc.nat(), external: fc.nat() }), { maxLength: 3 }),
    operationFields: fc.array(leafField, { maxLength: 2 }),
  })
  .map(({ cycleSize, bases, placements, extra, externals, externalUses, operationFields }) => {
    const usedPlacements = placements.slice(0, cycleSize);
    const extras = extra.map(({ from, to }) => ({ from: from % cycleSize, to: to % cycleSize }));
    const fragments: Sel[][] = [];
    for (let i = 0; i < cycleSize; i += 1) {
      const next: Sel = { kind: 'spread', target: (i + 1) % cycleSize };
      const placement = usedPlacements[i];
      const spread: Sel =
        placement === 'top'
          ? next
          : placement === 'inline'
            ? { kind: 'inline', typed: true, children: [next] }
            : { kind: 'field', name: 'node', alias: false, directives: 0, children: [next] };
      fragments.push([...(bases[i] ?? []), spread]);
    }
    for (const { from, to } of extras) fragments[from]?.push({ kind: 'spread', target: to });
    // External (acyclic, spread-free) fragments, only those a cycle member spreads.
    const usedExternals =
      externals.length === 0 ? [] : [...new Set(externalUses.map(({ external }) => external % externals.length))];
    for (const { from, external } of externalUses) {
      if (externals.length === 0) break;
      const index = usedExternals.indexOf(external % externals.length);
      fragments[from % cycleSize]?.push({ kind: 'spread', target: cycleSize + index });
    }
    for (const external of usedExternals) fragments.push(externals[external] ?? []);
    return { fragments, cycleSize, placements: usedPlacements, extra: extras, operationFields };
  });

/** One pass around the cycle: each member's own fields plus its external fragments, counted once. */
function onePassAroundCycle(doc: CyclicDocument): Metrics {
  const external = (body: readonly Sel[]): Sel[] =>
    body.flatMap((sel): Sel[] => {
      if (sel.kind === 'spread') return sel.target >= doc.cycleSize ? [sel] : [];
      if (sel.kind === 'inline') return [{ ...sel, children: external(sel.children) }];
      return [sel.children ? { ...sel, children: external(sel.children) } : sel];
    });
  const members = doc.fragments.slice(0, doc.cycleSize).flatMap((body) => external(body));
  return measure([...doc.operationFields, ...members], doc.fragments);
}

describe('analyzeDocumentLimits over random cyclic fragment groups', () => {
  // @behaviour GQL-LIMIT-011
  test('terminates; a cycle through a field always exceeds depth; a simple cycle is measured exactly', () => {
    fc.assert(
      fc.property(
        cyclicDocument,
        fc.record({ depth: limitChoice, aliases: limitChoice, directives: limitChoice, selections: limitChoice }),
        (doc, choices) => {
          const pass = onePassAroundCycle(doc);
          const limits = {
            depth: pickLimit(choices.depth, pass.depth),
            aliases: pickLimit(choices.aliases, pass.aliases),
            directives: pickLimit(choices.directives, pass.maxDirectives),
            selections: pickLimit(choices.selections, pass.selections),
          };
          const operation: Sel[] = [{ kind: 'spread', target: 0 }, ...doc.operationFields];
          const document = parse(renderDocument(operation, doc.fragments));
          // Terminates on a cycle (a hang fails on the test timeout).
          const found = codes(analyzeDocumentLimits(document, limits));

          const throughField = doc.placements.includes('field');
          const simple = doc.extra.length === 0;
          const label = { placements: doc.placements, extra: doc.extra, limits, pass };

          // Depth: unrolling a cycle through a field nests without end; otherwise one pass is exact.
          const depthExceeded =
            limits.depth !== false && limits.depth > 0 && (throughField || pass.depth > limits.depth);
          expect({ ...label, depth: found.includes('DEPTH_LIMIT_EXCEEDED') }).toEqual({
            ...label,
            depth: depthExceeded,
          });
          // Directives are per field, so exact.
          expect({ ...label, directives: found.includes('DIRECTIVE_LIMIT_EXCEEDED') }).toEqual({
            ...label,
            directives: exceeds(limits.directives, pass.maxDirectives),
          });
          // Additive metrics: exact for a simple cycle, at least one pass for a branching one.
          for (const [code, limit, measured] of [
            ['ALIAS_LIMIT_EXCEEDED', limits.aliases, pass.aliases],
            ['SELECTION_LIMIT_EXCEEDED', limits.selections, pass.selections],
          ] as const) {
            if (exceeds(limit, measured)) {
              expect({ ...label, code, found }).toEqual({ ...label, code, found: expect.arrayContaining([code]) });
            } else if (simple) {
              expect({ ...label, code, found: found.includes(code) }).toEqual({ ...label, code, found: false });
            }
          }
        }
      ),
      { numRuns }
    );
  });
});

describe('analyzeDocumentLimits: fragments outside the operation', () => {
  // @behaviour GQL-LIMIT-011
  test('an orphan or a duplicate fragment definition is measured too, including what it spreads', () => {
    const shared = 'fragment Wide on Query { w1: a w2: a w3: a }';
    const cases = [
      // Orphan: never spread by the operation.
      `query { a } fragment Orphan on Query { ...Wide ...Wide } ${shared}`,
      // Duplicate name: the second definition is not the one spreads resolve to, but it still counts.
      `query { ...Dup } fragment Dup on Query { a } fragment Dup on Query { ...Wide ...Wide } ${shared}`,
      `query { ...Dup } fragment Dup on Query { a } fragment Dup on Query { a } fragment Dup on Query { ...Wide x: a } ${shared}`,
    ];
    for (const text of cases) {
      const document = parse(text);
      expect({ text, codes: codes(analyzeDocumentLimits(document, { aliases: 3 })) }).toEqual({
        text,
        codes: ['ALIAS_LIMIT_EXCEEDED'],
      });
      expect({ text, codes: codes(analyzeDocumentLimits(document, { aliases: 20 })) }).toEqual({ text, codes: [] });
    }
    // Depth and selections reached through a duplicate definition's spreads count as well.
    const deepDuplicate = parse(
      'query { ...Dup } fragment Dup on Query { a } fragment Dup on Query { node { ...Deep ...Deep } } ' +
        'fragment Deep on Query { node { node { a b c } } }'
    );
    expect(codes(analyzeDocumentLimits(deepDuplicate, { depth: 3, selections: 9 }))).toEqual([
      'DEPTH_LIMIT_EXCEEDED',
      'SELECTION_LIMIT_EXCEEDED',
    ]);
    expect(codes(analyzeDocumentLimits(deepDuplicate, { depth: 4, selections: 100 }))).toEqual([]);
    // A directive-heavy field inside a fragment reached only through another fragment is found.
    const nested = parse(
      'query { ...Outer } fragment Outer on Query { ...Inner } fragment Inner on Query { a @x @y @z }'
    );
    expect(codes(analyzeDocumentLimits(nested, { directives: 2 }))).toEqual(['DIRECTIVE_LIMIT_EXCEEDED']);
    const duplicateNested = parse(
      'query { ...D } fragment D on Query { a } fragment D on Query { ...Inner } fragment Inner on Query { a @x @y @z }'
    );
    expect(codes(analyzeDocumentLimits(duplicateNested, { directives: 2 }))).toEqual(['DIRECTIVE_LIMIT_EXCEEDED']);
  });
});

// ---------------------------------------------------------------------------------------------
// Cost
// ---------------------------------------------------------------------------------------------

const { GraphQLID, GraphQLInt, GraphQLList, GraphQLObjectType, GraphQLSchema, GraphQLString } = gql;

interface FieldSpec {
  name: string;
  /** Number of list wrappers around the named type: 0 (not a list), 1 (`[T]`) or 2 (`[[T]]`). */
  lists: 0 | 1 | 2;
  /** Object fields have children; leaves do not. */
  object: boolean;
  /** Accepts `first`, `last`, `limit` and `take` arguments. */
  sized: boolean;
  cost?: number;
  listSize?: number;
}

const ITEM_FIELDS: FieldSpec[] = [
  { name: 'id', lists: 0, object: false, sized: false },
  { name: 'tags', lists: 1, object: false, sized: false },
  { name: 'heavy', lists: 0, object: false, sized: false, cost: 7 },
  { name: 'child', lists: 0, object: true, sized: false },
  { name: 'items', lists: 1, object: true, sized: true },
  { name: 'few', lists: 1, object: true, sized: false, listSize: 3 },
  { name: 'none', lists: 1, object: true, sized: true, listSize: 0 },
  { name: 'matrix', lists: 2, object: true, sized: false },
  { name: 'pricey', lists: 1, object: true, sized: true, cost: 5, listSize: 2 },
];

const Item: InstanceType<typeof GraphQLObjectType> = new GraphQLObjectType({
  name: 'Item',
  fields: () =>
    Object.fromEntries(
      ITEM_FIELDS.map((spec) => {
        let type: unknown = spec.object ? Item : spec.name === 'id' ? GraphQLID : GraphQLString;
        for (let i = 0; i < spec.lists; i += 1) type = new GraphQLList(type as never);
        const extensions: Record<string, number> = {};
        if (spec.cost !== undefined) extensions.cost = spec.cost;
        if (spec.listSize !== undefined) extensions.listSize = spec.listSize;
        return [
          spec.name,
          {
            type: type as never,
            ...(spec.sized
              ? {
                  args: {
                    first: { type: GraphQLInt },
                    last: { type: GraphQLInt },
                    limit: { type: GraphQLInt },
                    take: { type: GraphQLInt },
                  },
                }
              : {}),
            extensions,
          },
        ];
      })
    ),
});
const COST_SCHEMA = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: () => ({
      root: { type: Item },
      roots: { type: new GraphQLList(Item), args: { first: { type: GraphQLInt } } },
    }),
  }),
});

type SizeArgs = Partial<Record<'first' | 'last' | 'limit' | 'take', number>>;
type CostSel =
  | {
      kind: 'field';
      spec: FieldSpec;
      args: SizeArgs;
      children: CostSel[];
    }
  | { kind: 'typename' }
  | { kind: 'inline'; children: CostSel[] };

const sizeArg = fc.option(fc.integer({ min: -2, max: 12 }), { nil: undefined });
const costSelections: fc.Arbitrary<CostSel[]> = fc.letrec<{ set: CostSel[]; sel: CostSel }>((tie) => ({
  set: fc.array(tie('sel'), { minLength: 1, maxLength: 3 }),
  sel: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.constant({ kind: 'typename' as const }),
    fc.record({
      kind: fc.constant('field' as const),
      spec: fc.constantFrom(...ITEM_FIELDS.filter((spec) => !spec.object)),
      args: fc.constant(null).map((): SizeArgs => ({})),
      children: fc.constant(null).map((): CostSel[] => []),
    }),
    fc.record({
      kind: fc.constant('field' as const),
      spec: fc.constantFrom(...ITEM_FIELDS.filter((spec) => spec.object)),
      args: fc.record({ first: sizeArg, last: sizeArg, limit: sizeArg, take: sizeArg }),
      children: tie('set'),
    }),
    fc.record({ kind: fc.constant('inline' as const), children: tie('set') })
  ),
})).set as fc.Arbitrary<CostSel[]>;

let costAlias = 0;
function renderCost(selections: readonly CostSel[]): string {
  return selections
    .map((sel) => {
      if (sel.kind === 'typename') return '__typename';
      if (sel.kind === 'inline') return `... on Item { ${renderCost(sel.children)} }`;
      const args = sel.spec.sized
        ? Object.entries(sel.args)
            .filter(([, value]) => value !== undefined)
            .map(([name, value]) => `${name}: ${value}`)
        : [];
      const argText = args.length > 0 ? `(${args.join(', ')})` : '';
      const children = sel.spec.object ? ` { ${renderCost(sel.children)} }` : '';
      // Aliases keep repeated fields with different arguments apart.
      return `c${(costAlias += 1)}: ${sel.spec.name}${argText}${children}`;
    })
    .join(' ');
}

/**
 * Cost per GQL-LIMIT-016/017/019/020, in BigInt: a field costs its `cost` (default 1) plus, for a
 * list, `size * max(cost of one item, 1)`, with one more `listSize`/default factor per inner list;
 * a list's size is its largest non-negative `first`/`last`/`limit`, else `listSize`, else the
 * default. `__typename` is free.
 */
function modelCost(selections: readonly CostSel[], defaultListSize: number): bigint {
  let total = 0n;
  for (const sel of selections) {
    if (sel.kind === 'typename') continue;
    if (sel.kind === 'inline') {
      total += modelCost(sel.children, defaultListSize);
      continue;
    }
    const own = BigInt(sel.spec.cost ?? 1);
    const perItem = sel.spec.object ? modelCost(sel.children, defaultListSize) : 0n;
    if (sel.spec.lists === 0) {
      total += own + perItem;
      continue;
    }
    const fallback = BigInt(sel.spec.listSize ?? defaultListSize);
    const sizes = sel.spec.sized
      ? [sel.args.first, sel.args.last, sel.args.limit].filter((v): v is number => v !== undefined && v >= 0)
      : [];
    let items = sizes.length > 0 ? BigInt(Math.max(...sizes)) : fallback;
    for (let inner = 1; inner < sel.spec.lists; inner += 1) items *= fallback;
    total += own + items * (perItem > 1n ? perItem : 1n);
  }
  return total;
}

describe('analyzeOperationCost over random selections', () => {
  // @behaviour GQL-LIMIT-016 GQL-LIMIT-017 GQL-LIMIT-019 GQL-LIMIT-020
  test('accepts an operation exactly when its modelled cost is within maxCost', () => {
    fc.assert(
      fc.property(
        costSelections,
        fc.integer({ min: 1, max: 12 }),
        fc.oneof(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 1, max: 1_000_000 })),
        fc.integer({ min: -3, max: 3 }),
        (selections, defaultListSize, absoluteMax, offset) => {
          const text = `query { root { ${renderCost(selections)} } }`;
          const document = parse(text);
          const operation = document.definitions[0] as OperationDefinitionNode;
          const expected = 1n + modelCost(selections, defaultListSize);
          // Half the runs put maxCost right next to the expected cost.
          const maxCost =
            offset === 0 ? absoluteMax : expected < 1_000_000n ? Math.max(1, Number(expected) + offset) : absoluteMax;
          const { cost } = analyzeOperationCost(COST_SCHEMA, document, operation, { maxCost, defaultListSize });
          const label = { text, defaultListSize, maxCost, expected: String(expected) };
          expect({ ...label, rejected: cost > maxCost }).toEqual({ ...label, rejected: expected > BigInt(maxCost) });
          if (expected <= BigInt(maxCost)) {
            expect({ ...label, cost }).toEqual({ ...label, cost: Number(expected) });
          } else {
            expect({ ...label, cost }).toEqual({ ...label, cost: maxCost + 1 });
          }
        }
      ),
      { numRuns }
    );
  });

  // @behaviour GQL-LIMIT-018
  test('named, repeated and inline fragments cost the same as the selections written out', () => {
    fc.assert(
      fc.property(costSelections, fc.integer({ min: 1, max: 3 }), (selections, repeats) => {
        const body = renderCost(selections);
        const inlined = parse(`query { root { ${Array.from({ length: repeats }, () => body).join(' ')} } }`);
        const viaFragments = parse(
          `query { root { ${Array.from({ length: repeats }, (_, i) => (i % 2 === 0 ? '...Body' : `... on Item { ...Body }`)).join(' ')} } } fragment Body on Item { ${body} }`
        );
        const options = { maxCost: Number.MAX_SAFE_INTEGER - 1, defaultListSize: 10 };
        const cost = (doc: DocumentNode) =>
          analyzeOperationCost(COST_SCHEMA, doc, doc.definitions[0] as OperationDefinitionNode, options).cost;
        expect(cost(viaFragments)).toBe(cost(inlined));
      }),
      { numRuns }
    );
  });
});
