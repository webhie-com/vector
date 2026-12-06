/**
 * Optional GraphQL support entrypoint (`vector-framework/graphql`).
 *
 * Cross-bundle identity boundary:
 * - `src/graphql/*` NEVER imports `src/core/*` singletons. The main bundle
 *   (`vector-framework`), static bundle (`vector-framework/static`), CLI
 *   (`dist/cli.js`), and this subpath (`vector-framework/graphql`) are built as
 *   separate bundles and must never rely on shared module-level singletons.
 * - Vector errors are recognized via duck typing and the registered
 *   `Symbol.for('vector-framework.error')` brand (`isVectorError`), NEVER via
 *   cross-bundle `instanceof` checks.
 * - `graphql` is an optional peer dependency (`^16.9.0 || ^17.0.0`) kept
 *   strictly external to this bundle; importing `vector-framework/graphql`
 *   without `graphql` installed fails eagerly with a `ConfigurationError`.
 */

import { requireGraphqlPeer } from './require-peer';

requireGraphqlPeer();

export const GRAPHQL_SUPPORT_VERSION = 1 as const;

export {
  type GraphQLPeerModule,
  importGraphqlPeer,
  isMissingGraphqlPeerError,
  MISSING_GRAPHQL_PEER_MESSAGE,
  requireGraphqlPeer,
} from './require-peer';
