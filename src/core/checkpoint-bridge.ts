import type { CheckpointGateway } from '../checkpoint/gateway';
import { isValidCheckpointVersion } from '../checkpoint/version';
import { type DefaultVectorTypes, type VectorContext, type VectorTypes } from '../types';
import { hasOwnContextField } from './request-input';

/**
 * Checkpoint glue between the router and the `CheckpointGateway`: the requested version,
 * the cache-key override value and the context payload forwarded to the gateway. Typed
 * against `CheckpointGateway`; the gateway class always declares both resolver methods,
 * so they are called directly.
 */

export function buildCheckpointContextPayload<TTypes extends VectorTypes = DefaultVectorTypes>(
  context: VectorContext<TTypes>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  const allowedKeys = ['metadata', 'state', 'content', 'validatedInput', 'authUser'] as const;
  for (const key of allowedKeys) {
    if (!hasOwnContextField(context, key)) {
      continue;
    }

    const value = (context as Record<string, unknown>)[key];
    if (typeof value === 'function' || typeof value === 'symbol' || value === undefined) {
      continue;
    }
    payload[key] = value;
  }
  return payload;
}

export function getRequestedCheckpointVersion(gateway: CheckpointGateway | null, request: Request): string | null {
  if (!gateway) {
    return null;
  }

  const value = gateway.getRequestedVersion(request);
  return value && isValidCheckpointVersion(value) ? value : null;
}

export function getCheckpointCacheKeyOverrideValue(gateway: CheckpointGateway | null, request: Request): string | null {
  if (!gateway) {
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
  gateway: CheckpointGateway | null,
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
