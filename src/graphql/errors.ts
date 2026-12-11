import type { ASTNode, DocumentNode, GraphQLError } from 'graphql';
import { isVectorError } from '../errors';
import type { DefaultVectorTypes, VectorTypes } from '../types';
import { formatThrownMessage, formatUnknownErrorValue, isError, isResponse } from '../utils/thrown-value';
import { resolveMaskErrors } from './env';
import { type GraphQLPeerModule, requireGraphqlPeer } from './require-peer';
import type { GraphQLHandlerContext } from './types';

const MASKED_ERROR_MESSAGE = 'Unexpected error.';
const MASKED_OUTPUT_VALUE_MESSAGE = 'Internal server error';

// GraphQLErrors from graphql-js (16 and 17) and the compiled executor that embed a resolver's value:
// a built-in scalar or enum that cannot serialize it (`String cannot represent value: { passwordHash:
// "..." }`), an `isTypeOf` that rejects it, or a `resolveType` that returns no type name or one the schema lacks.
const OUTPUT_VALUE_ERROR = new RegExp(
  `^(?:${[
    '(?:String|Int|Float|Boolean|ID|Enum "\\w+") cannot represent ',
    'Expected value of type "\\w+" but got: ',
    'Abstract type "\\w+" must resolve to an Object type at runtime for field "[^"]*" with value ',
    'Abstract type "\\w+" was resolved to a type "',
  ].join('|')})`
);

export interface GraphQLErrorMappingOptions<TTypes extends VectorTypes = DefaultVectorTypes> {
  maskErrors?: boolean | 'development';
  ctx?: GraphQLHandlerContext<TTypes>;
  base?: GraphQLError;
  graphql?: GraphQLPeerModule;
}

/** Logs `value`, falling back to a formatted string if the runtime inspector throws (e.g. throwing `util.inspect.custom`). */
export function safeConsoleError(prefix: string, value: unknown): void {
  try {
    console.error(prefix, value);
  } catch {
    console.error(prefix, formatUnknownErrorValue(value));
  }
}

function safeRead<T>(read: () => T): T | undefined;
function safeRead<T>(read: () => T, fallback: T): T;
function safeRead<T>(read: () => T, fallback?: T): T | undefined {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function bigIntReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

function isJsonSerializable(value: unknown): boolean {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return true;
  }
  try {
    JSON.stringify(value, bigIntReplacer);
    return true;
  } catch {
    return false;
  }
}

function readSafePath(base: GraphQLError): GraphQLError['path'] {
  try {
    const raw: unknown = base.path;
    if (!Array.isArray(raw)) {
      return undefined;
    }
    const safe: Array<string | number> = [];
    for (let i = 0; i < raw.length; i += 1) {
      const seg: unknown = raw[i];
      if (typeof seg === 'string' || typeof seg === 'number') {
        safe.push(seg);
      }
    }
    return safe.length > 0 ? safe : undefined;
  } catch {
    return undefined;
  }
}

/** Reads location and path metadata from a `GraphQLError`, ignoring any throwing getter or invalid path segment. */
export function readErrorLocation(base: GraphQLError | undefined): {
  nodes: GraphQLError['nodes'];
  source: GraphQLError['source'];
  positions: GraphQLError['positions'];
  path: GraphQLError['path'];
} {
  if (!base) {
    return { nodes: undefined, source: undefined, positions: undefined, path: undefined };
  }
  return {
    nodes: safeRead(() => base.nodes),
    source: safeRead(() => base.source),
    positions: safeRead(() => base.positions),
    path: readSafePath(base),
  };
}

/**
 * Returns a shallow copy of `extensions` with `stack`, `exception.stacktrace`,
 * and any JSON-unserializable values removed without mutating the caller's objects.
 */
