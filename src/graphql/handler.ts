import type {
  DocumentNode,
  ExecutionResult,
  GraphQLError,
  GraphQLFormattedError,
  OperationDefinitionNode,
  ValidationRule,
} from 'graphql';
import { isVectorError } from '../errors';
import type { DefaultVectorTypes, VectorContext, VectorTypes } from '../types';
import { buildGraphQLResolverContext, resolveSchemaLoaderDefs } from './context';
import { resolveDevFlag, resolveMaskErrors } from './env';
import { maskedInputCoercionMessage, stripStackFromExtensions, toGraphQLError } from './errors';
import {
  type CompiledOperationPlan,
  compileOperationPlan,
  createAbortedExecutionError,
  executeCompiledPlan,
  isAbortedExecutionError,
  racePromiseWithAbortSignal,
} from './executor';
import { LruCache } from './lru';
import { type GraphQLPeerModule, requireGraphqlPeer } from './require-peer';
import {
  analyzeDocumentLimits,
  analyzeOperationCost,
  assertValidCostOverrides,
  createNoIntrospectionRule,
  resolveGraphQLLimits,
} from './rules';
import type { GraphQLHandlerContext, GraphQLHandlerOptions, GraphQLRequestHandler } from './types';

const MEDIA_TYPE_GRAPHQL_RESPONSE = 'application/graphql-response+json';
const MEDIA_TYPE_JSON = 'application/json';
const CONTENT_TYPE_GRAPHQL_RESPONSE = 'application/graphql-response+json; charset=utf-8';
const CONTENT_TYPE_JSON = 'application/json; charset=utf-8';

const RESPONSE_200_JSON: ResponseInit = Object.freeze({
  status: 200,
  headers: Object.freeze({
    'content-type': CONTENT_TYPE_JSON,
    'x-content-type-options': 'nosniff',
  }),
});
const RESPONSE_200_JSON_VARY: ResponseInit = Object.freeze({
  status: 200,
  headers: Object.freeze({
    'content-type': CONTENT_TYPE_JSON,
    'x-content-type-options': 'nosniff',
    vary: 'Accept',
  }),
});
const RESPONSE_200_GQL: ResponseInit = Object.freeze({
  status: 200,
  headers: Object.freeze({
    'content-type': CONTENT_TYPE_GRAPHQL_RESPONSE,
    'x-content-type-options': 'nosniff',
  }),
});
const RESPONSE_200_GQL_VARY: ResponseInit = Object.freeze({
  status: 200,
  headers: Object.freeze({
    'content-type': CONTENT_TYPE_GRAPHQL_RESPONSE,
    'x-content-type-options': 'nosniff',
    vary: 'Accept',
  }),
});

const DEFAULT_DOCUMENT_CACHE_SIZE = 1000;
/**
 * Weight a document cache keeps per document it holds (VEC-121, VEC-140). A cached document weighs
 * its parse tokens, plus the compile steps of its plans (`MAX_PLAN_COMPILE_STEPS` in executor.ts),
 * plus one per `QUERY_CHARACTERS_PER_WEIGHT` characters of its text; past the total, the cache
 * drops its least recently used documents. A token or step keeps up to 450 to 500 bytes of syntax
 * tree or plan. `tokenCount` leaves out comments, which stay linked in the token list every node's
 * location keeps, and a string token built from escapes is a rope: both keep 30 to 40 bytes per
 * character, hence the text term. The default 1000-document cache measured at most 0.33 GB with
 * graphql 17 and 0.37 GB with graphql 16, whatever its documents (one-token fields, comment or
 * escape padding to the 32 KB cache limit). Ordinary documents weigh tens to hundreds.
 */
const CACHED_WEIGHT_PER_DOCUMENT = 1000;
const QUERY_CHARACTERS_PER_WEIGHT = 8;
const DEFAULT_ERROR_CACHE_SIZE = 128;
const DEFAULT_MAX_CACHE_QUERY_BYTES = 32_768;
const DEFAULT_MAX_VALIDATION_ERRORS = 100;
/** nginx's "client closed request": the status `CLIENT_CLOSED` gets under `application/graphql-response+json`. */
const CLIENT_CLOSED_STATUS = 499;

const Q_VALUE_REGEX = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;
const TOKEN_LIMIT_ERROR_REGEX = /^Syntax Error: Document contains more tha[nt] \d+ tokens\./;
const SUGGESTION_TEXT_REGEX = / Did you mean [^?]+\?/g;
const EMPTY_GRAPHQL_ERRORS: readonly GraphQLError[] = Object.freeze([]);
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

type NegotiatedMediaType = typeof MEDIA_TYPE_GRAPHQL_RESPONSE | typeof MEDIA_TYPE_JSON;

interface CachedValidDocument {
  readonly document: DocumentNode;
  readonly defaultOperation: OperationDefinitionNode | null;
  readonly operationCount: number;
  readonly operationsByName: Map<string, OperationDefinitionNode>;
  readonly compiledPlans: Map<string, CompiledOperationPlan | null>;
  defaultCompiledPlan: CompiledOperationPlan | null | undefined;
  /** Operation costs that do not depend on the request's variables (VEC-98). */
  readonly costs: Map<OperationDefinitionNode, number>;
}

interface ValidationPipeline {
  readonly rules: readonly ValidationRule[];
  readonly validCache: LruCache<string, CachedValidDocument>;
  readonly errorCache: LruCache<string, readonly GraphQLError[]>;
  readonly introspectionEnabled: boolean;
}

interface ParsedGraphQLParams {
  readonly query: string;
  readonly operationName: string | null | undefined;
  readonly variables: Readonly<Record<string, unknown>> | null | undefined;
  readonly extensions: Readonly<Record<string, unknown>> | null | undefined;
}

type ParseRequestResult =
  | { readonly ok: true; readonly params: ParsedGraphQLParams }
  | { readonly ok: false; readonly status: number; readonly message: string };

