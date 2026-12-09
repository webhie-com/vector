// Schemas and documents that nest selections through an interface or union field, the shape that
// made compiled plans grow exponentially (VEC-121), and a probe for what one request costs.
import { heapSize } from 'bun:jsc';
import {
  GraphQLEnumType,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  type GraphQLOutputType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
} from 'graphql';
import { timingChecksEnabled } from './timing';

export interface RecursiveShape {
  readonly implementations: number;
  /** What `kid` (and the root `node`) returns: the `Node` interface or a union of its implementations. */
  readonly abstract: 'interface' | 'union';
  readonly wrap: 'nullable' | 'nonNull' | 'list';
  /**
   * How each level selects `f0` and `kid`: as fields of `Node` (interface only), in an inline
   * fragment on `Node`, or in one named fragment per level.
   */
  readonly style: 'fields' | 'inline' | 'named';
  /** Makes `f0` an enum with this many values (`v0`, `v1`, ...) instead of a String; the data is the same. */
  readonly enumValues?: number;
}

/**
 * `interface Node { f0: String, kid: K, size(of: [Int]): Int }`, implemented by `Impl0` ...
 * `Impl<n-1>`, where `K` is `Node` or `union Kid = Impl0 | ...`, wrapped as the shape says;
 * `Query.node` returns `K` too. Objects carry `__typename`, the object at level `i` is
 * `Impl<i mod n>` with `f0: "v<i>"`, and `size` counts the items of its argument.
 */
export function recursiveSchema(shape: RecursiveShape): GraphQLSchema {
  const at = (level: number) => ({ __typename: `Impl${level % shape.implementations}`, level, f0: `v${level}` });
  const wrapped = (level: number) => (shape.wrap === 'list' ? [at(level)] : at(level));
  let kidType: GraphQLOutputType;
  const kid = () => ({ type: kidType, resolve: (source: { level: number }) => wrapped(source.level + 1) });
  const leaf =
    shape.enumValues === undefined
      ? GraphQLString
      : new GraphQLEnumType({
          name: 'Leaf',
          values: Object.fromEntries(Array.from({ length: shape.enumValues }, (_, i) => [`v${i}`, {}])),
        });
  const fields = () => ({
    f0: { type: leaf },
    kid: kid(),
    size: {
      type: GraphQLInt,
      args: { of: { type: new GraphQLList(GraphQLInt) } },
      resolve: (_source: unknown, args: { of?: readonly unknown[] | null }) => args.of?.length ?? 0,
    },
  });
  const Node: GraphQLInterfaceType = new GraphQLInterfaceType({ name: 'Node', fields });
  const implementations = Array.from(
    { length: shape.implementations },
    (_, i) => new GraphQLObjectType({ name: `Impl${i}`, interfaces: [Node], fields })
  );
  const target = shape.abstract === 'interface' ? Node : new GraphQLUnionType({ name: 'Kid', types: implementations });
  kidType =
    shape.wrap === 'nonNull' ? new GraphQLNonNull(target) : shape.wrap === 'list' ? new GraphQLList(target) : target;
  return new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: { node: { type: kidType, resolve: () => wrapped(0) } },
    }),
    types: implementations,
  });
}

/** `{ node { f0 kid { f0 kid { ... f0 } } } }` with `depth` nested `kid`s, in the shape's style. */
export function recursiveQuery(shape: RecursiveShape, depth: number): string {
  if (shape.style === 'named') {
    const fragments = Array.from({ length: depth + 1 }, (_, level) =>
      level < depth ? `fragment L${level} on Node { f0 kid { ...L${level + 1} } }` : `fragment L${level} on Node { f0 }`
    );
    return `{ node { ...L0 } } ${fragments.join(' ')}`;
  }
  const level = (inner: string) => (shape.style === 'inline' ? `... on Node { ${inner} }` : inner);
  let selection = level('f0');
  for (let i = 0; i < depth; i += 1) {
    selection = level(`f0 kid { ${selection} }`);
  }
  return `{ node { ${selection} } }`;
}

/** `node` in the data for `recursiveQuery(shape, depth)` when `kid` is not a list: `f0` and `kid` at each level. */
export function chainData(depth: number, level = 0): Record<string, unknown> {
  return level < depth ? { f0: `v${level}`, kid: chainData(depth, level + 1) } : { f0: `v${level}` };
}

/**
 * `{ node { ... on Impl0 { kid { f0 } } ... on Impl1 { kid { f0 } } ... } }`: every implementation
 * selects `kid` in its own fragment, so each one reaches a different selection set.
 */
export function fanOutQuery(implementations: number): string {
  const branches = Array.from({ length: implementations }, (_, i) => `... on Impl${i} { kid { f0 } }`);
  return `{ node { ${branches.join(' ')} } }`;
}

const ALIASES = ['a0', 'a1', 'a2', 'a3'];
/** `{ a0: node { f0 } a1: ... a3: node { f0 } }`: four selection sets, each over every implementation. */
export const ALIASED_QUERY = `{ ${ALIASES.map((alias) => `${alias}: node { f0 }`).join(' ')} }`;
/** The data for `ALIASED_QUERY`. */
export const ALIASED_DATA = Object.fromEntries(ALIASES.map((alias) => [alias, { f0: 'v0' }]));

export interface RequestCost<T> {
  readonly result: T;
  readonly ms: number;
  /**
   * Heap still in use after a full collection, such as the plan a handler caches for the document
   * (keep the handler referenced until after the measurement).
   */
  readonly retainedBytes: number;
  readonly rssGrowthBytes: number;
}

/** Runs `request` and reports its wall time and the memory it left behind or grew the process by. */
export async function measureRequest<T>(request: () => Promise<T>): Promise<RequestCost<T>> {
  Bun.gc(true);
  const heapBefore = heapSize();
  const rssBefore = process.memoryUsage().rss;
  const start = performance.now();
  const result = await request();
  const ms = performance.now() - start;
  const rssGrowthBytes = process.memoryUsage().rss - rssBefore;
  Bun.gc(true);
  return { result, ms, retainedBytes: heapSize() - heapBefore, rssGrowthBytes };
}

const MB = 1024 * 1024;

/**
 * Ceilings for one request on these shapes: 1 s, 16 MB retained, 100 MB of RSS growth. A plan that
 * grows with selections × possible types needs about 1 MB and a few ms at depth 10 with 50
 * implementations, so they hold on slow machines; a plan that grows with the number of paths
 * passes the memory ceiling by depth 2 (74 MB retained).
 */
export const REQUEST_CEILINGS = { ms: 1000, retainedBytes: 16 * MB, rssGrowthBytes: 100 * MB };

/**
 * The cost as text, for failure messages, and whether it is within `REQUEST_CEILINGS`. The time
 * ceiling is skipped when `timingChecksEnabled` is off (mutation runs); the memory ceilings are not.
 */
export function checkCost(cost: RequestCost<unknown>): { readonly measured: string; readonly withinCeilings: boolean } {
  return {
    measured: `${cost.ms.toFixed(1)} ms, ${(cost.retainedBytes / MB).toFixed(1)} MB retained, ${(cost.rssGrowthBytes / MB).toFixed(1)} MB RSS growth`,
    withinCeilings:
      (!timingChecksEnabled || cost.ms < REQUEST_CEILINGS.ms) &&
      cost.retainedBytes < REQUEST_CEILINGS.retainedBytes &&
      cost.rssGrowthBytes < REQUEST_CEILINGS.rssGrowthBytes,
  };
}
