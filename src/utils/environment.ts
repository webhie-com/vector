/**
 * Cross-bundle symbol used to read an explicit runtime `development` setting
 * from a request context without importing core singletons.
 */
export const VECTOR_DEVELOPMENT_SYMBOL = Symbol.for('vector-framework.development');

const NODE_ENV_KEY = 'NODE_ENV';

/**
 * Resolves the effective development mode for security-sensitive defaults.
 *
 * - Explicit `development` config value always wins.
 * - Otherwise true only when `NODE_ENV === 'development'` (fail-safe: unset or
 *   `test` NODE_ENV resolves to production-safe `false`).
 *
 * Reads `NODE_ENV` via `Reflect.get(process.env, ...)` so `Bun.build` and
 * downstream bundlers (including checkpoints and `--compile`) never
 * constant-fold `process.env.NODE_ENV` at build time.
 */
export function resolveDevelopmentMode(development?: boolean): boolean {
  if (development !== undefined) {
    return development;
  }
  const env = process.env;
  return Reflect.get(env, NODE_ENV_KEY) === 'development';
}