interface ActiveAbortContext {
  readonly signal: AbortSignal | undefined;
  readonly cleanup: () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function byteLengthUtf8(value: string | null): number {
  if (value === null || value.length === 0) {
    return 0;
  }
  return Buffer.byteLength(value, 'utf8');
}

function bigIntReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch (error) {
    if (error instanceof TypeError) {
      return JSON.stringify(value, bigIntReplacer);
    }
    throw error;
  }
}

function stripOptionalQuotes(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * RFC 9110 §12.5.1 content negotiation for GraphQL-over-HTTP.
 *
 * Returns `application/graphql-response+json`, `application/json`, or `null` (406).
 */
export function negotiateAcceptMediaType(acceptHeader: string | null): NegotiatedMediaType | null {
  if (acceptHeader === null || acceptHeader === '' || acceptHeader === '*/*' || acceptHeader === MEDIA_TYPE_JSON) {
    return MEDIA_TYPE_JSON;
  }
  if (
    acceptHeader === MEDIA_TYPE_GRAPHQL_RESPONSE ||
    acceptHeader === `${MEDIA_TYPE_GRAPHQL_RESPONSE}, ${MEDIA_TYPE_JSON}`
  ) {
    return MEDIA_TYPE_GRAPHQL_RESPONSE;
  }
  if (acceptHeader.trim() === '') {
    return MEDIA_TYPE_JSON;
  }

  let gqlSpecificity = -1;
  let gqlQ = -1;
  let jsonSpecificity = -1;
  let jsonQ = -1;

  const ranges = acceptHeader.split(',');
  for (let i = 0; i < ranges.length; i += 1) {
    const rawRange = ranges[i];
    if (!rawRange) {
      continue;
    }
    const trimmed = rawRange.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const parts = trimmed.split(';');
    const mediaRange = parts[0]?.trim().toLowerCase() ?? '';
    const slashIndex = mediaRange.indexOf('/');
    if (slashIndex <= 0 || slashIndex === mediaRange.length - 1) {
      continue;
    }
    // Both halves are non-empty: the range is trimmed and the first "/" is neither first nor last.
    const type = mediaRange.slice(0, slashIndex).trim();
    const subtype = mediaRange.slice(slashIndex + 1).trim();

    let q = 1;
    let invalid = false;
    for (let p = 1; p < parts.length; p += 1) {
      const param = parts[p]?.trim() ?? '';
      if (param.length === 0) {
        continue;
      }
      const eqIndex = param.indexOf('=');
      if (eqIndex <= 0) {
        invalid = true;
        break;
      }
      const paramName = param.slice(0, eqIndex).trim().toLowerCase();
      const paramValue = stripOptionalQuotes(param.slice(eqIndex + 1).trim());
      if (paramName === 'q') {
        if (!Q_VALUE_REGEX.test(paramValue)) {
          invalid = true;
          break;
        }
        q = Number(paramValue);
        break;
      }
      if (paramName === 'charset') {
        const lowerCharset = paramValue.toLowerCase();
        if (lowerCharset !== 'utf-8' && lowerCharset !== 'utf8') {
          invalid = true;
          break;
        }
      } else {
        invalid = true;
        break;
      }
    }

    if (invalid) {
      continue;
    }

    let matchesGql = -1;
    let matchesJson = -1;

    if (type === '*' && subtype === '*') {
      matchesGql = 0;
      matchesJson = 0;
    } else if (type === 'application' && subtype === '*') {
      matchesGql = 1;
      matchesJson = 1;
    } else if (type === 'application' && subtype === 'graphql-response+json') {
      matchesGql = 2;
    } else if (type === 'application' && subtype === 'json') {
      matchesJson = 2;
    }

    if (matchesGql >= 0 && (matchesGql > gqlSpecificity || (matchesGql === gqlSpecificity && q > gqlQ))) {
      gqlSpecificity = matchesGql;
      gqlQ = q;
    }
    if (matchesJson >= 0 && (matchesJson > jsonSpecificity || (matchesJson === jsonSpecificity && q > jsonQ))) {
      jsonSpecificity = matchesJson;
      jsonQ = q;
    }
  }

  const gqlAcceptable = gqlQ > 0;
  const jsonAcceptable = jsonQ > 0;

  if (!gqlAcceptable && !jsonAcceptable) {
    return null;
  }
  if (gqlAcceptable && !jsonAcceptable) {
    return MEDIA_TYPE_GRAPHQL_RESPONSE;
  }
  if (!gqlAcceptable && jsonAcceptable) {
    return MEDIA_TYPE_JSON;
  }
  if (gqlQ > jsonQ) {
    return MEDIA_TYPE_GRAPHQL_RESPONSE;
  }
  if (jsonQ > gqlQ) {
    return MEDIA_TYPE_JSON;
  }
  return gqlSpecificity === 2 ? MEDIA_TYPE_GRAPHQL_RESPONSE : MEDIA_TYPE_JSON;
}

function isValidJsonContentType(contentTypeHeader: string | null): boolean {
  if (!contentTypeHeader) {
    return false;
  }
  if (contentTypeHeader === MEDIA_TYPE_JSON || contentTypeHeader === CONTENT_TYPE_JSON) {
    return true;
  }
  const parts = contentTypeHeader.split(';');
  const mediaType = parts[0]?.trim().toLowerCase();
  if (mediaType !== MEDIA_TYPE_JSON) {
    return false;
  }

  for (let i = 1; i < parts.length; i += 1) {
    const param = parts[i]?.trim();
    if (!param) {
      continue;
    }
    const eqIndex = param.indexOf('=');
    if (eqIndex <= 0) {
      return false;
    }
    const name = param.slice(0, eqIndex).trim().toLowerCase();
    const rawValue = stripOptionalQuotes(param.slice(eqIndex + 1).trim());
    if (name === 'charset') {
      const normalized = rawValue.toLowerCase();
      if (normalized !== 'utf-8' && normalized !== 'utf8') {
        return false;
      }
    }
  }

  return true;
}

function validateGraphQLParams(raw: Record<string, unknown>): ParseRequestResult {
  const query = raw.query;
  if (typeof query !== 'string' || query.length === 0) {
    return { ok: false, status: 400, message: 'Missing or invalid "query" parameter' };
  }

  const operationName = raw.operationName;
  if (operationName !== undefined && operationName !== null && typeof operationName !== 'string') {
    return { ok: false, status: 400, message: 'Invalid "operationName" parameter: must be a string or null' };
  }

  const variables = raw.variables;
  if (variables !== undefined && variables !== null && !isPlainObject(variables)) {
    return { ok: false, status: 400, message: 'Invalid "variables" parameter: must be a JSON object or null' };
  }

  const extensions = raw.extensions;
  if (extensions !== undefined && extensions !== null && !isPlainObject(extensions)) {
    return { ok: false, status: 400, message: 'Invalid "extensions" parameter: must be a JSON object or null' };
  }

  return {
    ok: true,
    params: {
      query,
      operationName,
      variables,
      extensions,
    },
  };
}

function concatUint8Arrays(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (chunk) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  return combined;
}

async function parsePostRequest(request: Request, maxBodyBytes: number): Promise<ParseRequestResult> {
  const contentEncoding = request.headers.get('content-encoding');
  if (contentEncoding !== null) {
    const normalizedEncoding = contentEncoding.trim().toLowerCase();
    if (normalizedEncoding.length > 0 && normalizedEncoding !== 'identity') {
      return { ok: false, status: 415, message: `Unsupported Content-Encoding: ${contentEncoding}` };
    }
  }

  if (!isValidJsonContentType(request.headers.get('content-type'))) {
    return {
      ok: false,
      status: 415,
      message: 'Unsupported Media Type: expected application/json with UTF-8 charset',
    };
  }

  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmedLength)) {
      const parsedLength = Number(trimmedLength);
      if (parsedLength > maxBodyBytes) {
        return {
          ok: false,
          status: 413,
          message: `Request body exceeds maximum size of ${maxBodyBytes} bytes`,
        };
      }
    }
  }

  const bodyStream = request.body;
  if (bodyStream === null) {
    return { ok: false, status: 400, message: 'Request body is missing' };
  }

  const reader = bodyStream.getReader();
  let totalBytes = 0;
  let firstChunk: Uint8Array | null = null;
  let chunks: Uint8Array[] | null = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBodyBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          status: 413,
          message: `Request body exceeds maximum size of ${maxBodyBytes} bytes`,
        };
      }
      if (firstChunk === null) {
        firstChunk = value;
      } else if (chunks === null) {
        chunks = [firstChunk, value];
      } else {
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancel.
    }
  }

  if (totalBytes === 0 || firstChunk === null) {
    return { ok: false, status: 400, message: 'Request body is empty' };
  }

  const bytes = chunks === null ? firstChunk : concatUint8Arrays(chunks, totalBytes);

  let rawText: string;
  try {
    rawText = UTF8_DECODER.decode(bytes);
  } catch {
    return { ok: false, status: 400, message: 'Request body contains invalid UTF-8' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, status: 400, message: 'Invalid JSON in request body' };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, status: 400, message: 'Body must be a JSON object (batching disabled)' };
  }

  return validateGraphQLParams(parsed);
}

