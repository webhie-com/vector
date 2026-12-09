import { CONTENT_TYPES, HTTP_STATUS } from './constants';
import {
  type CacheOptions,
  type DefaultVectorTypes,
  type GetMetadataType,
  type InferRouteInputFromSchemaDefinition,
  isRouteGroup,
  ROUTE_GROUP_KIND,
  type RouteAuthOption,
  type RouteGroupDefinition,
  type RouteSchemaDefinition,
  routeGroup,
  type VectorContext,
  type VectorTypes,
} from './types';

export { isRouteGroup, ROUTE_GROUP_KIND, routeGroup };
export type { RouteGroupDefinition };

export interface ExtendedApiOptions<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TSchemaDef extends RouteSchemaDefinition | undefined = RouteSchemaDefinition | undefined,
> extends ApiOptions<TTypes, TSchemaDef> {
  method: string;
  path: string;
}

export interface RouteDefinition<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TValidatedInput = undefined,
  TSchemaDef extends RouteSchemaDefinition | undefined = RouteSchemaDefinition | undefined,
> {
  entry: { method: string; path: string };
  options: ExtendedApiOptions<TTypes, TSchemaDef>;
  handler: (ctx: VectorContext<TTypes, TValidatedInput>) => Promise<unknown> | unknown;
}

export function route<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TSchemaDef extends RouteSchemaDefinition | undefined = RouteSchemaDefinition | undefined,
>(
  options: ExtendedApiOptions<TTypes, TSchemaDef>,
  fn: (ctx: VectorContext<TTypes, InferRouteInputFromSchemaDefinition<TSchemaDef>>) => Promise<unknown> | unknown
): RouteDefinition<TTypes, InferRouteInputFromSchemaDefinition<TSchemaDef>, TSchemaDef> {
  return {
    entry: {
      method: options.method.toUpperCase(),
      path: options.path,
    },
    options,
    handler: fn,
  };
}

export function depRoute<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TSchemaDef extends RouteSchemaDefinition | undefined = RouteSchemaDefinition | undefined,
>(
  options: ExtendedApiOptions<TTypes, TSchemaDef>,
  fn: (ctx: VectorContext<TTypes, InferRouteInputFromSchemaDefinition<TSchemaDef>>) => Promise<unknown> | unknown
): RouteDefinition<TTypes, InferRouteInputFromSchemaDefinition<TSchemaDef>, TSchemaDef> {
  return route<TTypes, TSchemaDef>(
    {
      ...options,
      deprecated: true,
    },
    fn
  );
}

function stringifyData(data: unknown): string {
  const val = data ?? null;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(val);
  } catch (e) {
    if (e instanceof TypeError && /\bbigint\b/i.test(e.message)) {
      serialized = JSON.stringify(val, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
    } else {
      throw e;
    }
  }
  return serialized ?? 'null';
}

export type ResponseCookieSameSite = 'Strict' | 'Lax' | 'None';
export type ResponseCookiePriority = 'Low' | 'Medium' | 'High';

export interface ResponseCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  maxAge?: number;
  expires?: Date | string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: ResponseCookieSameSite;
  partitioned?: boolean;
  priority?: ResponseCookiePriority;
}

export type ResponseCookieInput = ResponseCookie | string;
export type ResponseHeadersInit = Headers | Array<[string, string]> | Record<string, string>;

export interface CreateResponseOptions {
  contentType?: string;
  headers?: ResponseHeadersInit;
  cookies?: ResponseCookieInput[];
  statusText?: string;
}

const JSON_STRUCTURED_SUFFIX_RE = /^[^/\s]+\/[^/\s]+\+json$/;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const JSON_CONTENT_TYPE_HEADERS = { 'content-type': CONTENT_TYPES.JSON } as const;
const JSON_OK_RESPONSE_INIT: ResponseInit = {
  status: HTTP_STATUS.OK,
  headers: JSON_CONTENT_TYPE_HEADERS,
};

function normalizeContentType(contentType: string | undefined): string | undefined {
  if (contentType === undefined) {
    return undefined;
  }
  return contentType.trim().length > 0 ? contentType : undefined;
}

function isJsonContentType(contentType: string): boolean {
  const mimeType = (contentType.split(';', 1)[0] ?? contentType).trim().toLowerCase();
  return mimeType === CONTENT_TYPES.JSON || JSON_STRUCTURED_SUFFIX_RE.test(mimeType);
}

