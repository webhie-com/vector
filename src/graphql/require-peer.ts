import { createRequire } from 'node:module';
import type * as GraphQL from 'graphql';
import { ConfigurationError } from '../errors';

/**
 * Pure peer-dependency resolution helpers for `vector-framework/graphql`.
 *
 * Invariant: modules under `src/graphql/*` MUST ONLY use `import type ... from 'graphql'`
 * at module scope and MUST obtain runtime `graphql` exports exclusively via
 * `requireGraphqlPeer()` or `importGraphqlPeer()`. Never add a static runtime
 * `import { ... } from 'graphql'`, because ESM hoists static imports at link time
 * and throws a raw `ERR_MODULE_NOT_FOUND` before `./ensure-peer` can run.
 */

export const MISSING_GRAPHQL_PEER_MESSAGE = 'vector-framework/graphql requires the "graphql" package: bun add graphql';

export type GraphQLPeerModule = typeof GraphQL;

let peerRequire: ReturnType<typeof createRequire> | null = null;
let cachedGraphqlPeer: GraphQLPeerModule | null = null;

export function isMissingGraphqlPeerError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const candidate = error as {
    code?: unknown;
    name?: unknown;
    specifier?: unknown;
    message?: unknown;
  };

  const isResolutionError =
    candidate.code === 'MODULE_NOT_FOUND' ||
    candidate.code === 'ERR_MODULE_NOT_FOUND' ||
    candidate.name === 'ResolveMessage';

  if (!isResolutionError) {
    return false;
  }

  if (typeof candidate.specifier === 'string') {
    return candidate.specifier === 'graphql';
  }

  if (typeof candidate.message === 'string') {
    return candidate.message.includes("'graphql'") || candidate.message.includes('"graphql"');
  }

  return false;
}

export function createMissingGraphqlPeerError(): ConfigurationError {
  return new ConfigurationError(MISSING_GRAPHQL_PEER_MESSAGE);
}

function loadGraphqlSync(): GraphQLPeerModule {
  if (cachedGraphqlPeer) {
    return cachedGraphqlPeer;
  }
  peerRequire ??= createRequire(import.meta.url);
  cachedGraphqlPeer = peerRequire('graphql') as GraphQLPeerModule;
  return cachedGraphqlPeer;
}

/**
 * Synchronously verifies and loads the optional `graphql` peer dependency.
 *
 * Uses synchronous resolution so both ESM `import` and CJS `require` of
 * `vector-framework/graphql` work without top-level `await`, while failing
 * with a `ConfigurationError` when `graphql` is not installed. The default
 * `createRequire` handle and resolved module are lazily memoized; passing a
 * custom `load` callback bypasses the cache.
 *
 * Bundling note: when compiling a standalone consumer binary with
 * `bun build --compile` without `--external graphql`, static consumer imports
 * of `graphql` are inlined while `createRequire` loads from disk; pass
 * `--external graphql` or use `importGraphqlPeer()` to preserve a single
 * `graphql` realm.
 */
export function requireGraphqlPeer(load?: () => GraphQLPeerModule): GraphQLPeerModule {
  try {
    return load ? load() : loadGraphqlSync();
  } catch (error) {
    if (isMissingGraphqlPeerError(error)) {
      throw createMissingGraphqlPeerError();
    }
    throw error;
  }
}

/**
 * Asynchronously loads the optional `graphql` peer dependency via dynamic ESM `import('graphql')`.
 *
 * Bundling note: unlike `createRequire`, dynamic `import('graphql')` participates
 * directly in the bundler/runtime module graph, so using `importGraphqlPeer()`
 * (or passing `--external graphql` to `bun build --compile`) preserves a single
 * `graphql` realm alongside consumer `graphql` imports.
 */
export async function importGraphqlPeer(
  load: () => Promise<GraphQLPeerModule> = () => import('graphql')
): Promise<GraphQLPeerModule> {
  try {
    return await load();
  } catch (error) {
    if (isMissingGraphqlPeerError(error)) {
      throw createMissingGraphqlPeerError();
    }
    throw error;
  }
}