export function stripStackFromExtensions(
  extensions: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> {
  if (!extensions || typeof extensions !== 'object') {
    return {};
  }

  let keys: string[];
  try {
    keys = Object.keys(extensions);
  } catch {
    return {};
  }

  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    if (key === 'stack') {
      continue;
    }
    let value: unknown;
    try {
      value = extensions[key];
    } catch {
      continue;
    }
    if (key === 'exception' && value !== null && typeof value === 'object') {
      try {
        if (!Array.isArray(value)) {
          const excRecord = value as Record<string, unknown>;
          if ('stacktrace' in excRecord) {
            const excCopy: Record<string, unknown> = {};
            for (const excKey of Object.keys(excRecord)) {
              if (excKey === 'stacktrace') {
                continue;
              }
              try {
                const excVal = excRecord[excKey];
                if (isJsonSerializable(excVal)) {
                  excCopy[excKey] = excVal;
                }
              } catch {
                // Skip unreadable exception property.
              }
            }
            if (Object.keys(excCopy).length > 0) {
              copy.exception = excCopy;
            }
            continue;
          }
        }
      } catch {
        continue;
      }
    }
    if (isJsonSerializable(value)) {
      copy[key] = value;
    }
  }
  return copy;
}

function mapHttpStatusToGraphQLCode(status: number): string {
  switch (status) {
    case 400:
      return 'BAD_REQUEST';
    case 401:
      return 'UNAUTHENTICATED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 422:
      return 'BAD_USER_INPUT';
    case 429:
      return 'RATE_LIMITED';
    default:
      return status >= 400 && status < 500 ? 'BAD_REQUEST' : 'INTERNAL_SERVER_ERROR';
  }
}

async function extractResponseMessage(response: Response, status: number): Promise<string> {
  let fallback = `HTTP ${status}`;
  try {
    const statusText: unknown = response.statusText;
    if (typeof statusText === 'string' && statusText.length > 0) {
      fallback = statusText;
    }
  } catch {
    // Unreadable statusText — keep HTTP <status>.
  }
  try {
    if (response.bodyUsed) {
      return fallback;
    }
    const parsed: unknown = await response.clone().json();
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.message === 'string' && record.message.length > 0) {
        return record.message;
      }
      if (typeof record.error === 'string' && record.error.length > 0) {
        return record.error;
      }
    }
  } catch {
    // Non-JSON, unreadable body, or throwing Response getter — fall back to statusText or HTTP <status>.
  }
  return fallback;
}

// The three checks below read a thrown value, which can be a Proxy that throws on `instanceof` or on a
// property read, or an Error whose `name` or `message` getter throws: a check that throws answers no.

function isGraphQLErrorInstance(
  value: unknown,
  GraphQLErrorCtor: GraphQLPeerModule['GraphQLError']
): value is GraphQLError {
  try {
    if (value instanceof GraphQLErrorCtor) {
      return true;
    }
    return (
      value instanceof Error &&
      value.name === 'GraphQLError' &&
      Object.prototype.toString.call(value) === '[object GraphQLError]'
    );
  } catch {
    return false;
  }
}

function isNonErrorUndefinedArtifact(value: unknown): boolean {
  try {
    return (
      value instanceof Error &&
      value.name === 'NonErrorThrown' &&
      'thrownValue' in value &&
      (value as Error & { thrownValue: unknown }).thrownValue === undefined
    );
  } catch {
    return false;
  }
}

function unwrapNonErrorThrown(value: unknown): unknown {
  try {
    if (
      value instanceof Error &&
      (value.name === 'NonErrorThrown' || value.message.startsWith('Unexpected error value:')) &&
      'thrownValue' in value
    ) {
      return (value as Error & { thrownValue: unknown }).thrownValue;
    }
  } catch {
    // Not a wrapper.
  }
  return value;
}

interface UnwrappedError {
  readonly base: GraphQLError | undefined;
  readonly underlying: unknown;
  readonly isPureGraphQLError: boolean;
}

function unwrapError(
  thrown: unknown,
  explicitBase: GraphQLError | undefined,
  GraphQLErrorCtor: GraphQLPeerModule['GraphQLError']
): UnwrappedError {
  if (isGraphQLErrorInstance(thrown, GraphQLErrorCtor)) {
    const gqlError = thrown;
    const base = explicitBase ?? gqlError;
    const visited = new Set<unknown>();
    let current: unknown = gqlError;

    while (isGraphQLErrorInstance(current, GraphQLErrorCtor)) {
      let next: unknown;
      try {
        next = current.originalError;
      } catch {
        return { base, underlying: current, isPureGraphQLError: false };
      }
      if (next === undefined || next === null || next === current || visited.has(next)) {
        return { base, underlying: current, isPureGraphQLError: true };
      }
      visited.add(current);
      current = next;
    }

    // graphql@17's validateInputLiteral / validateInputValue wraps `undefined` returns from
    // custom scalars in `ensureGraphQLError(undefined)` -> `NonErrorThrown(undefined)` with no `path`.
    if (!safeRead(() => Array.isArray(gqlError.path), true) && isNonErrorUndefinedArtifact(current)) {
      return { base, underlying: gqlError, isPureGraphQLError: true };
    }

    return {
      base,
      underlying: unwrapNonErrorThrown(current),
      isPureGraphQLError: false,
    };
  }

  return {
    base: explicitBase,
    underlying: unwrapNonErrorThrown(thrown),
    isPureGraphQLError: false,
  };
}