/** Object bodies that `new Response()` can serialize without a `"[object Object]"` coercion. */
function isBodyInitObject(data: unknown): boolean {
  return (
    data instanceof Response ||
    data instanceof Blob ||
    data instanceof ArrayBuffer ||
    ArrayBuffer.isView(data) ||
    data instanceof FormData ||
    data instanceof URLSearchParams ||
    data instanceof ReadableStream
  );
}

/**
 * Guards non-JSON response bodies: a plain object under a content type like `text/plain`
 * would be coerced to the string `"[object Object]"`, so throw a clear `TypeError` instead.
 * JSON content types serialize objects normally and are never rejected.
 */
export function assertSerializableBody(data: unknown, reason: string, contentType?: string): void {
  if (contentType !== undefined && isJsonContentType(contentType)) {
    return;
  }
  if (data === null || data === undefined || typeof data !== 'object' || isBodyInitObject(data)) {
    return;
  }
  throw new TypeError(`${reason} received a plain object; return a string, Response, or binary body instead`);
}

// RFC 6265 token grammar for cookie names.
const COOKIE_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// RFC 6265 cookie-octet: %x21 / %x23-2B / %x2D-3A / %x3C-5B / %x5D-7E
// Rejects CTLs, whitespace, '"', ',', ';', '\', DEL (0x7F), and any non-ASCII (>= 0x80).
// eslint-disable-next-line no-control-regex -- the CTL range is the point of this validation.
const INVALID_COOKIE_VALUE_CHAR_RE = /[^\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]/;
// Cookie attribute values end at ';' or a CTL in the Set-Cookie header.
// eslint-disable-next-line no-control-regex -- the CTL range is the point of this validation.
const INVALID_COOKIE_ATTRIBUTE_CHAR_RE = /[\x00-\x1F\x7F;]/;

const COOKIE_SAME_SITE_VALUES = new Map<string, ResponseCookieSameSite>([
  ['strict', 'Strict'],
  ['lax', 'Lax'],
  ['none', 'None'],
]);

const COOKIE_PRIORITY_VALUES = new Map<string, ResponseCookiePriority>([
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
]);

let noneSecureWarningLogged = false;

/**
 * Serializes a cookie object into a `Set-Cookie` header value. Raw string cookies are
 * passed through untouched; object cookies are validated so attacker-shaped values cannot
 * inject extra attributes (`value = 'x; Domain=.evil.com'` throws instead of shipping it).
 */