function parseGetRequest(request: Request, maxBodyBytes: number): ParseRequestResult {
  const url = request.url;
  const queryStart = url.indexOf('?');
  if (queryStart === -1) {
    return { ok: false, status: 400, message: 'Missing or invalid "query" parameter' };
  }
  const hashIndex = url.indexOf('#', queryStart + 1);
  const queryString = hashIndex === -1 ? url.slice(queryStart + 1) : url.slice(queryStart + 1, hashIndex);
  const searchParams = new URLSearchParams(queryString);

  const rawQuery = searchParams.get('query');
  const rawOperationName = searchParams.get('operationName');
  const rawVariables = searchParams.get('variables');
  const rawExtensions = searchParams.get('extensions');

  const totalBytes =
    byteLengthUtf8(rawQuery) +
    byteLengthUtf8(rawOperationName) +
    byteLengthUtf8(rawVariables) +
    byteLengthUtf8(rawExtensions);
  if (totalBytes > maxBodyBytes) {
    return {
      ok: false,
      status: 413,
      message: `Request parameters exceed maximum size of ${maxBodyBytes} bytes`,
    };
  }

  let variables: unknown;
  if (rawVariables !== null) {
    try {
      variables = JSON.parse(rawVariables);
    } catch {
      return { ok: false, status: 400, message: 'Invalid JSON in "variables" query parameter' };
    }
  }

  let extensions: unknown;
  if (rawExtensions !== null) {
    try {
      extensions = JSON.parse(rawExtensions);
    } catch {
      return { ok: false, status: 400, message: 'Invalid JSON in "extensions" query parameter' };
    }
  }

  return validateGraphQLParams({
    query: rawQuery ?? undefined,
    operationName: rawOperationName ?? undefined,
    variables,
    extensions,
  });
}

function buildResponseHeaders(contentType: string, includeVary: boolean, allow?: string): Record<string, string> {
  if (allow !== undefined) {
    return includeVary
      ? {
          'content-type': contentType,
          'x-content-type-options': 'nosniff',
          vary: 'Accept',
          allow,
        }
      : {
          'content-type': contentType,
          'x-content-type-options': 'nosniff',
          allow,
        };
  }
  return includeVary
    ? {
        'content-type': contentType,
        'x-content-type-options': 'nosniff',
        vary: 'Accept',
      }
    : {
        'content-type': contentType,
        'x-content-type-options': 'nosniff',
      };
}

function contentTypeForMediaType(mediaType: NegotiatedMediaType): string {
  return mediaType === MEDIA_TYPE_GRAPHQL_RESPONSE ? CONTENT_TYPE_GRAPHQL_RESPONSE : CONTENT_TYPE_JSON;
}

