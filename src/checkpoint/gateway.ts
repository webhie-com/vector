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
 * Live-route gating: the gateway is only consulted from inside a matched live
 * route, so routes that exist only in an old checkpoint (not in the current
 * live route table) return 404 from the live router and never reach the
 * checkpoint child, even when the header names that version.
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
}

export interface CheckpointGatewayHooks {
  start?: () => Promise<void> | void;
  stop?: () => Promise<void> | void;
  setDevelopmentMode?: (development?: boolean) => void;
}

export class CheckpointGateway implements ManagedCheckpointGateway {
  private resolver: CheckpointResolver;
  private forwarder: CheckpointForwarder;
  private lifecycle: CheckpointLifecycle | null;
  private hooks: CheckpointGatewayHooks | null;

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

  getRequestedVersion(request: Request): string | null {
    return this.resolver.getRequestedVersion(request);
  }

  getCacheKeyOverrideValue(request: Request): string | null {
    return this.resolver.getCacheKeyOverrideValue(request);
  }

  async handle(request: Request, contextPayload?: CheckpointContextPayload): Promise<Response | null> {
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
          'retry-after': '1',
        });
      }
      return null;
    }
    const { socketPath, secret } = target;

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
        const contextProtocol =
          target.contextProtocol ?? (version ? this.resolver.getContextProtocol?.(version) : undefined);
        const response = await this.forwarder.forward(request, socketPath, contextPayload, { contextProtocol, secret });
        return this.trackResponseBody(response, release);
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
                const retryResponse = await this.forwarder.forward(request, retryTarget.socketPath, contextPayload, {
                  contextProtocol: retryTarget.contextProtocol ?? this.resolver.getContextProtocol?.(retryVersion),
                  secret: retryTarget.secret,
                });
                return this.trackResponseBody(retryResponse, retryRelease);
              } catch {
                retryRelease();
                // Retry also failed; fall through to 503 below.
              }
            }
          }
          return jsonError(503, `Requested checkpoint version "${version}" is unavailable`, {
            'retry-after': '1',
          });
        }
        throw err;
      }
    } catch (err) {
      release();
      throw err;
    }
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