function serializeCookie(cookie: ResponseCookie): string {
  const name = cookie.name;
  if (typeof name !== 'string' || !COOKIE_NAME_TOKEN_RE.test(name)) {
    throw new TypeError(`Invalid cookie name "${name}"`);
  }

  const value = cookie.value;
  if (typeof value !== 'string' || INVALID_COOKIE_VALUE_CHAR_RE.test(value)) {
    throw new TypeError(`Invalid cookie value for "${name}"`);
  }

  if (cookie.domain !== undefined && INVALID_COOKIE_ATTRIBUTE_CHAR_RE.test(cookie.domain)) {
    throw new TypeError(`Invalid cookie domain for "${name}"`);
  }

  if (cookie.path !== undefined && INVALID_COOKIE_ATTRIBUTE_CHAR_RE.test(cookie.path)) {
    throw new TypeError(`Invalid cookie path for "${name}"`);
  }

  let normalizedSameSite: ResponseCookieSameSite | undefined;
  if (cookie.sameSite !== undefined) {
    if (typeof cookie.sameSite !== 'string') {
      throw new TypeError(`Invalid cookie sameSite for "${name}"`);
    }
    normalizedSameSite = COOKIE_SAME_SITE_VALUES.get(cookie.sameSite.toLowerCase());
    if (!normalizedSameSite) {
      throw new TypeError(`Invalid cookie sameSite for "${name}"`);
    }
  }

  let normalizedPriority: ResponseCookiePriority | undefined;
  if (cookie.priority !== undefined) {
    if (typeof cookie.priority !== 'string') {
      throw new TypeError(`Invalid cookie priority for "${name}"`);
    }
    normalizedPriority = COOKIE_PRIORITY_VALUES.get(cookie.priority.toLowerCase());
    if (!normalizedPriority) {
      throw new TypeError(`Invalid cookie priority for "${name}"`);
    }
  }

  const segments = [`${name}=${value}`];

  if (cookie.maxAge !== undefined) {
    // A safe integer always prints in plain decimal; from 1e21 up String() uses an exponent (VEC-123).
    if (!Number.isSafeInteger(cookie.maxAge)) {
      throw new TypeError(
        `Invalid cookie maxAge for "${name}": ${String(cookie.maxAge)}. It must be a whole number of seconds (a safe integer).`
      );
    }
    segments.push(`Max-Age=${cookie.maxAge}`);
  }

  if (cookie.domain) {
    segments.push(`Domain=${cookie.domain}`);
  }

  if (cookie.path) {
    segments.push(`Path=${cookie.path}`);
  }

  if (cookie.expires !== undefined) {
    const expiresAt = cookie.expires instanceof Date ? cookie.expires : new Date(cookie.expires);
    if (!Number.isNaN(expiresAt.getTime())) {
      segments.push(`Expires=${expiresAt.toUTCString()}`);
    }
  }

  if (cookie.httpOnly) {
    segments.push('HttpOnly');
  }

  // Browsers reject SameSite=None or Partitioned cookies without Secure, so add it automatically.
  if (normalizedSameSite === 'None' && cookie.secure !== true) {
    if (!noneSecureWarningLogged) {
      noneSecureWarningLogged = true;
      console.warn(
        `[vector] SameSite=None cookie "${name}" was set without secure: the Secure attribute is added automatically.`
      );
    }
    segments.push('Secure');
  } else if (cookie.secure || cookie.partitioned) {
    segments.push('Secure');
  }

  if (normalizedSameSite) {
    segments.push(`SameSite=${normalizedSameSite}`);
  }

  if (cookie.partitioned) {
    segments.push('Partitioned');
  }

  if (normalizedPriority) {
    segments.push(`Priority=${normalizedPriority}`);
  }

  return segments.join('; ');
}

function appendSetCookieHeaders(headers: Headers, cookies?: ResponseCookieInput[]): void {
  if (!cookies || cookies.length === 0) {
    return;
  }

  for (const cookie of cookies) {
    headers.append('set-cookie', typeof cookie === 'string' ? cookie : serializeCookie(cookie));
  }
}

const ApiResponse = {
  success: <T>(data: T, contentType?: string) => {
    const effective = normalizeContentType(contentType) ?? CONTENT_TYPES.JSON;
    assertSerializableBody(data, `A response with content type "${effective}"`, effective);
    return createResponse(HTTP_STATUS.OK, data, contentType);
  },
  created: <T>(data: T, contentType?: string) => {
    const effective = normalizeContentType(contentType) ?? CONTENT_TYPES.JSON;
    assertSerializableBody(data, `A response with content type "${effective}"`, effective);
    return createResponse(HTTP_STATUS.CREATED, data, contentType);
  },
};

function normalizeErrorStatusCode(code: unknown): number {
  return typeof code === 'number' && Number.isInteger(code) && code >= 200 && code <= 599
    ? code
    : HTTP_STATUS.INTERNAL_SERVER_ERROR;
}

function createErrorResponse(code: number, message: string, contentType?: string): Response {
  const statusCode = normalizeErrorStatusCode(code);
  const errorBody = {
    error: true,
    message,
    statusCode,
    timestamp: new Date().toISOString(),
  };

  // JSON-serialize only for non-JSON content types so the standard error body survives
  // a header like `text/plain` without `[object Object]` (JSON path stringifies normally).
  const effective = normalizeContentType(contentType) ?? CONTENT_TYPES.JSON;
  return createResponse(statusCode, isJsonContentType(effective) ? errorBody : stringifyData(errorBody), contentType);
}