function createJsonResponse(
  body: string,
  status: number,
  contentType: string,
  isHead: boolean,
  includeVary: boolean,
  allow?: string
): Response {
  if (status === 200 && allow === undefined) {
    const init =
      contentType === CONTENT_TYPE_GRAPHQL_RESPONSE
        ? includeVary
          ? RESPONSE_200_GQL_VARY
          : RESPONSE_200_GQL
        : includeVary
          ? RESPONSE_200_JSON_VARY
          : RESPONSE_200_JSON;
    return new Response(isHead ? null : body, init);
  }
  return new Response(isHead ? null : body, {
    status,
    headers: buildResponseHeaders(contentType, includeVary, allow),
  });
}

/**
 * The HTTP status for an error the `context` factory threw (VEC-104): a thrown `APIError` (a `Response`)
 * or `VectorError` with a 4xx/5xx status keeps it, so `APIError.unauthorized()` answers `401`; anything
 * else is `500`.
 */
function contextErrorStatus(error: unknown): number {
  const status = error instanceof Response ? error.status : isVectorError(error) ? error.statusCode : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
}

function createSimpleErrorResponse(
  status: number,
  message: string,
  contentType: string,
  isHead: boolean,
  includeVary: boolean,
  allow?: string
): Response {
  const body = JSON.stringify({ errors: [{ message }] });
  return createJsonResponse(body, status, contentType, isHead, includeVary, allow);
}

function buildCachedDocument(document: DocumentNode): CachedValidDocument {
  let operationCount = 0;
  let soleOperation: OperationDefinitionNode | null = null;
  const operationsByName = new Map<string, OperationDefinitionNode>();

  for (const definition of document.definitions) {
    if (definition.kind === 'OperationDefinition') {
      operationCount += 1;
      soleOperation = definition;
      if (definition.name) {
        operationsByName.set(definition.name.value, definition);
      }
    }
  }

  return {
    document,
    defaultOperation: operationCount === 1 ? soleOperation : null,
    operationCount,
    operationsByName,
    compiledPlans: new Map<string, CompiledOperationPlan | null>(),
    defaultCompiledPlan: undefined,
    costs: new Map<OperationDefinitionNode, number>(),
  };
}

function stripSuggestionText(message: string): string {
  return message.includes(' Did you mean ') ? message.replace(SUGGESTION_TEXT_REGEX, '') : message;
}

function stripSuggestionsFromErrors(
  errors: readonly GraphQLError[],
  GraphQLErrorCtor: GraphQLPeerModule['GraphQLError']
): readonly GraphQLError[] {
  let modified = false;
  for (let i = 0; i < errors.length; i += 1) {
    const err = errors[i];
    if (err && err.message.includes(' Did you mean ')) {
      modified = true;
      break;
    }
  }
  if (!modified) {
    return errors;
  }
  const cleaned: GraphQLError[] = [];
  for (let i = 0; i < errors.length; i += 1) {
    const err = errors[i];
    if (!err) {
      continue;
    }
    if (err.message.includes(' Did you mean ')) {
      cleaned.push(
        new GraphQLErrorCtor(err.message.replace(SUGGESTION_TEXT_REGEX, ''), {
          nodes: err.nodes,
          source: err.source,
          positions: err.positions,
          path: err.path,
          originalError: err.originalError,
          extensions: stripStackFromExtensions(err.extensions),
        })
      );
    } else {
      cleaned.push(err);
    }
  }
  return cleaned;
}

function normalizeParseError(
  parseError: unknown,
  GraphQLErrorCtor: GraphQLPeerModule['GraphQLError'],
  tokenLimitEnabled: boolean
): GraphQLError {
  const baseError =
    parseError instanceof GraphQLErrorCtor
      ? parseError
      : new GraphQLErrorCtor(parseError instanceof Error ? parseError.message : String(parseError));
  if (!tokenLimitEnabled || !TOKEN_LIMIT_ERROR_REGEX.test(baseError.message)) {
    return baseError;
  }
  const extensions = stripStackFromExtensions(baseError.extensions);
  extensions.code = 'TOKEN_LIMIT_EXCEEDED';
  return new GraphQLErrorCtor(baseError.message, {
    nodes: baseError.nodes,
    source: baseError.source,
    positions: baseError.positions,
    extensions,
  });
}

function createAbortContext(
  requestSignal: AbortSignal | undefined,
  executionMs: number | undefined
): ActiveAbortContext {
  if (executionMs === undefined) {
    return {
      signal: requestSignal,
      cleanup: () => {},
    };
  }

  const controller = new AbortController();
  const onRequestAbort = (): void => {
    controller.abort(requestSignal?.reason);
  };

  if (requestSignal) {
    if (requestSignal.aborted) {
      controller.abort(requestSignal.reason);
      return {
        signal: controller.signal,
        cleanup: () => {},
      };
    }
    requestSignal.addEventListener('abort', onRequestAbort, { once: true });
  }

  let cleaned = false;
  const timer = setTimeout(() => {
    controller.abort(new Error('GraphQL execution timed out'));
  }, executionMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      clearTimeout(timer);
      if (requestSignal) {
        requestSignal.removeEventListener('abort', onRequestAbort);
      }
    },
  };
}

/**
 * Creates a GraphQL-over-HTTP compliant request handler backed by a split
 * valid/error document LRU cache and an AOT-safe precompiled execution plan.
 */
