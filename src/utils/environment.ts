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