/** Keeps `originalError` when it is an Error that GraphQLError can read. */
function buildMappedGraphQLError(
  GraphQLErrorCtor: GraphQLPeerModule['GraphQLError'],
  message: string,
  base: GraphQLError | undefined,
  extensions: Record<string, unknown>,
  originalError?: unknown
): GraphQLError {
  const location = readErrorLocation(base);
  const options = { ...location, extensions };
  if (isError(originalError)) {
    try {
      return new GraphQLErrorCtor(message, { ...options, originalError });
    } catch {
      // GraphQLError reads its `extensions` and `stack`: a Proxy whose `get` trap throws.
    }
  }
  try {
    return new GraphQLErrorCtor(message, options);
  } catch {
    return new GraphQLErrorCtor(message, { path: location.path, extensions });
  }
}

/**
 * Maps any thrown value (GraphQLError, APIError Response, VectorError, or unexpected error)
 * into a production-safe `GraphQLError` with `stack` and `exception.stacktrace` stripped.
 *
 * Uses `isVectorError` (`Symbol.for('vector-framework.error')`) rather than loose error-name
 * duck-typing so foreign errors like `ENOENT` or `PostgresError` are safely masked.
 */
export async function toGraphQLError<TTypes extends VectorTypes = DefaultVectorTypes>(
  thrown: unknown,
  opts?: GraphQLErrorMappingOptions<TTypes>
): Promise<GraphQLError> {
  const gql = opts?.graphql ?? requireGraphqlPeer();
  const GraphQLErrorCtor = gql.GraphQLError;
  const shouldMask = resolveMaskErrors(opts?.maskErrors, opts?.ctx);

  const { base, underlying, isPureGraphQLError } = unwrapError(thrown, opts?.base, GraphQLErrorCtor);

  // 1. Pure GraphQLError with no foreign originalError: preserve outer message/locations/path/extensions
  //    while always stripping stack / exception.stacktrace even when maskErrors is false.
  if (isPureGraphQLError && isGraphQLErrorInstance(underlying, GraphQLErrorCtor)) {
    const underlyingMessage = safeRead(() => underlying.message);
    const outerMessage = thrown === underlying ? underlyingMessage : safeRead(() => (thrown as GraphQLError).message);
    if (typeof underlyingMessage === 'string' && typeof outerMessage === 'string') {
      const hasBasePath = base !== undefined && safeRead(() => base.path !== undefined, true);
      // A resolver value that its field's type rejected: the message embeds the value.
      if (shouldMask && hasBasePath && OUTPUT_VALUE_ERROR.test(underlyingMessage)) {
        safeConsoleError('GraphQL resolver error:', underlying);
        const extensions = { code: 'INTERNAL_SERVER_ERROR' };
        return buildMappedGraphQLError(GraphQLErrorCtor, MASKED_OUTPUT_VALUE_MESSAGE, base, extensions);
      }
      const baseExt = safeRead(() => base?.extensions);
      const hasBaseExt = safeRead(() =>
        baseExt && typeof baseExt === 'object' ? Object.keys(baseExt).length > 0 : false
      );
      const rawExtensions = hasBaseExt ? baseExt : safeRead(() => underlying.extensions);
      const safeExtensions = stripStackFromExtensions(rawExtensions);
      return buildMappedGraphQLError(GraphQLErrorCtor, outerMessage, base, safeExtensions);
    }
  }

  // 2. Response (e.g. thrown APIError.*): map HTTP status to GraphQL code and mask non-4xx when masking is on.
  if (isResponse(underlying)) {
    const status = safeRead(() => underlying.status);
    if (typeof status === 'number' && Number.isInteger(status)) {
      const isClientError = status >= 400 && status < 500;
      const code = mapHttpStatusToGraphQLCode(status);
      let message: string;
      if (!isClientError && shouldMask) {
        safeConsoleError('GraphQL resolver error:', underlying);
        message = MASKED_ERROR_MESSAGE;
      } else {
        message = await extractResponseMessage(underlying, status);
      }
      const extensions = stripStackFromExtensions({ code, http: { status } });
      return buildMappedGraphQLError(GraphQLErrorCtor, message, base, extensions);
    }
  }

  // 3. Branded VectorError (`Symbol.for('vector-framework.error')`): preserve 4xx client errors; mask non-4xx.
  if (isVectorError(underlying)) {
    try {
      const statusCode: unknown = underlying.statusCode;
      const rawCode: unknown = underlying.code;
      const rawMessage: unknown = underlying.message;
      const field: unknown = (underlying as { field?: unknown }).field;
      const isClientError =
        typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 500;
      const code = typeof rawCode === 'string' && rawCode.length > 0 ? rawCode : 'INTERNAL_SERVER_ERROR';
      let message: string;
      if (!isClientError && shouldMask) {
        safeConsoleError('GraphQL resolver error:', underlying);
        message = MASKED_ERROR_MESSAGE;
      } else {
        message =
          typeof rawMessage === 'string'
            ? rawMessage
            : formatUnknownErrorValue(rawMessage === undefined ? underlying : rawMessage);
      }
      const extensions = stripStackFromExtensions({
        code,
        ...(typeof field === 'string' ? { field } : {}),
      });
      return buildMappedGraphQLError(GraphQLErrorCtor, message, base, extensions, underlying);
    } catch {
      // Throwing getter or Proxy trap on a VectorError: fall through to unexpected-error handling.
    }
  }

  // 4. Anything else (generic Error, ENOENT, PostgresError, non-Error throw): log and mask in prod.
  safeConsoleError('GraphQL resolver error:', underlying);
  const message = shouldMask ? MASKED_ERROR_MESSAGE : formatThrownMessage(underlying);
  const extensions = stripStackFromExtensions({ code: 'INTERNAL_SERVER_ERROR' });
  return buildMappedGraphQLError(GraphQLErrorCtor, message, base, extensions, underlying);
}

