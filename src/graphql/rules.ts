import type {
  ASTVisitor,
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  FragmentSpreadNode,
  GraphQLError,
  GraphQLField,
  GraphQLInterfaceType,
  GraphQLNamedType,
  GraphQLObjectType,
  GraphQLSchema,
  InlineFragmentNode,
  OperationDefinitionNode,
  SelectionSetNode,
  ValidationContext,
  ValidationRule,
  VariableDefinitionNode,
} from 'graphql';
import { ConfigurationError } from '../errors';
import { coerceVariablesCompat, type GraphQLPeerWithCompat } from './executor';
import { type GraphQLPeerModule, requireGraphqlPeer } from './require-peer';
import type { GraphQLLimits } from './types';

export type { GraphQLLimits };

export const DEFAULT_MAX_DEPTH = 12;
export const DEFAULT_MAX_TOKENS = 5000;
export const DEFAULT_MAX_ALIASES = 30;
export const DEFAULT_MAX_DIRECTIVES = 50;
export const DEFAULT_MAX_SELECTIONS = 1000;
export const DEFAULT_MAX_BODY_BYTES = 1_000_000;
export const DEFAULT_MAX_COST = 10_000;
export const DEFAULT_LIST_SIZE = 10;

export interface ResolvedValidationLimits {
  readonly depth?: number | false;
  readonly aliases?: number | false;
  readonly directives?: number | false;
  readonly selections?: number | false;
}

export interface ResolvedGraphQLLimits extends ResolvedValidationLimits {
  readonly depth: number | false;
  readonly tokens: number | false;
  readonly aliases: number | false;
  readonly directives: number | false;
  readonly selections: number | false;
  readonly bodyBytes: number;
  readonly executionMs: number | undefined;
  readonly maxCost: number | false;
  readonly defaultListSize: number;
}

export interface AliasLimitRuleOptions {
  readonly maxDirectivesPerField?: number;
}

const INTROSPECTION_CYCLE_FIELDS: ReadonlySet<string> = new Set([
  'fields',
  'inputFields',
  'interfaces',
  'possibleTypes',
]);
const MAX_INTROSPECTION_CYCLE_DEPTH = 2;

type DirectiveLimitNode =
  | FieldNode
  | InlineFragmentNode
  | FragmentSpreadNode
  | OperationDefinitionNode
  | VariableDefinitionNode
  | FragmentDefinitionNode;

interface SpreadEdge {
  readonly target: number;
  readonly edgeDepth: number;
  readonly edgeIntroCycle: number;
  readonly skipDepth: boolean;
}

interface DirectScanResult {
  readonly maxDepth: number;
  readonly maxIntroCycle: number;
  readonly maxTriggeredIntroCycle: number;
  readonly aliases: number;
  readonly selections: number;
  readonly offendingDirectiveNode: DirectiveLimitNode | null;
  readonly edges: SpreadEdge[];
}

