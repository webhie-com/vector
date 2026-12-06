import { createRequire } from 'node:module';
import type * as GraphQL from 'graphql';
import { ConfigurationError } from '../errors';

export const MISSING_GRAPHQL_PEER_MESSAGE = 'vector-framework/graphql requires the "graphql" package: bun add graphql';

export type GraphQLPeerModule = typeof GraphQL;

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
  return createRequire(import.meta.url)('graphql') as GraphQLPeerModule;
}

/**
 * Synchronously verifies and loads the optional `graphql` peer dependency.
 *
 * Uses synchronous resolution so both ESM `import` and CJS `require` of
 * `vector-framework/graphql` work without top-level `await`, while failing
 * with a `ConfigurationError` when `graphql` is not installed.
 */
export function requireGraphqlPeer(load: () => GraphQLPeerModule = loadGraphqlSync): GraphQLPeerModule {
  try {
    return load();
  } catch (error) {
    if (isMissingGraphqlPeerError(error)) {
      throw createMissingGraphqlPeerError();
    }
    throw error;
  }
}

/**
 * Asynchronously loads the optional `graphql` peer dependency via dynamic ESM `import('graphql')`.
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