export const APIError = {
  // 4xx Client Errors
  badRequest: (msg = 'Bad Request', contentType?: string) =>
    createErrorResponse(HTTP_STATUS.BAD_REQUEST, msg, contentType),

  unauthorized: (msg = 'Unauthorized', contentType?: string) =>
    createErrorResponse(HTTP_STATUS.UNAUTHORIZED, msg, contentType),

  paymentRequired: (msg = 'Payment Required', contentType?: string) => createErrorResponse(402, msg, contentType),

  forbidden: (msg = 'Forbidden', contentType?: string) => createErrorResponse(HTTP_STATUS.FORBIDDEN, msg, contentType),

  notFound: (msg = 'Not Found', contentType?: string) => createErrorResponse(HTTP_STATUS.NOT_FOUND, msg, contentType),

  methodNotAllowed: (msg = 'Method Not Allowed', contentType?: string) => createErrorResponse(405, msg, contentType),

  notAcceptable: (msg = 'Not Acceptable', contentType?: string) => createErrorResponse(406, msg, contentType),

  requestTimeout: (msg = 'Request Timeout', contentType?: string) => createErrorResponse(408, msg, contentType),

  conflict: (msg = 'Conflict', contentType?: string) => createErrorResponse(HTTP_STATUS.CONFLICT, msg, contentType),

  gone: (msg = 'Gone', contentType?: string) => createErrorResponse(410, msg, contentType),

  lengthRequired: (msg = 'Length Required', contentType?: string) => createErrorResponse(411, msg, contentType),

  preconditionFailed: (msg = 'Precondition Failed', contentType?: string) => createErrorResponse(412, msg, contentType),

  payloadTooLarge: (msg = 'Payload Too Large', contentType?: string) => createErrorResponse(413, msg, contentType),

  uriTooLong: (msg = 'URI Too Long', contentType?: string) => createErrorResponse(414, msg, contentType),

  unsupportedMediaType: (msg = 'Unsupported Media Type', contentType?: string) =>
    createErrorResponse(415, msg, contentType),

  rangeNotSatisfiable: (msg = 'Range Not Satisfiable', contentType?: string) =>
    createErrorResponse(416, msg, contentType),

  expectationFailed: (msg = 'Expectation Failed', contentType?: string) => createErrorResponse(417, msg, contentType),

  imATeapot: (msg = "I'm a teapot", contentType?: string) => createErrorResponse(418, msg, contentType),

  misdirectedRequest: (msg = 'Misdirected Request', contentType?: string) => createErrorResponse(421, msg, contentType),

  unprocessableEntity: (msg = 'Unprocessable Entity', contentType?: string) =>
    createErrorResponse(HTTP_STATUS.UNPROCESSABLE_ENTITY, msg, contentType),

  locked: (msg = 'Locked', contentType?: string) => createErrorResponse(423, msg, contentType),

  failedDependency: (msg = 'Failed Dependency', contentType?: string) => createErrorResponse(424, msg, contentType),

  tooEarly: (msg = 'Too Early', contentType?: string) => createErrorResponse(425, msg, contentType),

  upgradeRequired: (msg = 'Upgrade Required', contentType?: string) => createErrorResponse(426, msg, contentType),

  preconditionRequired: (msg = 'Precondition Required', contentType?: string) =>
    createErrorResponse(428, msg, contentType),

  tooManyRequests: (msg = 'Too Many Requests', contentType?: string) => createErrorResponse(429, msg, contentType),

  requestHeaderFieldsTooLarge: (msg = 'Request Header Fields Too Large', contentType?: string) =>
    createErrorResponse(431, msg, contentType),

  unavailableForLegalReasons: (msg = 'Unavailable For Legal Reasons', contentType?: string) =>
    createErrorResponse(451, msg, contentType),

  // 5xx Server Errors
  internalServerError: (msg = 'Internal Server Error', contentType?: string) =>
    createErrorResponse(HTTP_STATUS.INTERNAL_SERVER_ERROR, msg, contentType),

  notImplemented: (msg = 'Not Implemented', contentType?: string) => createErrorResponse(501, msg, contentType),

  badGateway: (msg = 'Bad Gateway', contentType?: string) => createErrorResponse(502, msg, contentType),

  serviceUnavailable: (msg = 'Service Unavailable', contentType?: string) => createErrorResponse(503, msg, contentType),

  gatewayTimeout: (msg = 'Gateway Timeout', contentType?: string) => createErrorResponse(504, msg, contentType),

  httpVersionNotSupported: (msg = 'HTTP Version Not Supported', contentType?: string) =>
    createErrorResponse(505, msg, contentType),

  variantAlsoNegotiates: (msg = 'Variant Also Negotiates', contentType?: string) =>
    createErrorResponse(506, msg, contentType),

  insufficientStorage: (msg = 'Insufficient Storage', contentType?: string) =>
    createErrorResponse(507, msg, contentType),

  loopDetected: (msg = 'Loop Detected', contentType?: string) => createErrorResponse(508, msg, contentType),

  notExtended: (msg = 'Not Extended', contentType?: string) => createErrorResponse(510, msg, contentType),

  networkAuthenticationRequired: (msg = 'Network Authentication Required', contentType?: string) =>
    createErrorResponse(511, msg, contentType),

  // Aliases for common use cases
  invalidArgument: (msg = 'Invalid Argument', contentType?: string) =>
    createErrorResponse(HTTP_STATUS.UNPROCESSABLE_ENTITY, msg, contentType),

  rateLimitExceeded: (msg = 'Rate Limit Exceeded', contentType?: string) => createErrorResponse(429, msg, contentType),

  maintenance: (msg = 'Service Under Maintenance', contentType?: string) => createErrorResponse(503, msg, contentType),

  // Helper to create custom error with any status code
  custom: (statusCode: number, msg: string, contentType?: string) => createErrorResponse(statusCode, msg, contentType),
};