export function createGraphQLHandler<TExtra = Record<string, never>, TTypes extends VectorTypes = DefaultVectorTypes>(
  options: GraphQLHandlerOptions<TExtra, TTypes>
): GraphQLRequestHandler<TTypes> {
  const gql = options.graphql ?? requireGraphqlPeer();
  const { assertValidSchema, execute, GraphQLError, parse, specifiedRules, validate } = gql;

  const schema = options.schema;
  assertValidSchema(schema);

  const allowGet = options.allowGet !== false;
  const compiledExecution = options.compiledExecution !== false;
  const resolvedLimits = resolveGraphQLLimits(options.limits);
  const maxBodyBytes = resolvedLimits.bodyBytes;
  const maxTokens = resolvedLimits.tokens === false ? undefined : resolvedLimits.tokens;
  const executionMs = resolvedLimits.executionMs;
  const hasDocumentLimits =
    resolvedLimits.depth !== false ||
    resolvedLimits.aliases !== false ||
    resolvedLimits.directives !== false ||
    resolvedLimits.selections !== false;
  const maxCost = resolvedLimits.maxCost;
  const defaultListSize = resolvedLimits.defaultListSize;
  assertValidCostOverrides(schema, gql);
  const maxCacheQueryBytes = options.documentCacheMaxQueryBytes ?? DEFAULT_MAX_CACHE_QUERY_BYTES;

  const validCacheSize = options.documentCache ?? DEFAULT_DOCUMENT_CACHE_SIZE;
  const errorCacheSize = options.errorCache ?? DEFAULT_ERROR_CACHE_SIZE;
  const extraRules = options.validationRules;
  const noIntrospection = createNoIntrospectionRule(gql);

  const buildPipeline = (introspectionEnabled: boolean): ValidationPipeline => {
    let rules: readonly ValidationRule[];
    if (introspectionEnabled) {
      rules = extraRules && extraRules.length > 0 ? [...specifiedRules, ...extraRules] : specifiedRules;
    } else {
      rules =
        extraRules && extraRules.length > 0
          ? [noIntrospection, ...specifiedRules, ...extraRules]
          : [noIntrospection, ...specifiedRules];
    }
    return {
      rules,
      validCache: new LruCache<string, CachedValidDocument>(
        validCacheSize,
        validCacheSize * CACHED_WEIGHT_PER_DOCUMENT
      ),
      errorCache: new LruCache<string, readonly GraphQLError[]>(errorCacheSize),
      introspectionEnabled,
    };
  };

  const introspectionOption = options.introspection ?? 'development';
  let selectPipeline: (ctx: GraphQLHandlerContext<TTypes>) => ValidationPipeline;
  if (introspectionOption === true) {
    const enabledPipeline = buildPipeline(true);
    selectPipeline = () => enabledPipeline;
  } else if (introspectionOption === false) {
    const disabledPipeline = buildPipeline(false);
    selectPipeline = () => disabledPipeline;
  } else {
    const devPipeline = buildPipeline(true);
    const prodPipeline = buildPipeline(false);
    selectPipeline = (ctx) => (resolveDevFlag('development', ctx) ? devPipeline : prodPipeline);
  }

  const contextOptions = { context: options.context };
  const resolvedLoaderDefs = resolveSchemaLoaderDefs(schema, options.loaders);
  const rootValue = options.rootValue;
  const preValidate = options.preValidate;
  const maskErrorsOption = options.maskErrors ?? 'development';
  const formatError = options.formatError;
  // Masked messages for literal coercion errors, found while the document is at hand so that a
  // cached validation error can still be masked (VEC-99).
  const maskedLiteralMessages = new WeakMap<GraphQLError, string>();

  const sanitizeProtocolError = (error: GraphQLError, hideSuggestions: boolean, mask: boolean): GraphQLError => {
    const location = { nodes: error.nodes, source: error.source, positions: error.positions, path: error.path };
    const masked = mask
      ? (maskedLiteralMessages.get(error) ?? maskedInputCoercionMessage(error, undefined, gql))
      : undefined;
    if (masked !== undefined) {
      // The foreign text is in the message, and graphql-js copies the throw's `extensions` too: log
      // the original, send neither.
      console.error('GraphQL input coercion error:', error);
      return new GraphQLError(masked, location);
    }
    return new GraphQLError(hideSuggestions ? stripSuggestionText(error.message) : error.message, {
      ...location,
      extensions: stripStackFromExtensions(error.extensions),
    });
  };

  const formatProtocolErrors = (
    errors: readonly GraphQLError[],
    ctx: GraphQLHandlerContext<TTypes>,
    hideSuggestions = false
  ): readonly (GraphQLError | GraphQLFormattedError)[] => {
    const mask = resolveMaskErrors(maskErrorsOption, ctx);
    const formatted: Array<GraphQLError | GraphQLFormattedError> = [];
    for (let i = 0; i < errors.length; i += 1) {
      const err = errors[i];
      if (!err) {
        continue;
      }
      const sanitized = sanitizeProtocolError(err, hideSuggestions, mask);
      formatted.push(formatError ? formatError(sanitized, ctx as VectorContext<TTypes>) : sanitized);
    }
    return formatted;
  };

  const mapAndFormatErrors = async (
    errors: readonly GraphQLError[],
    ctx: GraphQLHandlerContext<TTypes>
  ): Promise<readonly (GraphQLError | GraphQLFormattedError)[]> => {
    const mapped: Array<GraphQLError | GraphQLFormattedError> = [];
    for (let i = 0; i < errors.length; i += 1) {
      const err = errors[i];
      if (!err) {
        continue;
      }
      const mappedErr = await toGraphQLError(err, {
        maskErrors: maskErrorsOption,
        ctx,
        graphql: gql,
      });
      mapped.push(formatError ? formatError(mappedErr, ctx as VectorContext<TTypes>) : mappedErr);
    }
    return mapped;
  };

  const finalizeResult = async (
    result: ExecutionResult,
    ctx: GraphQLHandlerContext<TTypes>
  ): Promise<Record<string, unknown>> => {
    const errors = result.errors;
    const finalized: Record<string, unknown> = {};
    if (errors && errors.length > 0) {
      finalized.errors = await mapAndFormatErrors(errors, ctx);
    }
    if ('data' in result && result.data !== undefined) {
      finalized.data = result.data;
    }
    if (result.extensions !== undefined) {
      finalized.extensions = result.extensions;
    }
    return finalized;
  };

  const respondWithGraphQLErrors = (
    errors: readonly GraphQLError[],
    ctx: GraphQLHandlerContext<TTypes>,
    mediaType: NegotiatedMediaType,
    isHead: boolean,
    includeVary: boolean,
    explicitStatus?: number
  ): Response => {
    const status = explicitStatus ?? (mediaType === MEDIA_TYPE_GRAPHQL_RESPONSE ? 400 : 200);
    const contentType = contentTypeForMediaType(mediaType);
    try {
      const formattedErrors = formatProtocolErrors(errors, ctx);
      return createJsonResponse(
        safeJsonStringify({ errors: formattedErrors }),
        status,
        contentType,
        isHead,
        includeVary
      );
    } catch (formatErr) {
      console.error('[vector-framework/graphql] Unexpected error while formatting GraphQL errors:', formatErr);
      return createSimpleErrorResponse(500, 'Internal server error', contentType, isHead, includeVary);
    }
  };

  const respondWithExecutionError = (
    error: unknown,
    ctx: GraphQLHandlerContext<TTypes>,
    mediaType: NegotiatedMediaType,
    isHead: boolean,
    includeVary: boolean
  ): Response | Promise<Response> => {
    if (isAbortedExecutionError(error, gql)) {
      // A client that disconnected aborted `request.signal`, and execution stopped for that reason
      // (the abort error's cause), not for a timeout that fired first (VEC-104).
      const requestSignal = ctx.request.signal;
      const clientClosed = requestSignal?.aborted === true && (error as Error).cause === requestSignal.reason;
      const abortError = clientClosed
        ? new GraphQLError('Client closed the request', { extensions: { code: 'CLIENT_CLOSED' } })
        : new GraphQLError('GraphQL execution timed out', { extensions: { code: 'TIMEOUT' } });
      const errorStatus = clientClosed ? CLIENT_CLOSED_STATUS : 504;
      const status = mediaType === MEDIA_TYPE_GRAPHQL_RESPONSE ? errorStatus : 200;
      return respondWithGraphQLErrors([abortError], ctx, mediaType, isHead, includeVary, status);
    }
    console.error('[vector-framework/graphql] Unexpected execution error:', error);
    return createSimpleErrorResponse(
      500,
      'Internal server error',
      contentTypeForMediaType(mediaType),
      isHead,
      includeVary
    );
  };

  const respondWithContextError = async (
    error: unknown,
    ctx: GraphQLHandlerContext<TTypes>,
    mediaType: NegotiatedMediaType,
    isHead: boolean,
    includeVary: boolean
  ): Promise<Response> => {
    const contentType = contentTypeForMediaType(mediaType);
    try {
      const mapped = await toGraphQLError(error, {
        maskErrors: maskErrorsOption,
        ctx,
        graphql: gql,
      });
      const formatted = formatError ? formatError(mapped, ctx as VectorContext<TTypes>) : mapped;
      return createJsonResponse(
        safeJsonStringify({ errors: [formatted] }),
        contextErrorStatus(error),
        contentType,
        isHead,
        includeVary
      );
    } catch (formatErr) {
      console.error('[vector-framework/graphql] Unexpected error while formatting context error:', formatErr);
      return createSimpleErrorResponse(500, 'Internal server error', contentType, isHead, includeVary);
    }
  };

  const respondWithResult = (
    result: ExecutionResult,
    ctx: GraphQLHandlerContext<TTypes>,
    mediaType: NegotiatedMediaType,
    isHead: boolean,
    includeVary: boolean,
    hideSuggestions: boolean
  ): Response | Promise<Response> => {
    const contentType = contentTypeForMediaType(mediaType);
    const hasData = 'data' in result && result.data !== undefined;
    const hasErrors = result.errors !== undefined && result.errors.length > 0;

    // Fast path: no errors and data present -> 100% synchronous, zero error-mapping overhead.
    if (!hasErrors && hasData) {
      return createJsonResponse(safeJsonStringify(result), 200, contentType, isHead, includeVary);
    }

    const status = hasData ? 200 : mediaType === MEDIA_TYPE_GRAPHQL_RESPONSE ? 400 : 200;
    if (!hasErrors) {
      return createJsonResponse(safeJsonStringify(result), status, contentType, isHead, includeVary);
    }

    // Pre-execution errors (no `data` key — e.g. variable coercion failures) are protocol
    // errors: sanitize extensions, strip suggestions when introspection is off, and run
    // `formatError` without resolver error masking.
    if (!hasData) {
      try {
        const finalized: Record<string, unknown> = {
          errors: formatProtocolErrors(result.errors as readonly GraphQLError[], ctx, hideSuggestions),
        };
        if (result.extensions !== undefined) {
          finalized.extensions = result.extensions;
        }
        return createJsonResponse(safeJsonStringify(finalized), status, contentType, isHead, includeVary);
      } catch (formatErr) {
        console.error('[vector-framework/graphql] Unexpected error while formatting GraphQL errors:', formatErr);
        return createSimpleErrorResponse(500, 'Internal server error', contentType, isHead, includeVary);
      }
    }

    return finalizeResult(result, ctx)
      .then((finalized) => createJsonResponse(safeJsonStringify(finalized), status, contentType, isHead, includeVary))
      .catch((error: unknown) => respondWithExecutionError(error, ctx, mediaType, isHead, includeVary));
  };

  // A cached document keeps its plans, so each plan's steps count against its cache (VEC-121).
  const compilePlan = (
    pipeline: ValidationPipeline,
    query: string,
    cachedDoc: CachedValidDocument,
    operation: OperationDefinitionNode
  ): CompiledOperationPlan | null => {
    const plan = compileOperationPlan(gql, schema, cachedDoc.document, operation);
    if (plan !== null) {
      pipeline.validCache.addWeight(query, plan.compileSteps);
    }
    return plan;
  };

  const getOrCompilePlan = (
    pipeline: ValidationPipeline,
    query: string,
    cachedDoc: CachedValidDocument,
    operation: OperationDefinitionNode,
    operationName: string | null | undefined
  ): CompiledOperationPlan | null => {
    if (operationName === undefined || operationName === null) {
      if (cachedDoc.defaultCompiledPlan === undefined) {
        cachedDoc.defaultCompiledPlan = compilePlan(pipeline, query, cachedDoc, operation);
      }
      return cachedDoc.defaultCompiledPlan;
    }

    const existing = cachedDoc.compiledPlans.get(operationName);
    if (existing !== undefined) {
      return existing;
    }
    const compiled = compilePlan(pipeline, query, cachedDoc, operation);
    cachedDoc.compiledPlans.set(operationName, compiled);
    return compiled;
  };

  const runOperation = (
    pipeline: ValidationPipeline,
    cachedDoc: CachedValidDocument,
    operation: OperationDefinitionNode,
    params: ParsedGraphQLParams,
    ctx: GraphQLHandlerContext<TTypes>,
    contextValue: unknown,
    mediaType: NegotiatedMediaType,
    isHead: boolean,
    includeVary: boolean,
    hideSuggestions: boolean
  ): Response | Promise<Response> => {
    const abortCtx = createAbortContext(ctx.request.signal, executionMs);

    const invokeExecution = (): ExecutionResult | Promise<ExecutionResult> => {
      if (abortCtx.signal?.aborted) {
        throw createAbortedExecutionError(gql, abortCtx.signal.reason);
      }

      if (compiledExecution) {
        const plan = getOrCompilePlan(pipeline, params.query, cachedDoc, operation, params.operationName);
        if (plan !== null) {
          return executeCompiledPlan(plan, {
            rootValue,
            contextValue,
            variableValues: params.variables ?? undefined,
            abortSignal: abortCtx.signal,
            hideSuggestions,
          });
        }
      }

      const fallbackResult = execute({
        schema,
        document: cachedDoc.document,
        rootValue,
        contextValue,
        variableValues: params.variables ?? undefined,
        operationName: params.operationName ?? undefined,
        ...(hideSuggestions ? { hideSuggestions: true } : {}),
        ...(abortCtx.signal ? { abortSignal: abortCtx.signal } : {}),
      });
      if (abortCtx.signal && isPromiseLike<ExecutionResult>(fallbackResult)) {
        return racePromiseWithAbortSignal(gql, Promise.resolve(fallbackResult), abortCtx.signal);
      }
      return fallbackResult;
    };

    try {
      const execResultOrPromise = invokeExecution();
      if (isPromiseLike<ExecutionResult>(execResultOrPromise)) {
        return Promise.resolve(execResultOrPromise)
          .then((result) => {
            abortCtx.cleanup();
            return respondWithResult(result, ctx, mediaType, isHead, includeVary, hideSuggestions);
          })
          .catch((error: unknown) => {
            abortCtx.cleanup();
            return respondWithExecutionError(error, ctx, mediaType, isHead, includeVary);
          });
      }
      abortCtx.cleanup();
      return respondWithResult(execResultOrPromise, ctx, mediaType, isHead, includeVary, hideSuggestions);
    } catch (error) {
      abortCtx.cleanup();
      return respondWithExecutionError(error, ctx, mediaType, isHead, includeVary);
    }
  };

  const executeParsedParams = (
    params: ParsedGraphQLParams,
    ctx: GraphQLHandlerContext<TTypes>,
    mediaType: NegotiatedMediaType,
    isGetOrHead: boolean,
    isHead: boolean
  ): Response | Promise<Response> => {
    const pipeline = selectPipeline(ctx);
    const hideSuggestions = !pipeline.introspectionEnabled;
    const query = params.query;
    const cacheable =
      maxCacheQueryBytes > 0 &&
      (query.length * 3 <= maxCacheQueryBytes || Buffer.byteLength(query, 'utf8') <= maxCacheQueryBytes);

    let cachedDoc = cacheable ? pipeline.validCache.get(query) : undefined;

    if (cachedDoc === undefined) {
      const cachedErrors = cacheable ? pipeline.errorCache.get(query) : undefined;
      if (cachedErrors !== undefined) {
        return respondWithGraphQLErrors(cachedErrors, ctx, mediaType, isHead, isGetOrHead);
      }

      let document: DocumentNode;
      try {
        document = maxTokens !== undefined ? parse(query, { maxTokens }) : parse(query);
      } catch (parseError) {
        const gqlError = normalizeParseError(parseError, GraphQLError, maxTokens !== undefined);
        const errors = [gqlError];
        if (cacheable) {
          pipeline.errorCache.set(query, errors);
        }
        return respondWithGraphQLErrors(errors, ctx, mediaType, isHead, isGetOrHead);
      }

      // Run O(V + E) saturating pre-validation limits synchronously BEFORE gql.validate()
      // so fragment bombs, cyclic spreads, and overlapping-field DoS payloads reject in <1ms.
      let validationErrors: readonly GraphQLError[] = hasDocumentLimits
        ? analyzeDocumentLimits(document, resolvedLimits, gql)
        : EMPTY_GRAPHQL_ERRORS;

      if (validationErrors.length === 0) {
        const validateOptions = (
          hideSuggestions
            ? { maxErrors: DEFAULT_MAX_VALIDATION_ERRORS, hideSuggestions: true }
            : { maxErrors: DEFAULT_MAX_VALIDATION_ERRORS }
        ) as Parameters<GraphQLPeerModule['validate']>[3];
        const rawValidationErrors = validate(schema, document, pipeline.rules, validateOptions);
        validationErrors = hideSuggestions
          ? stripSuggestionsFromErrors(rawValidationErrors, GraphQLError)
          : rawValidationErrors;
      }

      if (validationErrors.length === 0 && preValidate) {
        const hookErrors = preValidate(document, schema);
        if (hookErrors && hookErrors.length > 0) {
          validationErrors = hookErrors;
        }
      }

      if (validationErrors.length > 0) {
        for (const error of validationErrors) {
          const masked = maskedInputCoercionMessage(error, document, gql);
          if (masked !== undefined) {
            maskedLiteralMessages.set(error, masked);
          }
        }
        if (cacheable) {
          pipeline.errorCache.set(query, validationErrors);
        }
        return respondWithGraphQLErrors(validationErrors, ctx, mediaType, isHead, isGetOrHead);
      }

      cachedDoc = buildCachedDocument(document);
      if (cacheable) {
        pipeline.validCache.set(query, cachedDoc);
        // A cached document keeps its syntax tree, which grows with its tokens, and its text
        // (VEC-140). graphql 16.9 has no `tokenCount`; the length bounds it from above.
        pipeline.validCache.addWeight(
          query,
          (document.tokenCount ?? query.length) + Math.ceil(query.length / QUERY_CHARACTERS_PER_WEIGHT)
        );
      }
    }

    // Operation selection MUST happen before enforcing GET non-query 405.
    let operation: OperationDefinitionNode | null = null;
    if (params.operationName === undefined || params.operationName === null) {
      if (cachedDoc.operationCount === 0) {
        return respondWithGraphQLErrors(
          [new GraphQLError('Must provide an operation.')],
          ctx,
          mediaType,
          isHead,
          isGetOrHead
        );
      }
      if (cachedDoc.operationCount > 1) {
        return respondWithGraphQLErrors(
          [new GraphQLError('Must provide operation name if query contains multiple operations.')],
          ctx,
          mediaType,
          isHead,
          isGetOrHead
        );
      }
      operation = cachedDoc.defaultOperation;
    } else {
      operation = cachedDoc.operationsByName.get(params.operationName) ?? null;
      if (operation === null) {
        return respondWithGraphQLErrors(
          [new GraphQLError(`Unknown operation named "${params.operationName}".`)],
          ctx,
          mediaType,
          isHead,
          isGetOrHead
        );
      }
    }

    if (!operation) {
      return respondWithGraphQLErrors(
        [new GraphQLError('Must provide an operation.')],
        ctx,
        mediaType,
        isHead,
        isGetOrHead
      );
    }

    if (operation.operation === 'subscription') {
      return createSimpleErrorResponse(
        400,
        'Subscriptions are not supported over this transport',
        contentTypeForMediaType(mediaType),
        isHead,
        isGetOrHead
      );
    }

    if (isGetOrHead && operation.operation !== 'query') {
      return createSimpleErrorResponse(
        405,
        'Can only perform a query operation from a GET request',
        contentTypeForMediaType(mediaType),
        isHead,
        true,
        'POST'
      );
    }

    // Reject an operation whose estimated cost is over the limit before any resolver or the
    // context factory runs (VEC-98). The cost is cached unless it depends on the variables.
    if (maxCost !== false) {
      let cost = cachedDoc.costs.get(operation);
      if (cost === undefined) {
        const result = analyzeOperationCost(schema, cachedDoc.document, operation, {
          maxCost,
          defaultListSize,
          variables: params.variables,
          graphql: gql,
        });
        cost = result.cost;
        if (result.cacheable) {
          cachedDoc.costs.set(operation, cost);
        }
      }
      if (cost > maxCost) {
        const costError = new GraphQLError(`Query exceeds maximum allowed cost of ${maxCost}.`, {
          nodes: operation,
          extensions: { code: 'COST_LIMIT_EXCEEDED' },
        });
        return respondWithGraphQLErrors([costError], ctx, mediaType, isHead, isGetOrHead);
      }
    }

    const selectedOperation = operation;
    const selectedDoc = cachedDoc;

    let contextOrPromise: unknown;
    try {
      contextOrPromise = buildGraphQLResolverContext(ctx, contextOptions, resolvedLoaderDefs);
    } catch (error) {
      return respondWithContextError(error, ctx, mediaType, isHead, isGetOrHead);
    }
    if (isPromiseLike(contextOrPromise)) {
      return Promise.resolve(contextOrPromise).then(
        (contextValue) =>
          runOperation(
            pipeline,
            selectedDoc,
            selectedOperation,
            params,
            ctx,
            contextValue,
            mediaType,
            isHead,
            isGetOrHead,
            hideSuggestions
          ),
        (error: unknown) => respondWithContextError(error, ctx, mediaType, isHead, isGetOrHead)
      );
    }
    return runOperation(
      pipeline,
      selectedDoc,
      selectedOperation,
      params,
      ctx,
      contextOrPromise,
      mediaType,
      isHead,
      isGetOrHead,
      hideSuggestions
    );
  };

  return function handleGraphQLRequest(ctx: GraphQLHandlerContext<TTypes>): Response | Promise<Response> {
    const request = ctx.request;
    const method = request.method.toUpperCase();
    const isPost = method === 'POST';
    const isGet = method === 'GET';
    const isHead = method === 'HEAD';
    const isGetOrHead = isGet || isHead;

    if (!isPost && !isGetOrHead) {
      return createSimpleErrorResponse(
        405,
        `Method ${method} not allowed`,
        CONTENT_TYPE_JSON,
        false,
        false,
        allowGet ? 'GET, POST' : 'POST'
      );
    }

    if (isGetOrHead && !allowGet) {
      return createSimpleErrorResponse(405, 'GET requests are not allowed', CONTENT_TYPE_JSON, isHead, true, 'POST');
    }

    const mediaType = negotiateAcceptMediaType(request.headers.get('accept'));
    if (mediaType === null) {
      return createSimpleErrorResponse(406, 'Not Acceptable', CONTENT_TYPE_JSON, isHead, isGetOrHead);
    }

    if (isGetOrHead) {
      try {
        const parsed = parseGetRequest(request, maxBodyBytes);
        if (!parsed.ok) {
          return createSimpleErrorResponse(
            parsed.status,
            parsed.message,
            contentTypeForMediaType(mediaType),
            isHead,
            true
          );
        }
        return executeParsedParams(parsed.params, ctx, mediaType, true, isHead);
      } catch (error) {
        return respondWithExecutionError(error, ctx, mediaType, isHead, true);
      }
    }

    return parsePostRequest(request, maxBodyBytes)
      .then((parsed) => {
        if (!parsed.ok) {
          return createSimpleErrorResponse(
            parsed.status,
            parsed.message,
            contentTypeForMediaType(mediaType),
            false,
            false
          );
        }
        return executeParsedParams(parsed.params, ctx, mediaType, false, false);
      })
      .catch((error: unknown) => respondWithExecutionError(error, ctx, mediaType, false, false));
  };
}
