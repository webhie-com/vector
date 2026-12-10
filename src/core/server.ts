import type { Server } from 'bun';
import { type NormalizedOpenAPIConfig, OpenAPIEndpoints, type OpenAPIRouteSource } from '../openapi/serve';
import type {
  BunNativeRouteTable,
  CheckpointGatewayLike,
  DefaultVectorTypes,
  VectorConfig,
  VectorTypes,
} from '../types';
import { cors } from '../utils/cors';
import { resolveDevelopmentMode } from '../utils/environment';
import { logger } from '../utils/logger';
import { parseUrl } from '../utils/url-parse';
import { normalizePort } from './config-normalizer';
import { applyCors, buildStaticCorsEntries, type CorsRuntimeState, normalizeCorsOptions } from './cors-runtime';
import type { RequestRoutingInfo } from './request-input';
import type { VectorRouter } from './router';

const DEFAULT_PORT = 3000;
const DEFAULT_MAX_REQUEST_BODY_SIZE = 10 * 1024 * 1024; // 10 MB framework default

/**
 * Resolves Bun's `maxRequestBodySize` in bytes: 10 MB framework default; `0` or `Infinity` opts
 * back into Bun's own default (128 MB).
 */
export function resolveMaxRequestBodySize(value: number | undefined): number | undefined {
  if (value === undefined) {
    return DEFAULT_MAX_REQUEST_BODY_SIZE;
  }
  if (!Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value;
}

/** Bun's own `Bun.serve`/`server.reload` options type (route table included). */
type BunServeOptions = Parameters<typeof Bun.serve>[0];

/** System-error shape (`code`/`message`) augmented with the reported `port`/`hostname`. */
interface ServerStartupError extends Error {
  code?: string;
  port?: number;
  hostname?: string;
}

function resolveServerPort(port: number | string | undefined): number {
  return normalizePort(port) ?? DEFAULT_PORT;
}

/**
 * The Bun server lifecycle facade: constructor wiring, `start`/`stop`, native-route reload,
 * `appFetch` and error mapping. OpenAPI serving is delegated to `OpenAPIEndpoints` and CORS
 * application to `cors-runtime`; `tryHandleOpenAPIRequest`, `validateOpenAPIAtStartup`
 * and `applyCors` stay as instance members (one-line delegations) for tests.
 */
export class VectorServer<TTypes extends VectorTypes = DefaultVectorTypes> {
  private server: Server<undefined> | null = null;
  private router: VectorRouter<TTypes>;
  private config: VectorConfig<TTypes>;
  private openapiConfig: NormalizedOpenAPIConfig;
  private openapi: OpenAPIEndpoints;
  private corsHandler: {
    preflight: (request: Request) => Response;
    corsify: (response: Response, request: Request) => Response;
  } | null = null;
  private corsHeadersEntries: [string, string][] | null = null;
  private cachedCorsState: CorsRuntimeState = { entries: null, handler: null };
  private nativeRoutesReloadScheduled = false;
  private unsubscribeRoutesChanged: (() => void) | null = null;

  constructor(router: VectorRouter<TTypes>, config: VectorConfig<TTypes>) {
    this.router = router;
    this.config = config;
    this.openapi = new OpenAPIEndpoints(config.openapi, config.development, router as unknown as OpenAPIRouteSource);
    this.openapiConfig = this.openapi.config;

    if (this.openapiConfig.enabled && !resolveDevelopmentMode(config.development)) {
      logger.warn(`[vector] OpenAPI is enabled outside development; ${this.openapiConfig.path} is public`);
    }

    if (config.cors) {
      const opts = normalizeCorsOptions(config.cors);
      const { preflight, corsify } = cors(opts);
      this.corsHandler = { preflight, corsify };

      // Pre-build static CORS headers when origin does not require per-request reflection.
      this.corsHeadersEntries = buildStaticCorsEntries(opts);

      // Pass CORS behavior to router so matched routes also receive CORS headers.
      this.router.setCorsHeaders(this.corsHeadersEntries);
      this.router.setCorsHandler(this.corsHeadersEntries ? null : this.corsHandler.corsify);
    } else {
      // Clear any stale CORS state left on a reused router instance.
      this.router.setCorsHeaders(null);
      this.router.setCorsHandler(null);
    }
    this.cachedCorsState = { entries: this.corsHeadersEntries, handler: this.corsHandler?.corsify ?? null };
  }

  setCheckpointGateway(gateway: CheckpointGatewayLike | null): void {
    this.router.setCheckpointGateway(gateway);
  }

  /**
   * A CORS preflight is an `OPTIONS` request carrying BOTH `Origin` and
   * `Access-Control-Request-Method`. Any other `OPTIONS` is a normal request the
   * router answers with `204 + Allow` (known path) or `404` (unknown path).
   */
  private isCorsPreflightRequest(request: Request): boolean {
    return (
      request.method === 'OPTIONS' &&
      request.headers.has('origin') &&
      request.headers.has('access-control-request-method')
    );
  }

  private get corsState(): CorsRuntimeState {
    return this.cachedCorsState;
  }

  private applyCors(response: Response, request?: Request): Response {
    return applyCors(response, request, this.corsState);
  }

  private applyCorsSafe(response: Response, request?: Request): Response {
    try {
      return this.applyCors(response, request);
    } catch (corsError) {
      logger.error('CORS error:', corsError);
      return response;
    }
  }

  private tryHandleOpenAPIRequest(request: Request, pathname?: string): Response | null {
    return this.openapi.tryHandleOpenAPIRequest(request, pathname);
  }

  private validateOpenAPIAtStartup(): void {
    this.openapi.validateAtStartup();
  }

  async start(): Promise<Server<undefined>> {
    const port = resolveServerPort(this.config.port);
    const hostname = this.config.hostname || 'localhost';

    this.validateOpenAPIAtStartup();

    const appFetch = async (request: Request, server?: Server<undefined>): Promise<Response> => {
      try {
        // Handle CORS preflight for any path (only true preflights; bare OPTIONS goes to the router)
        if (this.corsHandler && this.isCorsPreflightRequest(request)) {
          return this.corsHandler.preflight(request);
        }

        // VEC-16: parse the URL once per fall-through request and share it with OpenAPI
        // routing and the JS router (which passes it on to the wrapped handler and cache key).
        let routing: RequestRoutingInfo | undefined;
        try {
          const url = parseUrl(request.url);
          routing = { pathname: url.pathname, search: url.search };
        } catch {
          // Malformed URL: skip OpenAPI matching and let `router.handle()` return its 400.
          routing = undefined;
        }

        // Handle built-in docs endpoints for requests that fell through the Bun route table.
        if (routing) {
          const openapiResponse = this.tryHandleOpenAPIRequest(request, routing.pathname);
          if (openapiResponse) {
            return this.applyCors(openapiResponse, request);
          }
        }

        // Route through Vector router (includes middleware/auth/validation + CORS).
        return await this.router.handle(request, routing, server);
      } catch (error) {
        logger.error('Server error:', error);
        return this.applyCorsSafe(new Response('Internal Server Error', { status: 500 }), request);
      }
    };

    const errorHandler = (error: Error): Response => {
      logger.error('[ERROR] Server error:', error);
      return this.applyCorsSafe(new Response('Internal Server Error', { status: 500 }));
    };

    try {
      const options: BunServeOptions = {
        port,
        hostname,
        reusePort: this.config.reusePort === true,
        // Bun matches these natively; everything else falls through to appFetch and the JS router.
        routes: this.buildNativeRoutes(appFetch),
        fetch: appFetch,
        idleTimeout: this.config.idleTimeout ?? 60,
        maxRequestBodySize: this.resolveMaxRequestBodySize(),
        error: errorHandler,
      };
      this.server = Bun.serve(options);

      if (!this.server || !this.server.port) {
        throw new Error(`Failed to start server on ${hostname}:${port} - server object is invalid`);
      }

      // Routes added or cleared after startup must reach Bun's native table too, or a stale native
      // route could shadow a newer, more specific one.
      this.unsubscribeRoutesChanged = this.router.onRoutesChanged(() => {
        // Drop the cached document, serialized JSON and docs HTML synchronously so the next
        // request regenerates them from the current route table, even if a reload is coalesced.
        this.openapi.invalidateOpenAPICaches();

        // Built-in paths keep precedence at runtime; late conflicts are reported, not thrown.
        const conflicts = this.openapi.findReservedOpenAPIPathConflicts();
        if (conflicts.length > 0) {
          logger.error(this.openapi.formatReservedOpenAPIPathConflictMessage(conflicts));
        }

        if (this.nativeRoutesReloadScheduled) {
          return;
        }
        this.nativeRoutesReloadScheduled = true;
        queueMicrotask(() => {
          this.nativeRoutesReloadScheduled = false;
          this.server?.reload({
            routes: this.buildNativeRoutes(appFetch),
            fetch: appFetch,
            error: errorHandler,
          });
        });
      });

      return this.server;
    } catch (error) {
      const startupError = error as ServerStartupError;
      if (startupError.code === 'EADDRINUSE' || startupError.message?.includes('address already in use')) {
        startupError.message = `Port ${port} is already in use`;
        startupError.port = port;
      } else if (startupError.code === 'EACCES' || startupError.message?.includes('permission denied')) {
        startupError.message = `Permission denied to bind to port ${port}`;
        startupError.port = port;
      } else if (startupError.message?.includes('EADDRNOTAVAIL')) {
        startupError.message = `Cannot bind to hostname ${hostname}`;
        startupError.hostname = hostname;
      }

      throw startupError;
    }
  }

  private resolveMaxRequestBodySize(): number | undefined {
    return resolveMaxRequestBodySize(this.config.maxRequestBodySize);
  }

  private createNativeOpenAPIHandler(
    path: string,
    appFetch: (request: Request, server?: Server<undefined>) => Promise<Response>
  ): (request: Request, server?: Server<undefined>) => Response | Promise<Response> {
    return (request: Request, server?: Server<undefined>) => {
      try {
        const response = this.openapi.handleReservedPath(path, request);
        if (response) {
          return this.applyCors(response, request);
        }
        return appFetch(request, server);
      } catch (error) {
        logger.error('Server error:', error);
        return this.applyCorsSafe(new Response('Internal Server Error', { status: 500 }), request);
      }
    };
  }

  private buildNativeRoutes(
    appFetch: (request: Request, server?: Server<undefined>) => Promise<Response>
  ): BunNativeRouteTable {
    const routes = this.router.getNativeRoutes({ corsEnabled: this.corsHandler !== null });
    // The built-in OpenAPI endpoints answer GET/HEAD before any user route, as they do in appFetch.
    // Binding them directly to `handleReservedPath` avoids `appFetch` URL parsing on every hit while
    // leaving unmatched methods (such as OPTIONS CORS preflight) to fall through to `appFetch`.
    for (const path of this.openapi.getReservedOpenAPIPaths()) {
      const handler = this.createNativeOpenAPIHandler(path, appFetch);
      routes[path] = { GET: handler, HEAD: handler };
    }
    return routes;
  }

  /**
   * Stop accepting connections. The promise resolves once in-flight requests have drained; with
   * `forceAfterMs`, the connections still open after that long (an unfinished stream, say) are closed.
   */
  stop(forceAfterMs?: number): Promise<void> | void {
    this.unsubscribeRoutesChanged?.();
    this.unsubscribeRoutesChanged = null;
    this.nativeRoutesReloadScheduled = false;
    if (this.server) {
      const server = this.server;
      // `Bun.serve().stop()` resolves once in-flight requests have drained;
      // return the promise so `Vector.shutdown()` can await it before hooks.
      const drain = server.stop();
      this.server = null;
      this.openapi.invalidateOpenAPICaches();
      logger.debug('Server stopped');
      if (forceAfterMs === undefined) {
        return drain;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const forced = new Promise<void>((resolve) => {
        timer = setTimeout(() => resolve(server.stop(true)), forceAfterMs);
      });
      return Promise.race([drain, forced]).finally(() => clearTimeout(timer));
    }
    return undefined;
  }

  getServer(): Server<undefined> | null {
    return this.server;
  }

  getPort(): number {
    return this.server?.port ?? resolveServerPort(this.config.port);
  }

  getHostname(): string {
    return this.server?.hostname || this.config.hostname || 'localhost';
  }

  getUrl(): string {
    const port = this.getPort();
    const hostname = this.getHostname();
    return `http://${hostname}:${port}`;
  }
}