function resolveOptionalLimit(
  name: string,
  value: number | false | undefined,
  defaultValue: number | false
): number | false {
  if (value === undefined) {
    return defaultValue;
  }
  if (value === false || value === 0) {
    return false;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ConfigurationError(`GraphQL limits.${name} must be a non-negative finite number or false`);
  }
  return value;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Resolves user-supplied `GraphQLLimits` against safe production defaults.
 *
 * `false` or `0` disables any optional limit (`depth`, `tokens`, `aliases`,
 * `directives`, `selections`, `maxCost`, `executionMs`). `bodyBytes` must always be a
 * positive finite number, and `defaultListSize` a finite number of at least 1.
 */
export function resolveGraphQLLimits(limits?: GraphQLLimits): ResolvedGraphQLLimits {
  const rawBodyBytes = limits?.bodyBytes;
  let bodyBytes: number;
  if (rawBodyBytes === undefined) {
    bodyBytes = DEFAULT_MAX_BODY_BYTES;
  } else if (typeof rawBodyBytes !== 'number' || !Number.isFinite(rawBodyBytes) || rawBodyBytes <= 0) {
    throw new ConfigurationError('GraphQL limits.bodyBytes must be a positive finite number');
  } else {
    bodyBytes = rawBodyBytes;
  }

  const rawExecutionMs = resolveOptionalLimit('executionMs', limits?.executionMs, false);

  const defaultListSize = limits?.defaultListSize === undefined ? DEFAULT_LIST_SIZE : limits.defaultListSize;
  if (!isNonNegativeFinite(defaultListSize) || defaultListSize < 1) {
    throw new ConfigurationError('GraphQL limits.defaultListSize must be a finite number of at least 1');
  }

  return {
    depth: resolveOptionalLimit('depth', limits?.depth, DEFAULT_MAX_DEPTH),
    tokens: resolveOptionalLimit('tokens', limits?.tokens, DEFAULT_MAX_TOKENS),
    aliases: resolveOptionalLimit('aliases', limits?.aliases, DEFAULT_MAX_ALIASES),
    directives: resolveOptionalLimit('directives', limits?.directives, DEFAULT_MAX_DIRECTIVES),
    selections: resolveOptionalLimit('selections', limits?.selections, DEFAULT_MAX_SELECTIONS),
    bodyBytes,
    executionMs: rawExecutionMs === false ? undefined : rawExecutionMs,
    maxCost: resolveOptionalLimit('maxCost', limits?.maxCost, DEFAULT_MAX_COST),
    defaultListSize,
  };
}

function resolveStrictLimit(name: string, value: number | false | undefined): number {
  const resolved = resolveOptionalLimit(name, value, false);
  return resolved === false ? 0 : resolved;
}

function capFor(limit: number): number {
  if (limit <= 0) {
    return 0;
  }
  return limit >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : limit + 1;
}

function satAdd(a: number, b: number, cap: number): number {
  if (a >= cap || b >= cap) {
    return cap;
  }
  return a >= cap - b ? cap : a + b;
}

function satMul(a: number, b: number, cap: number): number {
  if (a <= 0 || b <= 0) {
    return 0;
  }
  if (a >= cap || b >= cap) {
    return cap;
  }
  if (a > cap / b) {
    return cap;
  }
  const product = a * b;
  return product >= cap ? cap : product;
}

function mergeIntroCycleFromEdge(
  edge: SpreadEdge,
  targetIntroCycle: number,
  targetTriggered: number,
  introCycleCap: number,
  currentTriggered: number
): number {
  const fromSpread = edge.skipDepth ? satAdd(edge.edgeIntroCycle, targetIntroCycle, introCycleCap) : 0;
  return Math.max(currentTriggered, targetTriggered, fromSpread);
}

function hasTooManyDirectives(directives: readonly unknown[] | undefined, directiveLimit: number): boolean {
  return directiveLimit > 0 && directives !== undefined && directives.length > directiveLimit;
}

function findOperationDirectiveOffender(
  op: OperationDefinitionNode,
  directiveLimit: number
): DirectiveLimitNode | null {
  if (hasTooManyDirectives(op.directives, directiveLimit)) {
    return op;
  }
  if (op.variableDefinitions !== undefined) {
    for (const varDef of op.variableDefinitions) {
      if (hasTooManyDirectives(varDef.directives, directiveLimit)) {
        return varDef;
      }
    }
  }
  return null;
}

function formatDirectiveLimitMessage(node: DirectiveLimitNode, directiveLimit: number): string {
  switch (node.kind) {
    case 'Field':
      return `Field "${node.name.value}" exceeds maximum allowed directives of ${directiveLimit}.`;
    case 'OperationDefinition':
      return `Operation${node.name ? ` "${node.name.value}"` : ''} exceeds maximum allowed directives of ${directiveLimit}.`;
    case 'VariableDefinition':
      return `Variable "$${node.variable.name.value}" exceeds maximum allowed directives of ${directiveLimit}.`;
    case 'InlineFragment':
      return `Inline fragment exceeds maximum allowed directives of ${directiveLimit}.`;
    case 'FragmentSpread':
      return `Fragment spread "...${node.name.value}" exceeds maximum allowed directives of ${directiveLimit}.`;
    default:
      return `Fragment "${(node as FragmentDefinitionNode).name.value}" exceeds maximum allowed directives of ${directiveLimit}.`;
  }
}

/**
 * Iteratively walks a SelectionSet AST (zero JS call-stack recursion),
 * collecting saturating direct metrics and outgoing `FragmentSpread` edges.
 */
function scanSelectionSetIterative(
  rootSelectionSet: SelectionSetNode,
  depthCap: number,
  introCycleCap: number,
  aliasCap: number,
  directiveLimit: number,
  selectionCap: number,
  fragmentIndexByName: Map<string, number> | null,
  ssStack: SelectionSetNode[],
  depthStack: number[],
  introCycleStack: number[],
  skipStack: boolean[]
): DirectScanResult {
  let maxDepth = 0;
  let maxIntroCycle = 0;
  let maxTriggeredIntroCycle = 0;
  let aliases = 0;
  let selections = 0;
  let offendingDirectiveNode: DirectiveLimitNode | null = null;
  const edges: SpreadEdge[] = [];

  ssStack.length = 0;
  depthStack.length = 0;
  introCycleStack.length = 0;
  skipStack.length = 0;

  ssStack.push(rootSelectionSet);
  depthStack.push(0);
  introCycleStack.push(0);
  skipStack.push(false);

  while (ssStack.length > 0) {
    const ss = ssStack.pop();
    const baseDepth = depthStack.pop();
    const baseIntroCycle = introCycleStack.pop();
    const skipDepth = skipStack.pop();
    if (ss === undefined || baseDepth === undefined || baseIntroCycle === undefined || skipDepth === undefined) {
      continue;
    }

    const items = ss.selections;
    for (let i = 0; i < items.length; i += 1) {
      const sel = items[i];
      if (!sel) {
        continue;
      }

      if (sel.kind === 'Field') {
        if (selectionCap > 0) {
          selections = satAdd(selections, 1, selectionCap);
        }
        if (aliasCap > 0 && sel.alias !== undefined) {
          aliases = satAdd(aliases, 1, aliasCap);
        }
        if (offendingDirectiveNode === null && hasTooManyDirectives(sel.directives, directiveLimit)) {
          offendingDirectiveNode = sel;
        }

        const fieldName = sel.name.value;
        const entersIntrospection = !skipDepth && (fieldName === '__schema' || fieldName === '__type');
        const nextSkipDepth = skipDepth || entersIntrospection;
        let nextDepth = baseDepth;
        let nextIntroCycle = entersIntrospection ? 0 : baseIntroCycle;

        if (depthCap > 0 && !nextSkipDepth) {
          nextDepth = baseDepth >= depthCap ? depthCap : baseDepth + 1;
          if (nextDepth > maxDepth) {
            maxDepth = nextDepth;
          }
        }
        if (INTROSPECTION_CYCLE_FIELDS.has(fieldName)) {
          nextIntroCycle = Math.min(nextIntroCycle + 1, introCycleCap);
          maxIntroCycle = Math.max(maxIntroCycle, nextIntroCycle);
          if (nextSkipDepth) {
            maxTriggeredIntroCycle = Math.max(maxTriggeredIntroCycle, nextIntroCycle);
          }
        }

        if (sel.selectionSet !== undefined) {
          ssStack.push(sel.selectionSet);
          depthStack.push(nextDepth);
          introCycleStack.push(nextIntroCycle);
          skipStack.push(nextSkipDepth);
        }
      } else if (sel.kind === 'InlineFragment') {
        if (offendingDirectiveNode === null && hasTooManyDirectives(sel.directives, directiveLimit)) {
          offendingDirectiveNode = sel;
        }
        ssStack.push(sel.selectionSet);
        depthStack.push(baseDepth);
        introCycleStack.push(baseIntroCycle);
        skipStack.push(skipDepth);
      } else {
        if (offendingDirectiveNode === null && hasTooManyDirectives(sel.directives, directiveLimit)) {
          offendingDirectiveNode = sel;
        }
        if (fragmentIndexByName !== null) {
          const target = fragmentIndexByName.get(sel.name.value);
          if (target !== undefined) {
            edges.push({
              target,
              edgeDepth: skipDepth ? 0 : baseDepth,
              edgeIntroCycle: baseIntroCycle,
              skipDepth,
            });
          }
        }
      }
    }
  }

  return { maxDepth, maxIntroCycle, maxTriggeredIntroCycle, aliases, selections, offendingDirectiveNode, edges };
}

/**
 * Computes a saturating lower/DAG bound for an additive metric (`aliases` or
 * `selections`) on a cyclic SCC in strict `O(|C| + |E_C|)` iterative time.
 *
 * - For simple cycles (`|E_C| === |C|`), returns exact `sccBase` so benign
 *   cycles like `A { hello ...B }`, `B { hello ...A }` pass through to
 *   `NoFragmentCyclesRule` without false limit errors.
 * - For branching cyclic SCCs (`|E_C| > |C|`), combines:
 *   1. `sccBase` (sum of base metrics across `C`),
 *   2. `branchBound` (per-node internal branching multiplier without saturated
 *      subtraction underflow),
 *   3. Reverse-BFS layered DAG DP from `{ w ∈ C : base[w] > 0 }`, and
 *   4. Iterative forward-DAG DFS DP seeded from external entries + furthest
 *      reverse-BFS nodes (with direct `base[target]` on back-edges).
 */
function computeCyclicSccAdditiveMetric(
  component: readonly number[],
  edges: readonly (readonly SpreadEdge[])[],
  sccId: Int32Array,
  cid: number,
  baseVals: Float64Array,
  isEntry: Uint8Array,
  localIdx: Int32Array,
  cap: number
): number {
  if (cap === 0) {
    return 0;
  }

  const k = component.length;
  let sccBase = 0;
  let totalInternalEdges = 0;

  for (let i = 0; i < k; i += 1) {
    const w = component[i];
    if (w === undefined) {
      continue;
    }
    localIdx[w] = i;
    const wBase = baseVals[w] ?? 0;
    if (wBase > 0) {
      sccBase = satAdd(sccBase, wBase, cap);
    }
    const wEdges = edges[w];
    if (wEdges) {
      for (let j = 0; j < wEdges.length; j += 1) {
        const e = wEdges[j];
        if (e && sccId[e.target] === cid) {
          totalInternalEdges += 1;
        }
      }
    }
  }

  if (sccBase === 0) {
    return 0;
  }
  if (sccBase >= cap) {
    return cap;
  }

  // Simple directed cycle (every node has internal in-degree 1 & out-degree 1):
  // exact single-pass sum is `sccBase`.
  if (totalInternalEdges === k) {
    return sccBase;
  }

  let best = sccBase;

  // 1. SCC-wide branching lower bound (since `sccBase < cap`, `sccBase` is
  //    unsaturated and `sccBase - wBase >= 0` is exact with zero underflow).
  for (let i = 0; i < k; i += 1) {
    const w = component[i];
    if (w === undefined) {
      continue;
    }
    const wBase = baseVals[w] ?? 0;
    const otherBase = sccBase - wBase;
    let nonSelf = 0;
    let selfLoops = 0;
    const wEdges = edges[w];
    if (wEdges) {
      for (let j = 0; j < wEdges.length; j += 1) {
        const e = wEdges[j];
        if (!e || sccId[e.target] !== cid) {
          continue;
        }
        if (e.target === w) {
          selfLoops += 1;
        } else {
          nonSelf += 1;
        }
      }
    }
    const extraNonSelf = satMul(nonSelf, otherBase, cap);
    const extraSelf = satMul(selfLoops, sccBase, cap);
    const bound = satAdd(wBase, satAdd(extraNonSelf, extraSelf, cap), cap);
    if (bound > best) {
      best = bound;
      if (best >= cap) {
        return cap;
      }
    }
  }

  // 2. Reverse-BFS layered DAG DP from `S = { li : baseVals[component[li]] > 0 }`:
  //    strictly decreasing distance to `S` forms an acyclic DAG that naturally
  //    captures diamonds regardless of fragment definition order or entry node.
  const revAdj: number[][] = [];
  for (let i = 0; i < k; i += 1) {
    revAdj.push([]);
  }
  for (let i = 0; i < k; i += 1) {
    const u = component[i];
    if (u === undefined) {
      continue;
    }
    const uEdges = edges[u];
    if (!uEdges) {
      continue;
    }
    for (let j = 0; j < uEdges.length; j += 1) {
      const e = uEdges[j];
      if (!e || sccId[e.target] !== cid) {
        continue;
      }
      const lv = localIdx[e.target];
      if (lv !== undefined && lv >= 0) {
        revAdj[lv]?.push(i);
      }
    }
  }

  const dist = new Int32Array(k);
  dist.fill(-1);
  const bfsOrder: number[] = [];
  for (let i = 0; i < k; i += 1) {
    const w = component[i];
    if (w !== undefined && (baseVals[w] ?? 0) > 0) {
      dist[i] = 0;
      bfsOrder.push(i);
    }
  }

  let head = 0;
  while (head < bfsOrder.length) {
    const cur = bfsOrder[head];
    head += 1;
    if (cur === undefined) {
      continue;
    }
    const nextDist = (dist[cur] ?? 0) + 1;
    const preds = revAdj[cur];
    if (!preds) {
      continue;
    }
    for (let j = 0; j < preds.length; j += 1) {
      const p = preds[j];
      if (p !== undefined && dist[p] === -1) {
        dist[p] = nextDist;
        bfsOrder.push(p);
      }
    }
  }

  const revDp = new Float64Array(k);
  for (let idx = 0; idx < bfsOrder.length; idx += 1) {
    const li = bfsOrder[idx];
    if (li === undefined) {
      continue;
    }
    const u = component[li];
    if (u === undefined) {
      continue;
    }
    const du = dist[li] ?? 0;
    let acc = baseVals[u] ?? 0;
    const uEdges = edges[u];
    if (uEdges) {
      for (let j = 0; j < uEdges.length; j += 1) {
        const e = uEdges[j];
        if (!e || sccId[e.target] !== cid) {
          continue;
        }
        const lv = localIdx[e.target];
        if (lv !== undefined && lv >= 0) {
          const dv = dist[lv] ?? -1;
          if (dv >= 0 && dv < du) {
            acc = satAdd(acc, revDp[lv] ?? 0, cap);
          }
        }
      }
    }
    revDp[li] = acc;
    if (acc > best) {
      best = acc;
      if (best >= cap) {
        return cap;
      }
    }
  }

  // 3. Iterative forward-DAG DFS DP seeded from external entries first, then
  //    nodes furthest from `S` (reverse `bfsOrder`). Every member reaches `S` (the component is
  //    strongly connected and `S` is non-empty), so the reverse BFS has queued all of them.
  const startOrder: number[] = [];
  const queued = new Uint8Array(k);
  for (let i = 0; i < k; i += 1) {
    const w = component[i];
    if (w !== undefined && isEntry[w] === 1 && queued[i] === 0) {
      queued[i] = 1;
      startOrder.push(i);
    }
  }
  for (let idx = bfsOrder.length - 1; idx >= 0; idx -= 1) {
    const li = bfsOrder[idx];
    if (li !== undefined && queued[li] === 0) {
      queued[li] = 1;
      startOrder.push(li);
    }
  }

  const state = new Uint8Array(k); // 0 = unvisited, 1 = on stack, 2 = finished
  const fwdDp = new Float64Array(k);
  const dfsNode: number[] = [];
  const dfsEdgeIdx: number[] = [];

  for (let s = 0; s < startOrder.length; s += 1) {
    const root = startOrder[s];
    if (root === undefined || state[root] !== 0) {
      continue;
    }
    state[root] = 1;
    dfsNode.push(root);
    dfsEdgeIdx.push(0);

    while (dfsNode.length > 0) {
      const top = dfsNode.length - 1;
      const li = dfsNode[top];
      const ei = dfsEdgeIdx[top];
      if (li === undefined || ei === undefined) {
        dfsNode.pop();
        dfsEdgeIdx.pop();
        continue;
      }
      const u = component[li];
      const uEdges = u !== undefined ? edges[u] : undefined;
      if (uEdges && ei < uEdges.length) {
        dfsEdgeIdx[top] = ei + 1;
        const e = uEdges[ei];
        if (e && sccId[e.target] === cid) {
          const lv = localIdx[e.target];
          if (lv !== undefined && lv >= 0 && state[lv] === 0) {
            state[lv] = 1;
            dfsNode.push(lv);
            dfsEdgeIdx.push(0);
          }
        }
      } else {
        dfsNode.pop();
        dfsEdgeIdx.pop();
        let acc = u !== undefined ? (baseVals[u] ?? 0) : 0;
        if (uEdges) {
          for (let j = 0; j < uEdges.length; j += 1) {
            const e = uEdges[j];
            if (!e || sccId[e.target] !== cid) {
              continue;
            }
            const lv = localIdx[e.target];
            if (lv === undefined || lv < 0) {
              continue;
            }
            if (state[lv] === 2) {
              acc = satAdd(acc, fwdDp[lv] ?? 0, cap);
            } else {
              // Back-edge into active ancestor: seed with direct/external base only.
              acc = satAdd(acc, baseVals[e.target] ?? 0, cap);
            }
          }
        }
        fwdDp[li] = acc;
        state[li] = 2;
        if (acc > best) {
          best = acc;
          if (best >= cap) {
            return cap;
          }
        }
      }
    }
  }

  return best;
}

/**
 * Runs an iterative, strict `O(V + E)` saturating Tarjan SCC condensation
 * analysis over `document` to enforce depth, alias, per-field directive, and
 * selection limits synchronously BEFORE `graphql.validate()` executes.
 *
 * Guarantees:
 * - Zero-allocation fast path when no fragments are present.
 * - Strictly `O(V + E)` iterative Tarjan SCC condensation (zero JS call-stack
 *   recursion, zero exponential blowup on cyclic diamonds, zero cache poisoning).
 * - Inline fragments and named fragment spreads add 0 depth.
 * - Saturating arithmetic clamps metrics at `limit + 1` so exponential
 *   fragment bombs (`F30 -> ...F29 ...F29`) never overflow or stall.
 * - Introspection subtrees rooted at `__schema` or `__type` are exempt from
 *   depth counting (including nested inline/named fragments) while still
 *   counting aliases, directives, and selections; reusing the same fragment
 *   under a non-introspection field still counts its depth there.
 */
export function analyzeDocumentLimits(
  document: DocumentNode,
  limits: ResolvedValidationLimits,
  graphql?: GraphQLPeerModule
): GraphQLError[] {
  const depthLimit = resolveStrictLimit('depth', limits.depth);
  const aliasLimit = resolveStrictLimit('aliases', limits.aliases);
  const directiveLimit = resolveStrictLimit('directives', limits.directives);
  const selectionLimit = resolveStrictLimit('selections', limits.selections);

  if (depthLimit === 0 && aliasLimit === 0 && directiveLimit === 0 && selectionLimit === 0) {
    return [];
  }

  const depthCap = capFor(depthLimit);
  const introCycleLimit = Math.min(depthLimit, MAX_INTROSPECTION_CYCLE_DEPTH);
  const introCycleCap = capFor(introCycleLimit);
  const aliasCap = capFor(aliasLimit);
  const selectionCap = capFor(selectionLimit);

  const definitions = document.definitions;
  let operations: OperationDefinitionNode[] | null = null;
  let fragmentIndexByName: Map<string, number> | null = null;
  let uniqueFragments: FragmentDefinitionNode[] | null = null;
  let duplicateFragments: FragmentDefinitionNode[] | null = null;

  for (let i = 0; i < definitions.length; i += 1) {
    const def = definitions[i];
    if (!def) {
      continue;
    }
    if (def.kind === 'OperationDefinition') {
      if (operations === null) {
        operations = [def];
      } else {
        operations.push(def);
      }
    } else if (def.kind === 'FragmentDefinition') {
      if (fragmentIndexByName === null || uniqueFragments === null) {
        fragmentIndexByName = new Map<string, number>();
        uniqueFragments = [];
      }
      const name = def.name.value;
      if (!fragmentIndexByName.has(name)) {
        fragmentIndexByName.set(name, uniqueFragments.length);
        uniqueFragments.push(def);
      } else if (duplicateFragments === null) {
        duplicateFragments = [def];
      } else {
        duplicateFragments.push(def);
      }
    }
  }

  if (operations === null && uniqueFragments === null) {
    return [];
  }

  const ssStack: SelectionSetNode[] = [];
  const depthStack: number[] = [];
  const introCycleStack: number[] = [];
  const skipStack: boolean[] = [];

  let docMaxDepth = 0;
  let docMaxIntroCycle = 0;
  let depthOffender: OperationDefinitionNode | FragmentDefinitionNode | null = null;
  let docAliases = 0;
  let aliasOffender: OperationDefinitionNode | FragmentDefinitionNode | null = null;
  let docSelections = 0;
  let selectionOffender: OperationDefinitionNode | FragmentDefinitionNode | null = null;
  let directiveOffender: DirectiveLimitNode | null = null;

  const mergeTopLevel = (
    sourceNode: OperationDefinitionNode | FragmentDefinitionNode,
    maxDepth: number,
    triggeredIntroCycle: number,
    aliases: number,
    selections: number,
    offendingDir: DirectiveLimitNode | null
  ): void => {
    docMaxDepth = Math.max(docMaxDepth, maxDepth);
    docMaxIntroCycle = Math.max(docMaxIntroCycle, triggeredIntroCycle);
    if (depthOffender === null && (docMaxDepth > depthLimit || docMaxIntroCycle > introCycleLimit)) {
      depthOffender = sourceNode;
    }
    if (aliasCap > 0 && aliases > 0) {
      docAliases = satAdd(docAliases, aliases, aliasCap);
      if (aliasOffender === null && docAliases > aliasLimit) {
        aliasOffender = sourceNode;
      }
    }
    if (directiveOffender === null && offendingDir !== null) {
      directiveOffender = offendingDir;
    }
    if (selectionCap > 0 && selections > 0) {
      docSelections = satAdd(docSelections, selections, selectionCap);
      if (selectionOffender === null && docSelections > selectionLimit) {
        selectionOffender = sourceNode;
      }
    }
  };

  // Fast path: no fragment definitions in the document (zero Map/Set/Tarjan overhead).
  if (uniqueFragments === null || fragmentIndexByName === null) {
    if (operations !== null) {
      for (let i = 0; i < operations.length; i += 1) {
        const op = operations[i];
        if (!op) {
          continue;
        }
        const opDir = findOperationDirectiveOffender(op, directiveLimit);
        const scan = scanSelectionSetIterative(
          op.selectionSet,
          depthCap,
          introCycleCap,
          aliasCap,
          directiveLimit,
          selectionCap,
          null,
          ssStack,
          depthStack,
          introCycleStack,
          skipStack
        );
        mergeTopLevel(
          op,
          scan.maxDepth,
          scan.maxTriggeredIntroCycle,
          scan.aliases,
          scan.selections,
          opDir ?? scan.offendingDirectiveNode
        );
      }
    }
  } else {
    const V = uniqueFragments.length;

    // Step 1: Linear iterative pass extracting direct summary + spread edges per fragment.
    const directMaxDepth = new Float64Array(V);
    const directIntroCycle = new Float64Array(V);
    const directTriggeredIntroCycle = new Float64Array(V);
    const directAliases = new Float64Array(V);
    const directSelections = new Float64Array(V);
    const directDirective: Array<DirectiveLimitNode | null> = [];
    directDirective.length = V;
    directDirective.fill(null);
    const fragEdges: SpreadEdge[][] = [];

    for (let u = 0; u < V; u += 1) {
      const fragDef = uniqueFragments[u];
      if (!fragDef) {
        fragEdges.push([]);
        continue;
      }
      const fragDir = hasTooManyDirectives(fragDef.directives, directiveLimit) ? fragDef : null;
      const scan = scanSelectionSetIterative(
        fragDef.selectionSet,
        depthCap,
        introCycleCap,
        aliasCap,
        directiveLimit,
        selectionCap,
        fragmentIndexByName,
        ssStack,
        depthStack,
        introCycleStack,
        skipStack
      );
      directMaxDepth[u] = scan.maxDepth;
      directIntroCycle[u] = scan.maxIntroCycle;
      directTriggeredIntroCycle[u] = scan.maxTriggeredIntroCycle;
      directAliases[u] = scan.aliases;
      directSelections[u] = scan.selections;
      directDirective[u] = fragDir ?? scan.offendingDirectiveNode;
      fragEdges.push(scan.edges);
    }

    // Scan operations to collect their direct summaries & spread edges, and mark
    // entry points + reachable fragments from operations.
    const opScans: DirectScanResult[] = [];
    const isEntry = new Uint8Array(V);
    const reachableFromOp = new Uint8Array(V);
    const reachQueue: number[] = [];

    if (operations !== null) {
      for (let i = 0; i < operations.length; i += 1) {
        const op = operations[i];
        if (!op) {
          continue;
        }
        const scan = scanSelectionSetIterative(
          op.selectionSet,
          depthCap,
          introCycleCap,
          aliasCap,
          directiveLimit,
          selectionCap,
          fragmentIndexByName,
          ssStack,
          depthStack,
          introCycleStack,
          skipStack
        );
        opScans.push(scan);
        for (let j = 0; j < scan.edges.length; j += 1) {
          const e = scan.edges[j];
          if (e) {
            isEntry[e.target] = 1;
            if (reachableFromOp[e.target] === 0) {
              reachableFromOp[e.target] = 1;
              reachQueue.push(e.target);
            }
          }
        }
      }
    }

    let rHead = 0;
    while (rHead < reachQueue.length) {
      const u = reachQueue[rHead];
      rHead += 1;
      if (u === undefined) {
        continue;
      }
      const uEdges = fragEdges[u];
      if (!uEdges) {
        continue;
      }
      for (let j = 0; j < uEdges.length; j += 1) {
        const e = uEdges[j];
        if (e && reachableFromOp[e.target] === 0) {
          reachableFromOp[e.target] = 1;
          reachQueue.push(e.target);
        }
      }
    }

    // Step 2: Iterative Tarjan's SCC algorithm (strict O(V + E), zero recursion).
    // Yields `sccs` in reverse topological order (sinks first).
    const disc = new Int32Array(V);
    disc.fill(-1);
    const low = new Int32Array(V);
    const onStack = new Uint8Array(V);
    const tarjanStack: number[] = [];
    const sccId = new Int32Array(V);
    sccId.fill(-1);
    const sccs: number[][] = [];
    const callNode: number[] = [];
    const callEdgeIdx: number[] = [];
    let nextDisc = 0;

    for (let start = 0; start < V; start += 1) {
      if (disc[start] !== -1) {
        continue;
      }
      disc[start] = nextDisc;
      low[start] = nextDisc;
      nextDisc += 1;
      tarjanStack.push(start);
      onStack[start] = 1;
      callNode.push(start);
      callEdgeIdx.push(0);

      while (callNode.length > 0) {
        const top = callNode.length - 1;
        const u = callNode[top];
        const ei = callEdgeIdx[top];
        if (u === undefined || ei === undefined) {
          callNode.pop();
          callEdgeIdx.pop();
          continue;
        }
        const uEdges = fragEdges[u];
        if (uEdges && ei < uEdges.length) {
          callEdgeIdx[top] = ei + 1;
          const e = uEdges[ei];
          if (!e) {
            continue;
          }
          const v = e.target;
          if (disc[v] === -1) {
            disc[v] = nextDisc;
            low[v] = nextDisc;
            nextDisc += 1;
            tarjanStack.push(v);
            onStack[v] = 1;
            callNode.push(v);
            callEdgeIdx.push(0);
          } else if (onStack[v] === 1) {
            const dv = disc[v] ?? 0;
            const lu = low[u] ?? 0;
            if (dv < lu) {
              low[u] = dv;
            }
          }
        } else {
          callNode.pop();
          callEdgeIdx.pop();
          if (callNode.length > 0) {
            const parent = callNode[callNode.length - 1];
            if (parent !== undefined) {
              const lu = low[u] ?? 0;
              const lp = low[parent] ?? 0;
              if (lu < lp) {
                low[parent] = lu;
              }
            }
          }
          if (low[u] === disc[u]) {
            const cid = sccs.length;
            const component: number[] = [];
            while (tarjanStack.length > 0) {
              const w = tarjanStack.pop();
              if (w === undefined) {
                break;
              }
              onStack[w] = 0;
              sccId[w] = cid;
              component.push(w);
              if (w === u) {
                break;
              }
            }
            sccs.push(component);
          }
        }
      }
    }

    // Mark cross-SCC target nodes as external entries into their SCC.
    for (let u = 0; u < V; u += 1) {
      const uEdges = fragEdges[u];
      if (!uEdges) {
        continue;
      }
      const cu = sccId[u];
      for (let j = 0; j < uEdges.length; j += 1) {
        const e = uEdges[j];
        if (e && sccId[e.target] !== cu) {
          isEntry[e.target] = 1;
        }
      }
    }

    // Step 3: Process each SCC in reverse topological order.
    const finalMaxDepth = new Float64Array(V);
    const finalIntroCycle = new Float64Array(V);
    const finalTriggeredIntroCycle = new Float64Array(V);
    const finalAliases = new Float64Array(V);
    const finalSelections = new Float64Array(V);
    const finalDirective: Array<DirectiveLimitNode | null> = [];
    finalDirective.length = V;
    finalDirective.fill(null);
    const baseAliases = new Float64Array(V);
    const baseSelections = new Float64Array(V);
    const localIdx = new Int32Array(V);
    localIdx.fill(-1);

    for (let cid = 0; cid < sccs.length; cid += 1) {
      const component = sccs[cid];
      if (!component || component.length === 0) {
        continue;
      }

      let isCyclic = component.length > 1;
      if (!isCyclic) {
        const sole = component[0];
        const soleEdges = sole !== undefined ? fragEdges[sole] : undefined;
        if (sole !== undefined && soleEdges) {
          for (let j = 0; j < soleEdges.length; j += 1) {
            if (soleEdges[j]?.target === sole) {
              isCyclic = true;
              break;
            }
          }
        }
      }

      if (!isCyclic) {
        // Acyclic 1-node SCC: exact saturating DAG DP from already-finalized targets.
        const u = component[0];
        if (u === undefined) {
          continue;
        }
        let d = directMaxDepth[u] ?? 0;
        let ic = directIntroCycle[u] ?? 0;
        let tic = directTriggeredIntroCycle[u] ?? 0;
        let a = directAliases[u] ?? 0;
        let s = directSelections[u] ?? 0;
        let dir = directDirective[u] ?? null;
        const uEdges = fragEdges[u];
        if (uEdges) {
          for (let j = 0; j < uEdges.length; j += 1) {
            const e = uEdges[j];
            if (!e) {
              continue;
            }
            const v = e.target;
            const vs = finalSelections[v] ?? 0;
            const va = finalAliases[v] ?? 0;
            const vd = finalMaxDepth[v] ?? 0;
            const vic = finalIntroCycle[v] ?? 0;
            const vtic = finalTriggeredIntroCycle[v] ?? 0;
            const vDir = finalDirective[v] ?? null;
            if (selectionCap > 0 && vs > 0) {
              s = satAdd(s, vs, selectionCap);
            }
            if (aliasCap > 0 && va > 0) {
              a = satAdd(a, va, aliasCap);
            }
            if (dir === null && vDir !== null) {
              dir = vDir;
            }
            if (depthCap > 0 && !e.skipDepth && vd > 0) {
              const combined = satAdd(e.edgeDepth, vd, depthCap);
              if (combined > d) {
                d = combined;
              }
            }
            ic = Math.max(ic, satAdd(e.edgeIntroCycle, vic, introCycleCap));
            tic = mergeIntroCycleFromEdge(e, vic, vtic, introCycleCap, tic);
          }
        }
        finalMaxDepth[u] = d;
        finalIntroCycle[u] = ic;
        finalTriggeredIntroCycle[u] = tic;
        finalAliases[u] = a;
        finalSelections[u] = s;
        finalDirective[u] = dir;
      } else {
        // Cyclic SCC: aggregate base metrics from direct fields + cross-SCC outgoing edges.
        let sccMaxDepth = 0;
        let sccIntroCycle = 0;
        let sccTriggeredIntroCycle = 0;
        let hasPositiveDepthInternalEdge = false;
        let hasPositiveIntroCycleInternalEdge = false;
        let hasIntroInternalEdge = false;
        let sccDir: DirectiveLimitNode | null = null;

        for (let i = 0; i < component.length; i += 1) {
          const w = component[i];
          if (w === undefined) {
            continue;
          }
          let wd = directMaxDepth[w] ?? 0;
          let wic = directIntroCycle[w] ?? 0;
          let wtic = directTriggeredIntroCycle[w] ?? 0;
          let wa = directAliases[w] ?? 0;
          let ws = directSelections[w] ?? 0;
          const wDirectDir = directDirective[w] ?? null;
          if (sccDir === null && wDirectDir !== null) {
            sccDir = wDirectDir;
          }
          const wEdges = fragEdges[w];
          if (wEdges) {
            for (let j = 0; j < wEdges.length; j += 1) {
              const e = wEdges[j];
              if (!e) {
                continue;
              }
              const v = e.target;
              if (sccId[v] === cid) {
                if (depthCap > 0 && !e.skipDepth && e.edgeDepth > 0) {
                  hasPositiveDepthInternalEdge = true;
                }
                if (e.edgeIntroCycle > 0) {
                  hasPositiveIntroCycleInternalEdge = true;
                }
                if (e.skipDepth) {
                  hasIntroInternalEdge = true;
                }
              } else {
                const vs = finalSelections[v] ?? 0;
                const va = finalAliases[v] ?? 0;
                const vd = finalMaxDepth[v] ?? 0;
                const vic = finalIntroCycle[v] ?? 0;
                const vtic = finalTriggeredIntroCycle[v] ?? 0;
                const vDir = finalDirective[v] ?? null;
                if (selectionCap > 0 && vs > 0) {
                  ws = satAdd(ws, vs, selectionCap);
                }
                if (aliasCap > 0 && va > 0) {
                  wa = satAdd(wa, va, aliasCap);
                }
                if (sccDir === null && vDir !== null) {
                  sccDir = vDir;
                }
                if (depthCap > 0 && !e.skipDepth && vd > 0) {
                  const combined = satAdd(e.edgeDepth, vd, depthCap);
                  if (combined > wd) {
                    wd = combined;
                  }
                }
                wic = Math.max(wic, satAdd(e.edgeIntroCycle, vic, introCycleCap));
                wtic = mergeIntroCycleFromEdge(e, vic, vtic, introCycleCap, wtic);
              }
            }
          }
          if (wd > sccMaxDepth) {
            sccMaxDepth = wd;
          }
          sccIntroCycle = Math.max(sccIntroCycle, wic);
          sccTriggeredIntroCycle = Math.max(sccTriggeredIntroCycle, wtic);
          baseAliases[w] = wa;
          baseSelections[w] = ws;
        }

        if (depthCap > 0 && hasPositiveDepthInternalEdge) {
          sccMaxDepth = depthCap;
        }
        if (hasPositiveIntroCycleInternalEdge) {
          sccIntroCycle = introCycleCap;
        }
        if (hasIntroInternalEdge) {
          sccTriggeredIntroCycle = Math.max(sccTriggeredIntroCycle, sccIntroCycle);
        }

        const sccAliases = computeCyclicSccAdditiveMetric(
          component,
          fragEdges,
          sccId,
          cid,
          baseAliases,
          isEntry,
          localIdx,
          aliasCap
        );
        const sccSelections = computeCyclicSccAdditiveMetric(
          component,
          fragEdges,
          sccId,
          cid,
          baseSelections,
          isEntry,
          localIdx,
          selectionCap
        );

        for (let i = 0; i < component.length; i += 1) {
          const w = component[i];
          if (w === undefined) {
            continue;
          }
          finalMaxDepth[w] = sccMaxDepth;
          finalIntroCycle[w] = sccIntroCycle;
          finalTriggeredIntroCycle[w] = sccTriggeredIntroCycle;
          finalAliases[w] = sccAliases;
          finalSelections[w] = sccSelections;
          finalDirective[w] = sccDir;
          localIdx[w] = -1;
        }
      }
    }

    // Step 4: Finalize each operation using O(1) lookup of SCC metrics per spread.
    if (operations !== null) {
      for (let i = 0; i < operations.length; i += 1) {
        const op = operations[i];
        const scan = opScans[i];
        if (!op || !scan) {
          continue;
        }
        let d = scan.maxDepth;
        let tic = scan.maxTriggeredIntroCycle;
        let a = scan.aliases;
        let s = scan.selections;
        let dir = findOperationDirectiveOffender(op, directiveLimit) ?? scan.offendingDirectiveNode;

        for (let j = 0; j < scan.edges.length; j += 1) {
          const e = scan.edges[j];
          if (!e) {
            continue;
          }
          const v = e.target;
          const vs = finalSelections[v] ?? 0;
          const va = finalAliases[v] ?? 0;
          const vd = finalMaxDepth[v] ?? 0;
          const vic = finalIntroCycle[v] ?? 0;
          const vtic = finalTriggeredIntroCycle[v] ?? 0;
          const vDir = finalDirective[v] ?? null;
          if (selectionCap > 0 && vs > 0) {
            s = satAdd(s, vs, selectionCap);
          }
          if (aliasCap > 0 && va > 0) {
            a = satAdd(a, va, aliasCap);
          }
          if (dir === null && vDir !== null) {
            dir = vDir;
          }
          if (depthCap > 0 && !e.skipDepth && vd > 0) {
            const combined = satAdd(e.edgeDepth, vd, depthCap);
            if (combined > d) {
              d = combined;
            }
          }
          tic = mergeIntroCycleFromEdge(e, vic, vtic, introCycleCap, tic);
        }

        mergeTopLevel(op, d, tic, a, s, dir);
      }
    }

    // Step 5: Also check unreferenced/orphan fragments and duplicate-named
    // fragment definitions so unreferenced fragment bombs cannot bypass limits.
    for (let u = 0; u < V; u += 1) {
      if (reachableFromOp[u] === 1) {
        continue;
      }
      const fragDef = uniqueFragments[u];
      if (!fragDef) {
        continue;
      }
      mergeTopLevel(
        fragDef,
        finalMaxDepth[u] ?? 0,
        finalTriggeredIntroCycle[u] ?? 0,
        finalAliases[u] ?? 0,
        finalSelections[u] ?? 0,
        finalDirective[u] ?? null
      );
    }

    if (duplicateFragments !== null) {
      for (let i = 0; i < duplicateFragments.length; i += 1) {
        const fragDef = duplicateFragments[i];
        if (!fragDef) {
          continue;
        }
        const fragDir = hasTooManyDirectives(fragDef.directives, directiveLimit) ? fragDef : null;
        const scan = scanSelectionSetIterative(
          fragDef.selectionSet,
          depthCap,
          introCycleCap,
          aliasCap,
          directiveLimit,
          selectionCap,
          fragmentIndexByName,
          ssStack,
          depthStack,
          introCycleStack,
          skipStack
        );
        let d = scan.maxDepth;
        let tic = scan.maxTriggeredIntroCycle;
        let a = scan.aliases;
        let s = scan.selections;
        let dir = fragDir ?? scan.offendingDirectiveNode;
        for (let j = 0; j < scan.edges.length; j += 1) {
          const e = scan.edges[j];
          if (!e) {
            continue;
          }
          const v = e.target;
          const vs = finalSelections[v] ?? 0;
          const va = finalAliases[v] ?? 0;
          const vd = finalMaxDepth[v] ?? 0;
          const vic = finalIntroCycle[v] ?? 0;
          const vtic = finalTriggeredIntroCycle[v] ?? 0;
          const vDir = finalDirective[v] ?? null;
          if (selectionCap > 0 && vs > 0) {
            s = satAdd(s, vs, selectionCap);
          }
          if (aliasCap > 0 && va > 0) {
            a = satAdd(a, va, aliasCap);
          }
          if (dir === null && vDir !== null) {
            dir = vDir;
          }
          if (depthCap > 0 && !e.skipDepth && vd > 0) {
            const combined = satAdd(e.edgeDepth, vd, depthCap);
            if (combined > d) {
              d = combined;
            }
          }
          tic = mergeIntroCycleFromEdge(e, vic, vtic, introCycleCap, tic);
        }
        mergeTopLevel(fragDef, d, tic, a, s, dir);
      }
    }
  }

  const depthExceeded = docMaxDepth > depthLimit || docMaxIntroCycle > introCycleLimit;
  const aliasExceeded = aliasLimit > 0 && docAliases > aliasLimit;
  // Stryker disable next-line ConditionalExpression: fast-path guard; the error push below re-checks directiveOffender !== null so falling through still returns []
  const directiveExceeded = directiveOffender !== null;
  const selectionExceeded = selectionLimit > 0 && docSelections > selectionLimit;

  if (!depthExceeded && !aliasExceeded && !directiveExceeded && !selectionExceeded) {
    return [];
  }

  const GraphQLErrorCtor = (graphql ?? requireGraphqlPeer()).GraphQLError;
  const errors: GraphQLError[] = [];

  if (depthExceeded) {
    const depthMessage =
      docMaxDepth > depthLimit
        ? `Query depth exceeds maximum allowed depth of ${depthLimit}.`
        : `Introspection query exceeds maximum allowed cyclic depth of ${introCycleLimit}.`;
    errors.push(
      new GraphQLErrorCtor(depthMessage, {
        nodes: depthOffender ?? undefined,
        extensions: { code: 'DEPTH_LIMIT_EXCEEDED' },
      })
    );
  }
  if (aliasExceeded) {
    errors.push(
      new GraphQLErrorCtor(`Query exceeds maximum allowed aliases of ${aliasLimit}.`, {
        nodes: aliasOffender ?? undefined,
        extensions: { code: 'ALIAS_LIMIT_EXCEEDED' },
      })
    );
  }
  if (directiveExceeded && directiveOffender !== null) {
    const offendingNode: DirectiveLimitNode = directiveOffender;
    errors.push(
      new GraphQLErrorCtor(formatDirectiveLimitMessage(offendingNode, directiveLimit), {
        nodes: offendingNode,
        extensions: { code: 'DIRECTIVE_LIMIT_EXCEEDED' },
      })
    );
  }
  if (selectionExceeded) {
    errors.push(
      new GraphQLErrorCtor(`Query exceeds maximum allowed selections of ${selectionLimit}.`, {
        nodes: selectionOffender ?? undefined,
        extensions: { code: 'SELECTION_LIMIT_EXCEEDED' },
      })
    );
  }

  return errors;
}

const LIST_SIZE_ARGUMENTS: ReadonlySet<string> = new Set(['first', 'last', 'limit']);
const COST_OVERRIDES = ['cost', 'listSize'] as const;
const INVALID_VARIABLES = Symbol('invalid variables');

/**
 * A field's `extensions.cost` or `extensions.listSize` override, set directly on a `graphql-js`
 * field config or by `createSchema()` from `cost` / `listSize`. Invalid values are rejected when
 * the endpoint is created (`assertValidCostOverrides`) and ignored here.
 */
function costOverride(
  field: GraphQLField<unknown, unknown> | undefined,
  key: (typeof COST_OVERRIDES)[number]
): number | undefined {
  const value = field?.extensions?.[key];
  return isNonNegativeFinite(value) ? value : undefined;
}

/** Throws a `ConfigurationError` for a field whose `cost` or `listSize` override is not a non-negative finite number. */
export function assertValidCostOverrides(schema: GraphQLSchema, graphql?: GraphQLPeerModule): void {
  const gql = graphql ?? requireGraphqlPeer();
  for (const type of Object.values(schema.getTypeMap()) as GraphQLNamedType[]) {
    if (!gql.isObjectType(type) && !gql.isInterfaceType(type)) {
      continue;
    }
    for (const field of Object.values(type.getFields()) as GraphQLField<unknown, unknown>[]) {
      for (const key of COST_OVERRIDES) {
        const value = field.extensions?.[key];
        if (value !== undefined && !isNonNegativeFinite(value)) {
          throw new ConfigurationError(
            `GraphQL field "${type.name}.${field.name}": ${key} must be a non-negative finite number`
          );
        }
      }
    }
  }
}

export interface QueryCostOptions {
  /** Costs are counted up to `maxCost + 1`, so a larger cost is reported as `maxCost + 1`. */
  readonly maxCost: number;
  /** List size for a list field without a usable `first`, `last` or `limit` argument (default `10`). */
  readonly defaultListSize?: number;
  /** The request's raw variables, coerced with the operation's variable definitions. */
  readonly variables?: Readonly<Record<string, unknown>> | null;
  readonly graphql?: GraphQLPeerModule;
}

export interface QueryCostResult {
  /** The operation's cost, saturated at `maxCost + 1`. */
  readonly cost: number;
  /** `false` when the cost depends on the request's variables, so it must not be reused for another request. */
  readonly cacheable: boolean;
}

interface CostWalk {
  readonly gql: GraphQLPeerWithCompat;
  readonly schema: GraphQLSchema;
  readonly fragments: ReadonlyMap<string, FragmentDefinitionNode>;
  readonly fragmentCosts: Map<string, number>;
  readonly cap: number;
  readonly defaultListSize: number;
  readonly operation: OperationDefinitionNode;
  readonly rawVariables: Readonly<Record<string, unknown>>;
  /** Coerced variables, computed on first use. */
  variables: unknown;
  cacheable: boolean;
}

/** The operation's coerced variables (`undefined` without variable definitions), coerced once per walk. */
function coercedVariables(walk: CostWalk): unknown {
  const definitions = walk.operation.variableDefinitions ?? [];
  if (walk.variables === undefined && definitions.length > 0) {
    const coerced = coerceVariablesCompat(walk.gql, walk.schema, definitions, walk.rawVariables);
    if ('errors' in coerced) {
      // Execution rejects these variables before any resolver runs. Until then, arguments that
      // use them count as missing, and the result is not reused.
      walk.variables = INVALID_VARIABLES;
      walk.cacheable = false;
    } else {
      walk.variables = coerced.argVarInput;
    }
  }
  return walk.variables === INVALID_VARIABLES ? undefined : walk.variables;
}

type CostOverrides = Partial<Record<(typeof COST_OVERRIDES)[number], number>>;

/** Per schema, each interface field's largest overrides among itself and its implementations. */
const interfaceOverrides = new WeakMap<GraphQLSchema, Map<GraphQLField<unknown, unknown>, CostOverrides>>();

/**
 * A field's `cost` or `listSize` override. A field selected on an interface takes the largest of
 * the interface field's and its implementations' overrides, as any of them may run; that scan
 * runs once per schema and field, not on every request.
 */
function fieldOverride(
  walk: CostWalk,
  parentType: GraphQLObjectType | GraphQLInterfaceType,
  field: GraphQLField<unknown, unknown>,
  key: (typeof COST_OVERRIDES)[number]
): number | undefined {
  if (!walk.gql.isInterfaceType(parentType)) {
    return costOverride(field, key);
  }
  let fields = interfaceOverrides.get(walk.schema);
  if (fields === undefined) {
    fields = new Map();
    interfaceOverrides.set(walk.schema, fields);
  }
  let overrides = fields.get(field);
  if (overrides === undefined) {
    overrides = {};
    const candidates = [field, ...walk.schema.getPossibleTypes(parentType).map((type) => type.getFields()[field.name])];
    for (const name of COST_OVERRIDES) {
      for (const candidate of candidates) {
        const value = costOverride(candidate, name);
        if (value !== undefined && value > (overrides[name] ?? -1)) {
          overrides[name] = value;
        }
      }
    }
    fields.set(field, overrides);
  }
  return overrides[key];
}

/**
 * A list field's largest `first`, `last` or `limit` argument that is a number of at least 0,
 * rounded up — or, for Apollo Federation's `_entities(representations:)`, the length of the
 * supplied representations list (clamped to `fieldListSizeOverride` when configured).
 */
function argumentListSize(
  walk: CostWalk,
  field: GraphQLField<unknown, unknown>,
  node: FieldNode,
  fieldListSizeOverride: number | undefined
): number | undefined {
  if (field.name === '_entities') {
    const repArg = node.arguments?.find((arg) => arg.name.value === 'representations');
    if (repArg !== undefined) {
      let count: number | undefined;
      if (repArg.value.kind === 'ListValue') {
        count = repArg.value.values.length;
      } else {
        if (repArg.value.kind === 'Variable') {
          walk.cacheable = false;
        }
        try {
          const values = walk.gql.getArgumentValues(field, node, coercedVariables(walk));
          if (Array.isArray(values.representations)) {
            count = values.representations.length;
          }
        } catch {
          // An argument that cannot be coerced fails at execution, before this field's resolver runs.
        }
      }
      if (count !== undefined) {
        return fieldListSizeOverride !== undefined ? Math.min(count, fieldListSizeOverride) : count;
      }
    }
  }
  let size = -1;
  if (field.args.some((arg) => LIST_SIZE_ARGUMENTS.has(arg.name))) {
    for (const argument of node.arguments ?? []) {
      if (argument.value.kind === 'Variable' && LIST_SIZE_ARGUMENTS.has(argument.name.value)) {
        walk.cacheable = false;
      }
    }
    let values: Record<string, unknown> = {};
    try {
      values = walk.gql.getArgumentValues(field, node, coercedVariables(walk));
    } catch {
      // An argument that cannot be coerced fails at execution, before this field's resolver runs.
    }
    for (const name of LIST_SIZE_ARGUMENTS) {
      const value = values[name];
      if (typeof value === 'number' && value >= 0 && Math.ceil(value) > size) {
        size = Math.ceil(value);
      }
    }
  }
  return size >= 0 ? size : undefined;
}

function fieldCost(
  walk: CostWalk,
  node: FieldNode,
  parentType: GraphQLNamedType | undefined,
  introCycleDepth: number
): number {
  const fieldName = node.name.value;
  if (fieldName === '__schema' || fieldName === '__type') {
    const introType = walk.schema.getType(fieldName === '__schema' ? '__Schema' : '__Type') ?? undefined;
    return node.selectionSet === undefined ? 0 : selectionSetCost(walk, node.selectionSet, introType, 0);
  }
  const { gql } = walk;
  if (parentType === undefined || !(gql.isObjectType(parentType) || gql.isInterfaceType(parentType))) {
    return 0; // Fields on a type without fields fail validation before the cost is computed.
  }
  const field = parentType.getFields()[fieldName];
  if (field === undefined) {
    return 0; // Unknown fields fail validation before the cost is computed.
  }
  if (introCycleDepth >= 0) {
    const nextCycleDepth = INTROSPECTION_CYCLE_FIELDS.has(fieldName)
      ? Math.min(introCycleDepth + 1, MAX_INTROSPECTION_CYCLE_DEPTH)
      : introCycleDepth;
    const children =
      node.selectionSet === undefined
        ? 0
        : selectionSetCost(walk, node.selectionSet, gql.getNamedType(field.type), nextCycleDepth);
    if (fieldName === 'ofType') {
      return children;
    }
    const type = gql.getNullableType(field.type);
    if (nextCycleDepth < MAX_INTROSPECTION_CYCLE_DEPTH) {
      return gql.isListType(type) ? satMul(walk.defaultListSize, children, walk.cap) : children;
    }
    if (!gql.isListType(type)) {
      return satAdd(1, children, walk.cap);
    }
    return satAdd(1, satMul(walk.defaultListSize, Math.max(children, 1), walk.cap), walk.cap);
  }
  const own = fieldOverride(walk, parentType, field, 'cost') ?? 1;
  const children =
    node.selectionSet === undefined ? 0 : selectionSetCost(walk, node.selectionSet, gql.getNamedType(field.type), -1);
  const type = gql.getNullableType(field.type);
  if (!gql.isListType(type)) {
    return satAdd(own, children, walk.cap);
  }
  // The list's items: its sizing argument, else `listSize`, times `listSize` again for each inner list.
  const fieldListSizeOverride = fieldOverride(walk, parentType, field, 'listSize');
  const fallback = fieldListSizeOverride ?? walk.defaultListSize;
  let items = argumentListSize(walk, field, node, fieldListSizeOverride) ?? fallback;
  for (let inner = gql.getNullableType(type.ofType); gql.isListType(inner); inner = gql.getNullableType(inner.ofType)) {
    items = satMul(items, fallback, walk.cap);
  }
  // Each item counts at least 1, also when it selects only `__typename` or is a scalar.
  return satAdd(own, satMul(items, Math.max(children, 1), walk.cap), walk.cap);
}

function fragmentCost(walk: CostWalk, name: string, introCycleDepth: number): number {
  const memoKey = `${introCycleDepth}:${name}`;
  const known = walk.fragmentCosts.get(memoKey);
  if (known !== undefined) {
    return known;
  }
  const fragment = walk.fragments.get(name);
  if (fragment === undefined) {
    return 0;
  }
  // A fragment that spreads itself fails validation; meanwhile the cycle adds nothing.
  walk.fragmentCosts.set(memoKey, 0);
  const type = walk.schema.getType(fragment.typeCondition.name.value) ?? undefined;
  const cost = selectionSetCost(walk, fragment.selectionSet, type, introCycleDepth);
  walk.fragmentCosts.set(memoKey, cost);
  return cost;
}

function selectionSetCost(
  walk: CostWalk,
  selectionSet: SelectionSetNode,
  parentType: GraphQLNamedType | undefined,
  introCycleDepth: number
): number {
  let total = 0;
  for (const selection of selectionSet.selections) {
    let cost: number;
    if (selection.kind === 'Field') {
      cost = fieldCost(walk, selection, parentType, introCycleDepth);
    } else if (selection.kind === 'InlineFragment') {
      const type = selection.typeCondition ? walk.schema.getType(selection.typeCondition.name.value) : parentType;
      cost = selectionSetCost(walk, selection.selectionSet, type ?? undefined, introCycleDepth);
    } else {
      cost = fragmentCost(walk, selection.name.value, introCycleDepth);
    }
    total = satAdd(total, cost, walk.cap);
  }
  return total;
}

/**
 * Estimates the cost of `operation` in a validated `document`: each field costs 1 (or its
 * `cost` override), multiplied by the list sizes of the list fields it is nested in (see
 * `fieldCost`), and each list item counts at least 1. Fragments count where they are spread,
 * each named fragment is costed once (so diamonds stay linear), `__typename` and non-cyclic
 * introspection are free, and cyclic introspection (`fields`/`inputFields`/`interfaces`/
 * `possibleTypes` nested at depth 2+) is costed like regular list traversals.
 * Saturates at `maxCost + 1`.
 */
export function analyzeOperationCost(
  schema: GraphQLSchema,
  document: DocumentNode,
  operation: OperationDefinitionNode,
  options: QueryCostOptions
): QueryCostResult {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === 'FragmentDefinition' && !fragments.has(definition.name.value)) {
      fragments.set(definition.name.value, definition);
    }
  }
  const walk: CostWalk = {
    gql: (options.graphql ?? requireGraphqlPeer()) as GraphQLPeerWithCompat,
    schema,
    fragments,
    fragmentCosts: new Map(),
    cap: capFor(options.maxCost),
    defaultListSize: options.defaultListSize ?? DEFAULT_LIST_SIZE,
    operation,
    rawVariables: options.variables ?? {},
    variables: undefined,
    cacheable: true,
  };
  const rootType = schema.getRootType(operation.operation) ?? undefined;
  const cost = selectionSetCost(walk, operation.selectionSet, rootType, -1);
  return { cost, cacheable: walk.cacheable };
}

