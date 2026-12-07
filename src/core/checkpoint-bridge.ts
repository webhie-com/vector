import type { CheckpointGatewayLike, DefaultVectorTypes, VectorTypes } from '../types';
import { isValidCheckpointVersion } from '../utils/checkpoint-version';
import type { VectorRequestContext } from './context';

/**
 * Checkpoint glue between the router and an opt-in `CheckpointGatewayLike`: the
 * requested version, the cache-key override value and the context payload forwarded
 * to the gateway. Kept free of runtime imports from `src/checkpoint/**` so static
 * bundles without checkpoints tree-shake all checkpoint modules cleanly.
 */

/**
 * VEC-64: reads the fixed-layout class fields directly (allow-list from VEC-44:
 * `metadata`, `state`, `content`, `validatedInput`, `authUser`); `undefined`,
 * function and symbol values stay off the wire.
 */
export function buildCheckpointContextPayload<TTypes extends VectorTypes = DefaultVectorTypes>(
  context: VectorRequestContext<TTypes>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  const { metadata, state, content, validatedInput, authUser } = context;

  for (const [key, value] of [
    ['metadata', metadata],
    ['state', state],
    ['content', content],
    ['validatedInput', validatedInput],
    ['authUser', authUser],
  ] as const) {
    if (value !== undefined && typeof value !== 'function' && typeof value !== 'symbol') {
      payload[key] = value;
    }
  }

  return payload;
}

export function getRequestedCheckpointVersion(gateway: CheckpointGatewayLike | null, request: Request): string | null {
  if (!gateway) {
    return null;
  }

  const value = gateway.getRequestedVersion(request);
  return value && isValidCheckpointVersion(value) ? value : null;
}

export function getCheckpointCacheKeyOverrideValue(
  gateway: CheckpointGatewayLike | null,
  request: Request
): string | null {
  if (!gateway || typeof gateway.getCacheKeyOverrideValue !== 'function') {
    return null;
  }

  const value = gateway.getCacheKeyOverrideValue(request);
  if (!value) {
    return null;
  }
  const separator = value.indexOf(':');
  const headerValue = separator >= 0 ? value.slice(separator + 1) : value;
  return isValidCheckpointVersion(headerValue) ? value : null;
}

export function getCheckpointRouteKeyOverrideVersion(
  gateway: CheckpointGatewayLike | null,
  request: Request
): string | null {
  const override = getCheckpointCacheKeyOverrideValue(gateway, request);
  if (!override) {
    return null;
  }

  // Resolver format is "<header>:<version>"; append the version part, never replace the key.
  const separator = override.indexOf(':');
  return separator === -1 ? override : override.slice(separator + 1);
}
