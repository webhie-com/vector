/**
 * Checkpoint gateway semantics (VEC-24) — the contract VEC-59 will document:
 *
 * Header contract: a request selects a checkpoint version via
 * `x-vector-checkpoint-version` (or the configured `versionHeader`); when no
 * custom header is configured, `x-vector-checkpoint` is accepted as a
 * fallback (see CheckpointResolver). An invalid value is rejected with 400;
 * an unknown version with 404; a known-but-unavailable version with 503 +
 * `retry-after: 1`.
 *
 * "Active" means: `vector checkpoint activate <v>` writes the active pointer,
 * `Vector.enableCheckpointGateway` pre-spawns that version on server start
 * and pins it so `handleIdleCheck` keeps it warm. The active version does NOT
 * receive default traffic: `handle` returns `null` for any request without a
 * version header and the live (current-code) handler runs instead. There is
 * no zero-downtime rollback-by-default; rollbacks take effect for
 * header-tagged traffic immediately and for the pre-warmed child on the next
 * server start.
 *
 * Live-route gating (VEC-93): the gateway is only consulted from inside a
 * matched live route and forwards that matched route's `METHOD routePath`
 * pattern in `x-vector-checkpoint-route`. The child dispatches only to its
 * route with that exact method + pattern (returning 404 when absent, with no
 * fallback to raw-path matching), so routes that exist only in an old
 * checkpoint are unreachable even when a broader live pattern matches the URL.
 */
import type { ManagedCheckpointGateway } from '../types';
import { CheckpointConnectionError, type CheckpointContextPayload, type CheckpointForwarder } from './forwarder';
import {
  CheckpointInvalidVersionError,
  type CheckpointResolvedTarget,
  type CheckpointResolver,
  CheckpointUnknownVersionError,
} from './resolver';

export interface CheckpointLifecycle {
  acquire(version: string, pid?: number): void;
  release(version: string, pid?: number): void;
  health?(version: string, pid?: number): Promise<boolean>;
}

export interface CheckpointGatewayHooks {
  start?: () => Promise<void> | void;
  stop?: () => Promise<void> | void;
  setDevelopmentMode?: (development?: boolean) => void;
  setMaxRequestBodySize?: (maxRequestBodySize?: number) => void;
}

export class CheckpointGateway implements ManagedCheckpointGateway {
  private resolver: CheckpointResolver;
  private forwarder: CheckpointForwarder;
  private lifecycle: CheckpointLifecycle | null;
  private hooks: CheckpointGatewayHooks | null;
  private healthProbes: Map<string, Promise<void>> = new Map();

  constructor(
    resolver: CheckpointResolver,
    forwarder: CheckpointForwarder,
    lifecycle?: CheckpointLifecycle | null,
    hooks?: CheckpointGatewayHooks | null
  ) {
    this.resolver = resolver;
    this.forwarder = forwarder;
    this.lifecycle = lifecycle ?? null;
    this.hooks = hooks ?? null;
  }

  async start(): Promise<void> {
    await this.hooks?.start?.();
  }

  async stop(): Promise<void> {
    await this.hooks?.stop?.();
  }

  setDevelopmentMode(development?: boolean): void {
    this.hooks?.setDevelopmentMode?.(development);
  }

  setMaxRequestBodySize(maxRequestBodySize?: number): void {
    this.hooks?.setMaxRequestBodySize?.(maxRequestBodySize);
  }

  getRequestedVersion(request: Request): string | null {
    return this.resolver.getRequestedVersion(request);
  }

  getCacheKeyOverrideValue(request: Request): string | null {
    return this.resolver.getCacheKeyOverrideValue(request);
  }

