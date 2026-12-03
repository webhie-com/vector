import { CheckpointConnectionError, type CheckpointContextPayload, type CheckpointForwarder } from './forwarder';
import { CheckpointInvalidVersionError, type CheckpointResolver, CheckpointUnknownVersionError } from './resolver';

export class CheckpointGateway {
  private resolver: CheckpointResolver;
  private forwarder: CheckpointForwarder;

  constructor(resolver: CheckpointResolver, forwarder: CheckpointForwarder) {
    this.resolver = resolver;
    this.forwarder = forwarder;
  }

  getRequestedVersion(request: Request): string | null {
    return this.resolver.getRequestedVersion(request);
  }

  getCacheKeyOverrideValue(request: Request): string | null {
    return this.resolver.getCacheKeyOverrideValue(request);
  }

  async handle(request: Request, contextPayload?: CheckpointContextPayload): Promise<Response | null> {
    const requestedVersion = this.getRequestedVersion(request);
    let socketPath: string | null;
    try {
      socketPath = await this.resolver.resolve(request);
    } catch (err) {
      if (err instanceof CheckpointInvalidVersionError) {
        return jsonError(400, 'Invalid checkpoint version');
      }
      if (err instanceof CheckpointUnknownVersionError) {
        return jsonError(404, `Unknown checkpoint version "${requestedVersion ?? err.version}"`);
      }
      throw err;
    }
    if (!socketPath) {
      if (requestedVersion) {
        return jsonError(503, `Requested checkpoint version "${requestedVersion}" is unavailable`, {
          'retry-after': '1',
        });
      }
      return null;
    }

    try {
      const contextProtocol = requestedVersion ? this.resolver.getContextProtocol?.(requestedVersion) : undefined;
      return await this.forwarder.forward(request, socketPath, contextPayload, { contextProtocol });
    } catch (err) {
      if (err instanceof CheckpointConnectionError && requestedVersion) {
        this.resolver.invalidate(requestedVersion);
        const method = request.method.toUpperCase();
        if (method === 'GET' || method === 'HEAD') {
          const retrySocketPath = await this.resolver.resolve(request).catch(() => null);
          if (retrySocketPath) {
            try {
              return await this.forwarder.forward(request, retrySocketPath, contextPayload, {
                contextProtocol: this.resolver.getContextProtocol?.(requestedVersion),
              });
            } catch {
              // Retry also failed; fall through to 503 below.
            }
          }
        }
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
  }
}

function jsonError(status: number, message: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: true, message, statusCode: status }), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}
