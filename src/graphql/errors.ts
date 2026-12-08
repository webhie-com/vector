import type { ASTNode, DocumentNode, GraphQLError } from 'graphql';
import { isVectorError } from '../errors';
import type { DefaultVectorTypes, VectorTypes } from '../types';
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

/**
 * Returns a shallow copy of `extensions` with `stack` and `exception.stacktrace`
 * removed without mutating the caller's objects.
 */
export function stripStackFromExtensions(
  extensions: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> {
  if (!extensions || typeof extensions !== 'object') {
    return {};
  }

  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(extensions)) {
    if (key === 'stack') {
      continue;
    }
    const value = extensions[key];
    if (key === 'exception' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const excRecord = value as Record<string, unknown>;
      if ('stacktrace' in excRecord) {
        const excCopy: Record<string, unknown> = {};
        for (const excKey of Object.keys(excRecord)) {
          if (excKey !== 'stacktrace') {
            excCopy[excKey] = excRecord[excKey];
          }
        }
        if (Object.keys(excCopy).length > 0) {
          copy.exception = excCopy;
        }
        continue;
      }
    }
    copy[key] = value;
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

async function extractResponseMessage(response: Response): Promise<string> {
  const fallback = response.statusText || `HTTP ${response.status}`;
  if (response.bodyUsed) {
    return fallback;
  }
  try {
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
    // Non-JSON or unreadable body — fall back to statusText or HTTP <status>.
  }
  return fallback;
}

function isGraphQLErrorInstance(
  value: unknown,
  GraphQLErrorCtor: GraphQLPeerModule['GraphQLError']
): value is GraphQLError {
  if (value instanceof GraphQLErrorCtor) {
    return true;
  }
  return (
    value instanceof Error &&
    value.name === 'GraphQLError' &&
    Object.prototype.toString.call(value) === '[object GraphQLError]'
  );
}

function formatUnknownErrorValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === null) {
    return 'null';
  }
  if (value === undefined) {
    return 'undefined';
  }
  if (typeof value === 'object') {
    if (Object.getPrototypeOf(value) === null) {
      return '[Object: null prototype]';
    }
    try {
      return String(value);
    } catch {
      return '[Object]';
    }
  }
  // A primitive cannot throw here, but a function can: its own `toString` may throw.
  try {
    return String(value);
  } catch {
    return typeof value;
  }
}

function isNonErrorUndefinedArtifact(value: unknown): boolean {
  return (
    value instanceof Error &&
    value.name === 'NonErrorThrown' &&
    'thrownValue' in value &&
    (value as Error & { thrownValue: unknown }).thrownValue === undefined
  );
}

function unwrapNonErrorThrown(value: unknown): unknown {
  if (
    value instanceof Error &&
    (value.name === 'NonErrorThrown' || value.message.startsWith('Unexpected error value:')) &&
    'thrownValue' in value
  ) {
    return (value as Error & { thrownValue: unknown }).thrownValue;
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
    const base = explicitBase ?? thrown;
    const visited = new Set<unknown>();
    let current: unknown = thrown;

    while (isGraphQLErrorInstance(current, GraphQLErrorCtor)) {
      const next = current.originalError;
      if (next === undefined || next === null || next === current || visited.has(next)) {
        return { base, underlying: current, isPureGraphQLError: true };
      }
      visited.add(current);
      current = next;
    }

    // graphql@17's validateInputLiteral / validateInputValue wraps `undefined` returns from
    // custom scalars in `ensureGraphQLError(undefined)` -> `NonErrorThrown(undefined)` with no `path`.
    if (!Array.isArray(thrown.path) && isNonErrorUndefinedArtifact(current)) {
      return { base, underlying: thrown, isPureGraphQLError: true };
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

function buildMappedGraphQLError(
  GraphQLErrorCtor: GraphQLPeerModule['GraphQLError'],
  message: string,
  base: GraphQLError | undefined,
  extensions: Record<string, unknown>,
  originalError?: Error
): GraphQLError {
  return new GraphQLErrorCtor(message, {
    nodes: base?.nodes,
    source: base?.source,
    positions: base?.positions,
    path: base?.path,
    originalError,
    extensions,
  });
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
    // A resolver value that its field's type rejected: the message embeds the value.
    if (shouldMask && base?.path !== undefined && OUTPUT_VALUE_ERROR.test(underlying.message)) {
      console.error('GraphQL resolver error:', underlying);
      const extensions = { code: 'INTERNAL_SERVER_ERROR' };
      return buildMappedGraphQLError(GraphQLErrorCtor, MASKED_OUTPUT_VALUE_MESSAGE, base, extensions);
    }
    const outerMessage = isGraphQLErrorInstance(thrown, GraphQLErrorCtor) ? thrown.message : underlying.message;
    const baseExtensions = base?.extensions && Object.keys(base.extensions).length > 0 ? base.extensions : undefined;
    const rawExtensions = baseExtensions ?? underlying.extensions;
    const safeExtensions = stripStackFromExtensions(rawExtensions);
    return buildMappedGraphQLError(GraphQLErrorCtor, outerMessage, base, safeExtensions);
  }

  // 2. Response (e.g. thrown APIError.*): map HTTP status to GraphQL code and mask non-4xx when masking is on.
  if (underlying instanceof Response) {
    const status = underlying.status;
    const isClientError = status >= 400 && status < 500;
    const code = mapHttpStatusToGraphQLCode(status);
    let message: string;
    if (!isClientError && shouldMask) {
      console.error('GraphQL resolver error:', underlying);
      message = MASKED_ERROR_MESSAGE;
    } else {
      message = await extractResponseMessage(underlying);
    }
    const extensions = stripStackFromExtensions({ code, http: { status } });
    return buildMappedGraphQLError(GraphQLErrorCtor, message, base, extensions);
  }

  // 3. Branded VectorError (`Symbol.for('vector-framework.error')`): preserve 4xx client errors; mask non-4xx.
  if (isVectorError(underlying)) {
    const statusCode = underlying.statusCode;
    const isClientError =
      typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 500;
    const rawCode =
      typeof underlying.code === 'string' && underlying.code.length > 0 ? underlying.code : 'INTERNAL_SERVER_ERROR';
    const rawMessage =
      typeof underlying.message === 'string' ? underlying.message : formatUnknownErrorValue(underlying);
    let message: string;
    if (!isClientError && shouldMask) {
      console.error('GraphQL resolver error:', underlying);
      message = MASKED_ERROR_MESSAGE;
    } else {
      message = rawMessage;
    }
    const field = (underlying as { field?: unknown }).field;
    const extensions = stripStackFromExtensions({
      code: rawCode,
      ...(typeof field === 'string' ? { field } : {}),
    });
    return buildMappedGraphQLError(
      GraphQLErrorCtor,
      message,
      base,
      extensions,
      underlying instanceof Error ? underlying : undefined
    );
  }

  // 4. Anything else (generic Error, ENOENT, PostgresError, non-Error throw): log and mask in prod.
  console.error('GraphQL resolver error:', underlying);
  const message = shouldMask
    ? MASKED_ERROR_MESSAGE
    : underlying instanceof Error
      ? underlying.message
      : formatUnknownErrorValue(underlying);
  const extensions = stripStackFromExtensions({ code: 'INTERNAL_SERVER_ERROR' });
  return buildMappedGraphQLError(
    GraphQLErrorCtor,
    message,
    base,
    extensions,
    underlying instanceof Error ? underlying : undefined
  );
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
  const node = error.nodes?.[0];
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
