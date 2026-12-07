/**
 * Cross-bundle symbol used to read an explicit runtime `development` setting
 * from a request context without importing core singletons.
 */
export const VECTOR_DEVELOPMENT_SYMBOL = Symbol.for('vector-framework.development');

/**
 * Resolves the effective development mode for security-sensitive defaults.
 *
 * - Explicit `development` config value always wins.
 * - Otherwise true only when `NODE_ENV === 'development'` (fail-safe: unset or
 *   `test` NODE_ENV resolves to production-safe `false`).
 */
export function resolveDevelopmentMode(development?: boolean): boolean {
  return development ?? process.env.NODE_ENV === 'development';
}