export function createResponse(
  statusCode: number,
  data?: unknown,
  optionsOrContentType?: string | CreateResponseOptions
): Response {
  const isNullBodyStatus = NULL_BODY_STATUSES.has(statusCode);

  // Common case (the router's): undefined or only a content type, so no Headers object or cookies to merge.
  if (optionsOrContentType === undefined || typeof optionsOrContentType === 'string') {
    const explicitContentType = normalizeContentType(optionsOrContentType);
    if (isNullBodyStatus) {
      return new Response(null, {
        status: statusCode,
        headers: explicitContentType ? { 'content-type': explicitContentType } : undefined,
      });
    }
    const contentType = explicitContentType ?? CONTENT_TYPES.JSON;
    if (
      contentType === CONTENT_TYPES.JSON &&
      !(typeof data === 'object' && data !== null && typeof (data as { toJSON?: unknown }).toJSON === 'function')
    ) {
      try {
        return Response.json(
          data ?? null,
          statusCode === HTTP_STATUS.OK
            ? JSON_OK_RESPONSE_INIT
            : { status: statusCode, headers: JSON_CONTENT_TYPE_HEADERS }
        );
      } catch (error) {
        if (!(error instanceof TypeError)) {
          throw error;
        }
        return new Response(stringifyData(data), {
          status: statusCode,
          headers: JSON_CONTENT_TYPE_HEADERS,
        });
      }
    }
    const body = isJsonContentType(contentType) ? stringifyData(data) : data;
    return new Response(body as ConstructorParameters<typeof Response>[0], {
      status: statusCode,
      headers: { 'content-type': contentType },
    });
  }

  const options = optionsOrContentType ?? {};

  const headers = new Headers(options.headers);
  const explicitContentType = normalizeContentType(options.contentType);

  if (isNullBodyStatus) {
    if (explicitContentType) {
      headers.set('content-type', explicitContentType);
    }
    appendSetCookieHeaders(headers, options.cookies);
    return new Response(null, {
      status: statusCode,
      statusText: options.statusText,
      headers,
    });
  }

  const headerContentType = normalizeContentType(headers.get('content-type') ?? undefined);
  const contentType = explicitContentType ?? headerContentType ?? CONTENT_TYPES.JSON;

  if (explicitContentType || !headerContentType) {
    headers.set('content-type', contentType);
  }

  appendSetCookieHeaders(headers, options.cookies);

  const body = isJsonContentType(contentType) ? stringifyData(data) : data;

  return new Response(body as ConstructorParameters<typeof Response>[0], {
    status: statusCode,
    statusText: options.statusText,
    headers,
  });
}

export interface ApiOptions<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TSchemaDef extends RouteSchemaDefinition | undefined = RouteSchemaDefinition | undefined,
> {
  auth?: RouteAuthOption;
  expose?: boolean;
  openapi?: boolean; // set `false` to omit from the OpenAPI document and docs UI; still served
  deprecated?: boolean;
  rawRequest?: boolean;
  validate?: boolean;
  rawResponse?: boolean;
  cache?: CacheOptions<TTypes> | number | null;
  responseContentType?: string;
  bodyLimit?: number;
  metadata?: GetMetadataType<TTypes>;
  schema?: TSchemaDef;
}

export default ApiResponse;
