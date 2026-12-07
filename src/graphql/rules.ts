import type {
  ASTVisitor,
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  GraphQLError,
  OperationDefinitionNode,
  SelectionSetNode,
  ValidationContext,
  ValidationRule,
} from 'graphql';
import { ConfigurationError } from '../errors';
import { type GraphQLPeerModule, requireGraphqlPeer } from './require-peer';
import type { GraphQLLimits } from './types';

export type { GraphQLLimits };

export const DEFAULT_MAX_DEPTH = 12;
export const DEFAULT_MAX_TOKENS = 5000;
export const DEFAULT_MAX_ALIASES = 30;
export const DEFAULT_MAX_DIRECTIVES = 50;
export const DEFAULT_MAX_SELECTIONS = 1000;
export const DEFAULT_MAX_BODY_BYTES = 1_000_000;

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
}

export interface AliasLimitRuleOptions {
  readonly maxDirectivesPerField?: number;
}

interface SelectionMetrics {
  readonly maxDepth: number;
  readonly aliasCount: number;
  readonly selectionCount: number;
  readonly offendingDirectiveNode: FieldNode | null;
}

interface FragmentEvalResult {
  readonly metrics: SelectionMetrics;
  readonly maxBackEdge: number;
  readonly anyCycle: boolean;
}

interface EphemeralEntry {
  readonly metrics: SelectionMetrics;
  readonly maxBackEdge: number;
}

interface FrameState {
  maxDepth: number;
  aliasCount: number;
  selectionCount: number;
  offendingDirectiveNode: FieldNode | null;
  maxBackEdge: number;
  anyCycle: boolean;
}

const ZERO_METRICS: SelectionMetrics = Object.freeze({
  maxDepth: 0,
  aliasCount: 0,
  selectionCount: 0,
  offendingDirectiveNode: null,
});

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

