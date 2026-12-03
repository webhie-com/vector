import { CheckpointConnectionError, type CheckpointContextPayload, type CheckpointForwarder } from './forwarder';
import { CheckpointInvalidVersionError, type CheckpointResolver, CheckpointUnknownVersionError } from './resolver';

export interface CheckpointLifecycle {
  acquire(version: string): void;
  release(version: string): void;
}

export class CheckpointGateway {
  private resolver: CheckpointResolver;
  private forwarder: CheckpointForwarder;
  private lifecycle: CheckpointLifecycle | null;

  constructor(resolver: CheckpointResolver, forwarder: CheckpointForwarder, lifecycle?: CheckpointLifecycle | null) {
    this.resolver = resolver;
    this.forwarder = forwarder;
    this.lifecycle = lifecycle ?? null;
  }

  getRequestedVersion(request: Request): string | null {
    return this.resolver.getRequestedVersion(request);
  }

  getCacheKeyOverrideValue(request: Request): string | null {
    return this.resolver.getCacheKeyOverrideValue(request);
  }

  async handle(request: Request, contextPayload?: CheckpointContextPayload): Promise<Response | null> {
    const requestedVersion = this.getRequestedVersion(request);
    let target: { socketPath: string; secret: string } | null;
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

    const version = requestedVersion!;
    this.lifecycle?.acquire(version);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.lifecycle?.release(version);
    };

    try {
      try {
        const contextProtocol = requestedVersion ? this.resolver.getContextProtocol?.(requestedVersion) : undefined;
        const response = await this.forwarder.forward(request, socketPath, contextPayload, { contextProtocol, secret });
        return this.trackResponseBody(response, release);
      } catch (err) {
        if (err instanceof CheckpointConnectionError && requestedVersion) {
          this.resolver.invalidate(requestedVersion);
          const method = request.method.toUpperCase();
          if (method === 'GET' || method === 'HEAD') {
            const retryTarget = await this.resolver.resolve(request).catch(() => null);
            if (retryTarget) {
              try {
                const retryResponse = await this.forwarder.forward(request, retryTarget.socketPath, contextPayload, {
                  contextProtocol: this.resolver.getContextProtocol?.(requestedVersion),
                  secret: retryTarget.secret,
                });
                return this.trackResponseBody(retryResponse, release);
              } catch {
                // Retry also failed; fall through to 503 below.
              }
            }
          }
          release();
          return new Response(
            JSON.stringify({
              error: true,
              message: `Requested checkpoint version "${requestedVersion}" is unavailable`,
              statusCode: 503,
            }),
            { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '1' } }
          );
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
