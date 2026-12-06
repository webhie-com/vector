export interface CorsConfig {
  origin: string | string[] | ((origin: string) => boolean);
  credentials: boolean;
  allowHeaders: string;
  allowMethods: string;
  exposeHeaders: string;
  maxAge: number;
}

function getAllowedOrigin(
  origin: string | undefined,
  config: CorsConfig,
  originSet: ReadonlySet<string> | null
): string | null {
  if (!origin) {
    if (typeof config.origin === 'string' && config.origin.length > 0) {
      return config.origin;
    }
    return null;
  }

  if (typeof config.origin === 'string') {
    if (config.origin === '*') {
      return '*';
    }
    if (config.origin.length === 0) {
      return null;
    }
    return config.origin === origin ? origin : null;
  }
  if (originSet !== null) {
    return originSet.has(origin) ? origin : null;
  }
  if (typeof config.origin === 'function') {
    return config.origin(origin) ? origin : null;
  }
  return null;
}

function shouldVaryByOrigin(config: CorsConfig): boolean {
  return config.origin !== '*';
}

function buildCorsHeaders(origin: string | null, config: CorsConfig, varyByOrigin: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  if (origin) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-methods'] = config.allowMethods;
    headers['access-control-allow-headers'] = config.allowHeaders;
    headers['access-control-expose-headers'] = config.exposeHeaders;
    headers['access-control-max-age'] = String(config.maxAge);
    if (config.credentials) {
      headers['access-control-allow-credentials'] = 'true';
    }
  }
  if (varyByOrigin) {
    headers.vary = 'Origin';
  }
  return headers;
}

export function mergeVary(existing: string | null, nextValue: string): string {
  if (!existing) return nextValue;
  const parts = existing
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  const lower = parts.map((v) => v.toLowerCase());
  if (!lower.includes(nextValue.toLowerCase())) {
    parts.push(nextValue);
  }
  return parts.join(', ');
}

/**
 * Mutates `response.headers` in place when mutable, or clones the `Response` with a
 * fresh mutable `Headers` copy when the response carries immutable headers (e.g. from
 * `fetch()` or `Response.redirect()`).
 */
export function withMutableHeaders(response: Response, mutate: (headers: Headers) => void): Response {
  try {
    mutate(response.headers);
    return response;
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
    const headers = new Headers(response.headers);
    mutate(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

export function cors(config: CorsConfig) {
  // Everything except the allowed origin and Vary is the same for every response.
  const staticHeaderEntries = Object.entries(buildCorsHeaders('*', config, false)).filter(
    ([name]) => name !== 'access-control-allow-origin'
  );
  const varyByOriginConfig = shouldVaryByOrigin(config);
  const originSet = Array.isArray(config.origin) ? new Set(config.origin) : null;

  return {
    preflight(request: Request): Response {
      const origin = request.headers.get('origin') ?? undefined;
      const allowed = getAllowedOrigin(origin, config, originSet);
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(allowed, config, varyByOriginConfig),
      });
    },
    corsify(response: Response, request: Request): Response {
      const origin = request.headers.get('origin') ?? undefined;
      const allowed = getAllowedOrigin(origin, config, originSet);
      if (!allowed && !varyByOriginConfig) {
        return response;
      }
      return withMutableHeaders(response, (headers) => {
        if (allowed) {
          headers.set('access-control-allow-origin', allowed);
          for (const [name, value] of staticHeaderEntries) {
            headers.set(name, value);
          }
        }
        if (varyByOriginConfig) {
          headers.set('vary', mergeVary(headers.get('vary'), 'Origin'));
        }
      });
    },
  };
}
