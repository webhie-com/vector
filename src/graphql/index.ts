/**
 * Optional GraphQL support entrypoint (`vector-framework/graphql`).
 *
 * Cross-bundle identity & peer-loading invariants:
 * - `src/graphql/*` NEVER imports `src/core/*` singletons. The main bundle
 *   (`vector-framework`), static bundle (`vector-framework/static`), CLI
 *   (`dist/cli.js`), and this subpath (`vector-framework/graphql`) are built as
 *   separate bundles and must never rely on shared module-level singletons.
 * - Vector errors are recognized via duck typing and the registered
 *   `Symbol.for('vector-framework.error')` brand (`isVectorError`), NEVER via
 *   cross-bundle `instanceof` checks.
 * - `graphql` is an optional peer dependency (`^16.9.0 || ^17.0.0`) kept
 *   strictly external to this bundle; `./ensure-peer` is imported first so
 *   importing `vector-framework/graphql` without `graphql` installed fails
 *   eagerly with a `ConfigurationError` before any sibling module evaluates.
 * - `src/graphql/*` modules MUST ONLY use `import type ... from 'graphql'` at
 *   module scope and MUST obtain runtime `graphql` exports exclusively via
 *   `requireGraphqlPeer()` or `importGraphqlPeer()` (never static runtime
 *   `import { ... } from 'graphql'`, which ESM hoists at link time and fails
 *   with raw `ERR_MODULE_NOT_FOUND` before the peer guard executes).
 */

import './ensure-peer';

export const GRAPHQL_SUPPORT_VERSION = 1 as const;

export {
  buildGraphQLResolverContext,
  DefaultGraphQLResolverContext,
  GRAPHQL_LOADERS_SYMBOL,
  type GraphQLResolverContext,
  type LoaderDefinitionSetLike,
  resolveSchemaLoaderDefs,
} from './context';
export { resolveDevFlag, resolveMaskErrors, VECTOR_DEVELOPMENT_SYMBOL } from './env';
export { type GraphQLErrorMappingOptions, stripStackFromExtensions, toGraphQLError } from './errors';
export { createGraphQLHandler } from './handler';
export {
  type AnyLoaderBatchFn,
  defineLoaders,
  type Loader,
  type LoaderBatchFn,
  type LoaderDefinitionSet,
  type LoaderDefinitions,
  type LoaderKey,
  type Loaders,
  type LoaderValue,
} from './loaders';
export {
  type GraphQLPeerModule,
  importGraphqlPeer,
  isMissingGraphqlPeerError,
  MISSING_GRAPHQL_PEER_MESSAGE,
  requireGraphqlPeer,
} from './require-peer';
export {
  type AliasLimitRuleOptions,
  aliasLimitRule,
  analyzeDocumentLimits,
  depthLimitRule,
  noIntrospectionRule,
  type ResolvedGraphQLLimits,
  type ResolvedValidationLimits,
  resolveGraphQLLimits,
  selectionLimitRule,
} from './rules';
export type {
  DefaultVectorTypes,
  GraphQLFormatErrorFn,
  GraphQLHandlerContext,
  GraphQLHandlerExtensionHooks,
  GraphQLHandlerOptions,
  GraphQLLimits,
  GraphQLPreValidateHook,
  GraphQLRequestHandler,
  VectorContext,
  VectorTypes,
} from './types';