  async handle(
    request: Request,
    contextPayload?: CheckpointContextPayload,
    matchedRoute?: string
  ): Promise<Response | null> {
    const requestedVersion = this.getRequestedVersion(request);
    let target: CheckpointResolvedTarget | null;
    try {
      target = await this.resolver.resolve(request);
    } catch (err) {
      if (err instanceof CheckpointInvalidVersionError) {
        return jsonError(400, 'Invalid checkpoint version');
      }
      if (err instanceof CheckpointUnknownVersionError) {
        return jsonError(404, `Unknown checkpoint version "${requestedVersion ?? err.version}"`);
      }
      throw err;
    }
    if (!target) {
      if (requestedVersion) {
        return jsonError(503, `Requested checkpoint version "${requestedVersion}" is unavailable`, {
          'retry-after': String(this.resolver.getRetryAfterSeconds?.(requestedVersion) ?? 1),
        });
      }
      return null;
    }

    const version = target.version ?? requestedVersion;
    const acquireSlot = (slotVersion: string | null, slotPid: number | undefined): (() => void) => {
      if (slotVersion) {
        this.lifecycle?.acquire(slotVersion, slotPid);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (slotVersion) {
          this.lifecycle?.release(slotVersion, slotPid);
        }
      };
    };

    const release = acquireSlot(version, target.pid);

    try {
      try {
        return await this.forwardToTarget(request, target, version, contextPayload, matchedRoute, release);
      } catch (err) {
        if (err instanceof CheckpointConnectionError && version) {
          this.resolver.invalidate(version, target.pid);
          release();
          const method = request.method.toUpperCase();
          if (method === 'GET' || method === 'HEAD') {
            const retryTarget = await this.resolver.resolve(request).catch(() => null);
            if (retryTarget) {
              const retryVersion = retryTarget.version ?? version;
              const retryRelease = acquireSlot(retryVersion, retryTarget.pid);
              try {
                return await this.forwardToTarget(
                  request,
                  retryTarget,
                  retryVersion,
                  contextPayload,
                  matchedRoute,
                  retryRelease
                );
              } catch {
                retryRelease();
                // Retry also failed; fall through to 503 below.
              }
            }
          }
          return jsonError(503, `Requested checkpoint version "${version}" is unavailable`, {
            'retry-after': String(this.resolver.getRetryAfterSeconds?.(version) ?? 1),
          });
        }
        throw err;
      }
    } catch (err) {
      release();
      throw err;
    }
  }

  private async forwardToTarget(
    request: Request,
    target: CheckpointResolvedTarget,
    version: string | null,
    contextPayload: CheckpointContextPayload | undefined,
    matchedRoute: string | undefined,
    release: () => void
  ): Promise<Response> {
    let timedOut = false;
    const contextProtocol =
      target.contextProtocol ?? (version ? this.resolver.getContextProtocol?.(version) : undefined);
    const response = await this.forwarder.forward(request, target.socketPath, contextPayload, {
      contextProtocol,
      secret: target.secret,
      matchedRoute,
      onTimeout: () => {
        timedOut = true;
      },
    });
    if (timedOut) {
      release();
      if (version) {
        await this.probeAndRecycleIfUnhealthy(version, target.pid);
      }
      return response;
    }
    return this.trackResponseBody(response, release);
  }

  /**
   * Probes child health after a forward timeout (CKPT-5) and invalidates the child only
   * if the health check fails. Concurrent probes for the same `(version, pid)` share one
   * in-flight check.
   */
  private async probeAndRecycleIfUnhealthy(version: string, pid: number): Promise<void> {
    const healthCheck = this.lifecycle?.health;
    if (!healthCheck) {
      return;
    }

    const key = `${version}:${pid}`;
    let probe = this.healthProbes.get(key);
    if (!probe) {
      const current = (async () => {
        let healthy = false;
        try {
          healthy = await healthCheck.call(this.lifecycle, version, pid);
        } catch {
          // Treat synchronous throws or rejected probes as unhealthy.
        }
        if (!healthy) {
          this.resolver.invalidate(version, pid);
        }
      })().finally(() => {
        if (this.healthProbes.get(key) === current) {
          this.healthProbes.delete(key);
        }
      });
      this.healthProbes.set(key, current);
      probe = current;
    }

    await probe;
  }

  /**
   * Hold the in-flight slot until the response body finishes, errors, or is
   * cancelled, so a stream longer than `idleTimeoutMs` is not SIGTERMed
   * mid-response (CKPT-18).
   */
  private trackResponseBody(response: Response, release: () => void): Response {
    if (!response.body) {
      release();
      return response;
    }

    // `flush` fires on normal completion; `pipeTo` rejects on error or when the
    // downstream cancels the body — both paths release the in-flight slot.
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
      flush: () => release(),
    });

    response.body.pipeTo(writable).catch(() => release());

    return new Response(readable, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
}

function jsonError(status: number, message: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: true, message, statusCode: status }), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}
