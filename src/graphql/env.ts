import { resolveDevelopmentMode, VECTOR_DEVELOPMENT_SYMBOL } from '../utils/environment';

export { VECTOR_DEVELOPMENT_SYMBOL };

/**
 * Resolves a development-gated boolean option (`true`, `false`, `'development'`, or `undefined`).
 *
 * Precedence:
 * 1. Explicit boolean `option` (`true` / `false`) always wins.
 * 2. Context-scoped `Symbol.for('vector-framework.development')` boolean if `ctx` is an object.
 * 3. `resolveDevelopmentMode()` (`process.env.NODE_ENV === 'development'`; unset is `false`).
 */
export function resolveDevFlag(option: boolean | 'development' | undefined, ctx?: unknown): boolean {
  if (option === true) {
    return true;
  }
  if (option === false) {
    return false;
  }
  if (ctx !== null && typeof ctx === 'object') {
    const explicit = (ctx as Record<symbol, unknown>)[VECTOR_DEVELOPMENT_SYMBOL];
    if (typeof explicit === 'boolean') {
      return explicit;
    }
    const vector = (ctx as { vector?: unknown }).vector;
    if (vector !== null && typeof vector === 'object') {
      const vectorExplicit = (vector as Record<symbol, unknown>)[VECTOR_DEVELOPMENT_SYMBOL];
      if (typeof vectorExplicit === 'boolean') {
        return vectorExplicit;
      }
    }
  }
  return resolveDevelopmentMode();
}

/**
 * Resolves whether unexpected GraphQL resolver errors should be masked.
 *
 * - `true` → always masked.
 * - `false` → never masked.
 * - `'development'` or `undefined` → masked outside development mode (fail-safe).
 */
export function resolveMaskErrors(option: boolean | 'development' | undefined, ctx?: unknown): boolean {
  if (option === true) {
    return true;
  }
  if (option === false) {
    return false;
  }
  return !resolveDevFlag('development', ctx);
}