/**
 * Composable GraphQL validation rule enforcing maximum query nesting depth
 * with O(V + E) iterative Tarjan SCC condensation and `__schema`/`__type`
 * subtree exemption.
 */
export function depthLimitRule(maxDepth: number): ValidationRule {
  const resolved = resolveOptionalLimit('depth', maxDepth, false);
  const resolvedDepth = resolved === false ? 0 : resolved;
  return (context: ValidationContext): ASTVisitor => ({
    Document(document: DocumentNode) {
      if (resolvedDepth > 0) {
        const errors = analyzeDocumentLimits(document, { depth: resolvedDepth });
        for (let i = 0; i < errors.length; i += 1) {
          const err = errors[i];
          if (err) {
            context.reportError(err);
          }
        }
      }
      return false;
    },
  });
}

/**
 * Composable GraphQL validation rule enforcing maximum aliased fields and
 * maximum directives per field (defaults to 50 directives per field).
 */
export function aliasLimitRule(maxAliases: number, opts?: AliasLimitRuleOptions): ValidationRule {
  const resolvedAliasesVal = resolveOptionalLimit('aliases', maxAliases, false);
  const resolvedAliases = resolvedAliasesVal === false ? 0 : resolvedAliasesVal;
  const resolvedDirectivesVal = resolveOptionalLimit('directives', opts?.maxDirectivesPerField, DEFAULT_MAX_DIRECTIVES);
  const resolvedDirectives = resolvedDirectivesVal === false ? 0 : resolvedDirectivesVal;

  return (context: ValidationContext): ASTVisitor => ({
    Document(document: DocumentNode) {
      if (resolvedAliases > 0 || resolvedDirectives > 0) {
        const errors = analyzeDocumentLimits(document, {
          aliases: resolvedAliases > 0 ? resolvedAliases : false,
          directives: resolvedDirectives > 0 ? resolvedDirectives : false,
        });
        for (let i = 0; i < errors.length; i += 1) {
          const err = errors[i];
          if (err) {
            context.reportError(err);
          }
        }
      }
      return false;
    },
  });
}