/**
 * Resolves user-supplied `GraphQLLimits` against safe production defaults.
 *
 * `false` or `0` disables any optional limit (`depth`, `tokens`, `aliases`,
 * `directives`, `selections`, `executionMs`). `bodyBytes` must always be a
 * positive finite number.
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

  return {
    depth: resolveOptionalLimit('depth', limits?.depth, DEFAULT_MAX_DEPTH),
    tokens: resolveOptionalLimit('tokens', limits?.tokens, DEFAULT_MAX_TOKENS),
    aliases: resolveOptionalLimit('aliases', limits?.aliases, DEFAULT_MAX_ALIASES),
    directives: resolveOptionalLimit('directives', limits?.directives, DEFAULT_MAX_DIRECTIVES),
    selections: resolveOptionalLimit('selections', limits?.selections, DEFAULT_MAX_SELECTIONS),
    bodyBytes,
    executionMs: rawExecutionMs === false ? undefined : rawExecutionMs,
  };
}

function normalizeLimit(value: number | false | undefined): number {
  if (value === undefined || value === false || typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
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

/**
 * Runs a single-pass, O(V + E) saturating memoized fragment-DAG analysis over
 * `document` to enforce depth, alias, per-field directive, and selection limits
 * synchronously BEFORE `graphql.validate()` executes.
 *
 * Guarantees:
 * - Cycle-safe via per-path `visiting` tracking without poisoning memoized
 *   results for unrelated paths.
 * - Inline fragments and named fragment spreads add 0 depth.
 * - Saturating arithmetic clamps fragment metrics at `limit + 1` so exponential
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
  const depthLimit = normalizeLimit(limits.depth);
  const aliasLimit = normalizeLimit(limits.aliases);
  const directiveLimit = normalizeLimit(limits.directives);
  const selectionLimit = normalizeLimit(limits.selections);

  if (depthLimit === 0 && aliasLimit === 0 && directiveLimit === 0 && selectionLimit === 0) {
    return [];
  }

  const depthCap = capFor(depthLimit);
  const aliasCap = capFor(aliasLimit);
  const selectionCap = capFor(selectionLimit);

  const definitions = document.definitions;
  let operations: OperationDefinitionNode[] | null = null;
  let fragments: Map<string, FragmentDefinitionNode> | null = null;
  let fragmentDefs: FragmentDefinitionNode[] | null = null;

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
      if (fragments === null) {
        fragments = new Map<string, FragmentDefinitionNode>();
        fragmentDefs = [def];
      } else {
        fragmentDefs?.push(def);
      }
      if (!fragments.has(def.name.value)) {
        fragments.set(def.name.value, def);
      }
    }
  }

  if (operations === null && fragmentDefs === null) {
    return [];
  }

  // Lazy fragment memoization structures — zero allocation for fragment-free queries.
  let memo: Map<string, FragmentEvalResult> | null = null;
  let visiting: Map<string, number> | null = null;
  const visitedFragments: Set<FragmentDefinitionNode> | null =
    fragmentDefs !== null ? new Set<FragmentDefinitionNode>() : null;
  let rootMemo: Map<string, SelectionMetrics> | null = null;
  let ephemeralLookup: Map<string, EphemeralEntry> | null = null;
  let ephemeralBuckets: Array<string[] | undefined> | null = null;

  const storeEphemeral = (fragName: string, metrics: SelectionMetrics, bucketIndex: number): void => {
    if (ephemeralLookup === null) {
      ephemeralLookup = new Map<string, EphemeralEntry>();
      ephemeralBuckets = [];
    }
    ephemeralLookup.set(fragName, { metrics, maxBackEdge: bucketIndex });
    if (ephemeralBuckets !== null) {
      let bucket = ephemeralBuckets[bucketIndex];
      if (bucket === undefined) {
        bucket = [fragName];
        ephemeralBuckets[bucketIndex] = bucket;
      } else {
        bucket.push(fragName);
      }
    }
  };

  const evictEphemeralBucket = (bucketIndex: number): void => {
    if (ephemeralBuckets === null || ephemeralLookup === null) {
      return;
    }
    const bucket = ephemeralBuckets[bucketIndex];
    if (bucket === undefined || bucket.length === 0) {
      return;
    }
    for (let i = 0; i < bucket.length; i += 1) {
      const name = bucket[i];
      if (name !== undefined) {
        ephemeralLookup.delete(name);
      }
    }
    bucket.length = 0;
  };

  let walkSelectionSet: (
    selectionSet: SelectionSetNode,
    baseDepth: number,
    skipDepth: boolean,
    frame: FrameState,
    currentStackDepth: number
  ) => void;

  const evalFragment = (fragName: string): FragmentEvalResult | null => {
    if (fragments === null) {
      return null;
    }
    const fragDef = fragments.get(fragName);
    if (fragDef === undefined) {
      return null;
    }

    if (visitedFragments !== null) {
      visitedFragments.add(fragDef);
    }

    if (memo !== null) {
      const cached = memo.get(fragName);
      if (cached !== undefined) {
        return cached;
      }
    }

    if (visiting !== null) {
      const activeDepth = visiting.get(fragName);
      if (activeDepth !== undefined) {
        return { metrics: ZERO_METRICS, maxBackEdge: activeDepth, anyCycle: true };
      }
    }

    const stackSize = visiting === null ? 0 : visiting.size;
    if (stackSize === 0) {
      if (rootMemo !== null) {
        const cachedRoot = rootMemo.get(fragName);
        if (cachedRoot !== undefined) {
          return { metrics: cachedRoot, maxBackEdge: -1, anyCycle: true };
        }
      }
    } else if (ephemeralLookup !== null) {
      const cachedEphemeral = ephemeralLookup.get(fragName);
      if (cachedEphemeral !== undefined) {
        return {
          metrics: cachedEphemeral.metrics,
          maxBackEdge: cachedEphemeral.maxBackEdge,
          anyCycle: true,
        };
      }
    }

    if (visiting === null) {
      visiting = new Map<string, number>();
    }
    const myDepth = visiting.size;
    visiting.set(fragName, myDepth);

    const frame: FrameState = {
      maxDepth: 0,
      aliasCount: 0,
      selectionCount: 0,
      offendingDirectiveNode: null,
      maxBackEdge: -1,
      anyCycle: false,
    };

    walkSelectionSet(fragDef.selectionSet, 0, false, frame, myDepth);

    evictEphemeralBucket(myDepth);
    visiting.delete(fragName);

    const metrics: SelectionMetrics = {
      maxDepth: frame.maxDepth,
      aliasCount: frame.aliasCount,
      selectionCount: frame.selectionCount,
      offendingDirectiveNode: frame.offendingDirectiveNode,
    };

    if (!frame.anyCycle) {
      const result: FragmentEvalResult = { metrics, maxBackEdge: -1, anyCycle: false };
      if (memo === null) {
        memo = new Map<string, FragmentEvalResult>();
      }
      memo.set(fragName, result);
      return result;
    }

    if (frame.maxBackEdge >= 0) {
      storeEphemeral(fragName, metrics, frame.maxBackEdge);
      return { metrics, maxBackEdge: frame.maxBackEdge, anyCycle: true };
    }

    if (myDepth > 0) {
      storeEphemeral(fragName, metrics, myDepth - 1);
      return { metrics, maxBackEdge: -1, anyCycle: true };
    }

    if (rootMemo === null) {
      rootMemo = new Map<string, SelectionMetrics>();
    }
    rootMemo.set(fragName, metrics);
    return { metrics, maxBackEdge: -1, anyCycle: true };
  };

  walkSelectionSet = (
    selectionSet: SelectionSetNode,
    baseDepth: number,
    skipDepth: boolean,
    frame: FrameState,
    currentStackDepth: number
  ): void => {
    const selections = selectionSet.selections;
    for (let i = 0; i < selections.length; i += 1) {
      const sel = selections[i];
      if (!sel) {
        continue;
      }

      if (sel.kind === 'Field') {
        if (selectionCap > 0) {
          frame.selectionCount = satAdd(frame.selectionCount, 1, selectionCap);
        }
        if (aliasCap > 0 && sel.alias !== undefined) {
          frame.aliasCount = satAdd(frame.aliasCount, 1, aliasCap);
        }
        if (
          directiveLimit > 0 &&
          frame.offendingDirectiveNode === null &&
          sel.directives !== undefined &&
          sel.directives.length > directiveLimit
        ) {
          frame.offendingDirectiveNode = sel;
        }

        const fieldName = sel.name.value;
        const nextSkipDepth = skipDepth || fieldName === '__schema' || fieldName === '__type';
        let nextDepth = baseDepth;

        if (depthCap > 0 && !nextSkipDepth) {
          nextDepth = baseDepth >= depthCap ? depthCap : baseDepth + 1;
          if (nextDepth > frame.maxDepth) {
            frame.maxDepth = nextDepth;
          }
        }

        if (sel.selectionSet !== undefined) {
          walkSelectionSet(sel.selectionSet, nextDepth, nextSkipDepth, frame, currentStackDepth);
        }
      } else if (sel.kind === 'InlineFragment') {
        walkSelectionSet(sel.selectionSet, baseDepth, skipDepth, frame, currentStackDepth);
      } else {
        const fragResult = evalFragment(sel.name.value);
        if (fragResult === null) {
          continue;
        }

        if (fragResult.anyCycle) {
          frame.anyCycle = true;
          if (
            fragResult.maxBackEdge >= 0 &&
            fragResult.maxBackEdge < currentStackDepth &&
            fragResult.maxBackEdge > frame.maxBackEdge
          ) {
            frame.maxBackEdge = fragResult.maxBackEdge;
          }
        }

        const m = fragResult.metrics;
        if (selectionCap > 0 && m.selectionCount > 0) {
          frame.selectionCount = satAdd(frame.selectionCount, m.selectionCount, selectionCap);
        }
        if (aliasCap > 0 && m.aliasCount > 0) {
          frame.aliasCount = satAdd(frame.aliasCount, m.aliasCount, aliasCap);
        }
        if (frame.offendingDirectiveNode === null && m.offendingDirectiveNode !== null) {
          frame.offendingDirectiveNode = m.offendingDirectiveNode;
        }
        if (depthCap > 0 && !skipDepth && m.maxDepth > 0) {
          const combinedDepth = satAdd(baseDepth, m.maxDepth, depthCap);
          if (combinedDepth > frame.maxDepth) {
            frame.maxDepth = combinedDepth;
          }
        }
      }
    }
  };

  let docMaxDepth = 0;
  let depthOffender: OperationDefinitionNode | FragmentDefinitionNode | null = null;
  let docAliases = 0;
  let aliasOffender: OperationDefinitionNode | FragmentDefinitionNode | null = null;
  let docSelections = 0;
  let selectionOffender: OperationDefinitionNode | FragmentDefinitionNode | null = null;
  let directiveOffender: FieldNode | null = null;

  const mergeTopLevelMetrics = (
    sourceNode: OperationDefinitionNode | FragmentDefinitionNode,
    metrics: SelectionMetrics
  ): void => {
    if (depthCap > 0 && metrics.maxDepth > docMaxDepth) {
      docMaxDepth = metrics.maxDepth;
      if (depthOffender === null && docMaxDepth > depthLimit) {
        depthOffender = sourceNode;
      }
    }
    if (aliasCap > 0 && metrics.aliasCount > 0) {
      docAliases = satAdd(docAliases, metrics.aliasCount, aliasCap);
      if (aliasOffender === null && docAliases > aliasLimit) {
        aliasOffender = sourceNode;
      }
    }
    if (directiveOffender === null && metrics.offendingDirectiveNode !== null) {
      directiveOffender = metrics.offendingDirectiveNode;
    }
    if (selectionCap > 0 && metrics.selectionCount > 0) {
      docSelections = satAdd(docSelections, metrics.selectionCount, selectionCap);
      if (selectionOffender === null && docSelections > selectionLimit) {
        selectionOffender = sourceNode;
      }
    }
  };

  if (operations !== null) {
    for (let i = 0; i < operations.length; i += 1) {
      const op = operations[i];
      if (!op) {
        continue;
      }
      const frame: FrameState = {
        maxDepth: 0,
        aliasCount: 0,
        selectionCount: 0,
        offendingDirectiveNode: null,
        maxBackEdge: -1,
        anyCycle: false,
      };
      walkSelectionSet(op.selectionSet, 0, false, frame, -1);
      mergeTopLevelMetrics(op, frame);
    }
  }

  // Also analyze any unvisited/orphan fragments (including fragment-only documents
  // and duplicate-named fragment definitions) so unreferenced fragment bombs cannot
  // bypass pre-validation limits.
  if (fragmentDefs !== null) {
    for (let i = 0; i < fragmentDefs.length; i += 1) {
      const fragDef = fragmentDefs[i];
      if (!fragDef) {
        continue;
      }
      if (visitedFragments !== null && visitedFragments.has(fragDef)) {
        continue;
      }
      if (fragments !== null && fragments.get(fragDef.name.value) === fragDef) {
        const res = evalFragment(fragDef.name.value);
        if (res !== null) {
          mergeTopLevelMetrics(fragDef, res.metrics);
        }
      } else {
        const frame: FrameState = {
          maxDepth: 0,
          aliasCount: 0,
          selectionCount: 0,
          offendingDirectiveNode: null,
          maxBackEdge: -1,
          anyCycle: false,
        };
        walkSelectionSet(fragDef.selectionSet, 0, false, frame, -1);
        mergeTopLevelMetrics(fragDef, frame);
      }
    }
  }

  const depthExceeded = depthLimit > 0 && docMaxDepth > depthLimit;
  const aliasExceeded = aliasLimit > 0 && docAliases > aliasLimit;
  const directiveExceeded = directiveLimit > 0 && directiveOffender !== null;
  const selectionExceeded = selectionLimit > 0 && docSelections > selectionLimit;

  if (!depthExceeded && !aliasExceeded && !directiveExceeded && !selectionExceeded) {
    return [];
  }

  const GraphQLErrorCtor = (graphql ?? requireGraphqlPeer()).GraphQLError;
  const errors: GraphQLError[] = [];

  if (depthExceeded) {
    errors.push(
      new GraphQLErrorCtor(`Query depth exceeds maximum allowed depth of ${depthLimit}.`, {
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
    const offendingField: FieldNode = directiveOffender;
    errors.push(
      new GraphQLErrorCtor(
        `Field "${offendingField.name.value}" exceeds maximum allowed directives of ${directiveLimit}.`,
        {
          nodes: offendingField,
          extensions: { code: 'DIRECTIVE_LIMIT_EXCEEDED' },
        }
      )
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

/**
 * Composable GraphQL validation rule enforcing maximum query nesting depth
 * with O(V + E) cycle-safe fragment memoization and `__schema`/`__type`
 * subtree exemption.
 */
export function depthLimitRule(maxDepth: number): ValidationRule {
  const resolvedDepth = normalizeLimit(maxDepth);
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
  const resolvedAliases = normalizeLimit(maxAliases);
  const resolvedDirectives =
    opts?.maxDirectivesPerField === undefined ? DEFAULT_MAX_DIRECTIVES : normalizeLimit(opts.maxDirectivesPerField);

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
 * selections with O(V + E) saturating fragment-DAG memoization.
 */
export function selectionLimitRule(maxSelections: number): ValidationRule {
  const resolvedSelections = normalizeLimit(maxSelections);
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
