import type { GraphQLError, GraphQLResolveInfo } from 'graphql';
import { ConfigurationError } from '../errors';
import type { StandardSchemaV1 } from '../types';
import { extractThrownIssues, normalizeValidationIssues } from '../utils/schema-validation';
import { resolveDevFlag } from './env';
import { GRAPHQL_NO_INFO_SYMBOL } from './executor';
import { requireGraphqlPeer } from './require-peer';

export type WithArgsResolver<TArgs, TParent = unknown, TContext = unknown, TResult = unknown> = (
  parent: TParent,
  args: TArgs,
  ctx: TContext,
  info: GraphQLResolveInfo
) => TResult;

export type WrappedArgsResolver<TParent = unknown, TContext = unknown, TResult = unknown> = (
  parent: TParent,
  args: Record<string, unknown>,
  ctx: TContext,
  info: GraphQLResolveInfo
) => TResult | Promise<Awaited<TResult>>;

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    value !== undefined &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function createBadUserInputError(issues: readonly unknown[], ctx: unknown): GraphQLError {
  const includeRaw = resolveDevFlag('development', ctx);
  const normalizedIssues = normalizeValidationIssues(issues, includeRaw);
  const gql = requireGraphqlPeer();
  return new gql.GraphQLError('Invalid arguments', {
    extensions: {
      code: 'BAD_USER_INPUT',
      issues: normalizedIssues,
    },
  });
}

function unwrapStandardResult<TOutput>(result: unknown, ctx: unknown): TOutput {
  if (result === null || result === undefined || typeof result !== 'object') {
    throw createBadUserInputError([{ message: 'Invalid validation result' }], ctx);
  }

  // Note: Check `.issues` BEFORE `Array.isArray(result)` because ArkType's `ArkErrors`
  // extends `Array` while exposing Standard Schema `.issues`.
  const record = result as { issues?: unknown; value?: unknown };
  if (Array.isArray(record.issues)) {
    throw createBadUserInputError(record.issues, ctx);
  }
  if (record.issues !== undefined || Array.isArray(result)) {
    throw createBadUserInputError([{ message: 'Invalid validation result' }], ctx);
  }

  return record.value as TOutput;
}

function mapThrownValidationError(error: unknown, ctx: unknown): never {
  const thrownIssues = extractThrownIssues(error);
  if (thrownIssues !== null) {
    throw createBadUserInputError(thrownIssues, ctx);
  }
  // C10 Security Rule: unexpected non-validation errors (e.g. DB error inside `.refine()`)
  // MUST be re-thrown unchanged so `toGraphQLError` masks them in production.
  throw error;
}

/**
 * Wraps a GraphQL field resolver with sync-first Standard Schema argument validation.
 *
 * - Sync fast path: if `inputSchema['~standard'].validate(args)` returns a non-thenable
 *   result and `resolver` is synchronous, executes with ZERO Promise allocation.
 * - Async path: if `validate(args)` returns a Promise/thenable (e.g. Zod `.refine(async ...)`,
 *   Valibot `pipeAsync`), awaits validation before invoking `resolver`.
 * - Validation failures throw `GraphQLError` with `extensions.code = 'BAD_USER_INPUT'` and
 *   normalized `issues` (including `raw` only when dev mode is active).
 * - Unexpected non-validation exceptions thrown/rejected by `validate(args)` are re-thrown
 *   unchanged so error masking protects internal details in production.
 */
export function withArgs<TSchema extends StandardSchemaV1, TParent = unknown, TContext = unknown, TResult = unknown>(
  inputSchema: TSchema,
  resolver: WithArgsResolver<StandardSchemaV1.InferOutput<TSchema>, TParent, TContext, TResult>
): WrappedArgsResolver<TParent, TContext, TResult> {
  const standard = (inputSchema as unknown as { '~standard'?: { validate?: unknown; version?: unknown } })?.[
    '~standard'
  ];
  if (!standard || typeof standard !== 'object' || typeof standard.validate !== 'function') {
    throw new ConfigurationError('withArgs requires a valid Standard Schema v1 input schema.');
  }
  if (typeof resolver !== 'function') {
    throw new ConfigurationError('withArgs requires a resolver function.');
  }

  const validate = standard.validate as (value: unknown) => unknown;

  const wrapped: WrappedArgsResolver<TParent, TContext, TResult> = (parent, args, ctx, info) => {
    let rawResult: unknown;
    try {
      rawResult = validate(args);
    } catch (error) {
      mapThrownValidationError(error, ctx);
    }

    if (isPromiseLike<unknown>(rawResult)) {
      return Promise.resolve(rawResult).then(
        (resolved) => {
          const validated = unwrapStandardResult<StandardSchemaV1.InferOutput<TSchema>>(resolved, ctx);
          return resolver(parent, validated, ctx, info) as Awaited<TResult>;
        },
        (error: unknown) => {
          mapThrownValidationError(error, ctx);
        }
      );
    }

    const validated = unwrapStandardResult<StandardSchemaV1.InferOutput<TSchema>>(rawResult, ctx);
    return resolver(parent, validated, ctx, info);
  };

  if ((resolver as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL] === true) {
    (wrapped as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL] = true;
  }

  return wrapped;
}