/**
 * Composable GraphQL validation rule enforcing maximum expanded field
 * selections with O(V + E) saturating iterative Tarjan SCC condensation.
 */
export function selectionLimitRule(maxSelections: number): ValidationRule {
  const resolved = resolveOptionalLimit('selections', maxSelections, false);
  const resolvedSelections = resolved === false ? 0 : resolved;
  return (context: ValidationContext): ASTVisitor => ({
    Document(document: DocumentNode) {
      if (resolvedSelections > 0) {
        const errors = analyzeDocumentLimits(document, { selections: resolvedSelections });
        for (let i = 0; i < errors.length; i += 1) {
          const err = errors[i];
          if (err) {
            context.reportError(err);
          }
        }
      }
      return false;
    },
  });
}

/**
 * Creates a GraphQL validation rule that blocks `__schema` and `__type`
 * introspection fields (including aliases and fragment spreads) with
 * `extensions.code = 'INTROSPECTION_DISABLED'`, while allowing `__typename`.
 */
export function createNoIntrospectionRule(graphql?: GraphQLPeerModule): ValidationRule {
  return (context: ValidationContext): ASTVisitor => ({
    Field(node: FieldNode) {
      const fieldName = node.name.value;
      if (fieldName === '__schema' || fieldName === '__type') {
        const GraphQLErrorCtor = (graphql ?? requireGraphqlPeer()).GraphQLError;
        context.reportError(
          new GraphQLErrorCtor(
            `GraphQL introspection has been disabled, but the requested query contained the field "${fieldName}".`,
            {
              nodes: node,
              extensions: { code: 'INTROSPECTION_DISABLED' },
            }
          )
        );
      }
    },
  });
}

/**
 * GraphQL validation rule that rejects `__schema` and `__type` fields with
 * `extensions.code = 'INTROSPECTION_DISABLED'` while allowing `__typename`.
 */
export const noIntrospectionRule: ValidationRule = createNoIntrospectionRule();