/**
 * Returns the generic message that replaces a variable or argument coercion error when masking is on,
 * or `undefined` when the error keeps its message.
 *
 * graphql-js embeds the text of a throw that is not a GraphQLError in these errors, for example a
 * custom scalar's `parseValue`/`parseLiteral` failing with `ECONNREFUSED 10.0.0.5:5432`. An error whose
 * cause is a GraphQLError was thrown on purpose and keeps its message.
 *
 * Variable errors point at their variable definition. Validation errors point at the rejected literal,
 * so `document` is needed to find the argument (or variable default value) around it.
 */
export function maskedInputCoercionMessage(
  error: GraphQLError,
  document: DocumentNode | undefined,
  gql: GraphQLPeerModule
): string | undefined {
  const node = safeRead(() => error.nodes?.[0]);
  if (node === undefined || unwrapError(error, undefined, gql.GraphQLError).isPureGraphQLError) {
    return undefined;
  }
  const owner = node.kind === 'VariableDefinition' ? node : document && findInputOwner(document, node, gql);
  if (owner?.kind === 'VariableDefinition') {
    return `Variable "$${owner.variable.name.value}" got invalid value.`;
  }
  return owner?.kind === 'Argument' ? `Argument "${owner.name.value}" has invalid value.` : undefined;
}

/** The nearest argument or variable definition around `node` in `document`. */
function findInputOwner(document: DocumentNode, node: ASTNode, gql: GraphQLPeerModule): ASTNode | undefined {
  let owner: ASTNode | undefined;
  gql.visit(document, {
    enter(current, _key, parent, _path, ancestors) {
      if (current !== node) {
        return undefined;
      }
      // `ancestors` stops above `parent`.
      const lineage = [...ancestors, parent];
      for (let i = lineage.length - 1; i >= 0 && owner === undefined; i -= 1) {
        const ancestor = lineage[i];
        if (
          ancestor &&
          'kind' in ancestor &&
          (ancestor.kind === 'Argument' || ancestor.kind === 'VariableDefinition')
        ) {
          owner = ancestor;
        }
      }
      return gql.BREAK;
    },
  });
  return owner;
}
