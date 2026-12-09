import type { GraphQLSchema } from 'graphql';
import type { DefaultVectorTypes, GetAuthType, VectorContext, VectorTypes } from '../types';
import type { AnyLoaderBatchFn, LoaderDefinitionSet } from './loaders';
import type { GraphQLHandlerContext, GraphQLHandlerOptions } from './types';

/**
 * Cross-bundle symbol used to attach default loader definitions (from `defineLoaders`)
 * onto a `GraphQLSchema` so `createGraphQLHandler` auto-wires fresh per-request loaders.
 */
export const GRAPHQL_LOADERS_SYMBOL = Symbol.for('vector-framework.graphql.loaders');

export type GraphQLResolverContext<
  TExtra = Record<string, never>,
  TTypes extends VectorTypes = DefaultVectorTypes,
  TLoaders = unknown,
> = TExtra & {
  vector: VectorContext<TTypes>;
  request: Request;
  authUser?: GetAuthType<TTypes> | true;
  loaders: TLoaders;
};

export interface LoaderDefinitionSetLike<TLoaders = unknown> {
  create(): TLoaders;
}

/**
 * Fixed-shape default resolver context (zero object spread / zero polymorphic hidden-class
 * churn on the hot path when `options.context` is omitted). Fields are always initialized
 * once in constructor order: `vector`, `request`, `authUser`, `loaders`.
 */
export class DefaultGraphQLResolverContext<TTypes extends VectorTypes = DefaultVectorTypes, TLoaders = unknown> {
  readonly vector: VectorContext<TTypes>;
  readonly request: Request;
  readonly authUser: GetAuthType<TTypes> | true | undefined;
  readonly loaders: TLoaders;

  constructor(
    vector: VectorContext<TTypes>,
    request: Request,
    authUser: GetAuthType<TTypes> | true | undefined,
    loaders: TLoaders
  ) {
    this.vector = vector;
    this.request = request;
    this.authUser = authUser;
    this.loaders = loaders;
  }
}

function isThenable<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function isLoaderDefinitionSet(value: unknown): value is LoaderDefinitionSetLike {
  return value !== null && typeof value === 'object' && typeof (value as { create?: unknown }).create === 'function';
}

/**
 * Resolves the loader definitions for a schema: explicit `options.loaders` take
 * precedence over loader definitions attached via `GRAPHQL_LOADERS_SYMBOL`.
 */
export function resolveSchemaLoaderDefs(
  schema: GraphQLSchema,
  explicitLoaders?: LoaderDefinitionSet<Record<string, AnyLoaderBatchFn>> | LoaderDefinitionSetLike
): LoaderDefinitionSetLike | undefined {
  if (explicitLoaders !== undefined) {
    return isLoaderDefinitionSet(explicitLoaders) ? explicitLoaders : undefined;
  }
  if (schema && typeof schema === 'object') {
    const attached = (schema as unknown as Record<symbol, unknown>)[GRAPHQL_LOADERS_SYMBOL];
    if (isLoaderDefinitionSet(attached)) {
      return attached;
    }
  }
  return undefined;
}

function readAuthUser<TTypes extends VectorTypes>(
  vectorCtx: GraphQLHandlerContext<TTypes>
): GetAuthType<TTypes> | true | undefined {
  return (vectorCtx as { authUser?: GetAuthType<TTypes> | true }).authUser;
}

function mergeResolverContext<TExtra, TTypes extends VectorTypes, TLoaders>(
  vectorCtx: GraphQLHandlerContext<TTypes>,
  extra: unknown,
  defaultLoaders: TLoaders
): GraphQLResolverContext<TExtra, TTypes, TLoaders> {
  const vector = vectorCtx as VectorContext<TTypes>;
  const request = vectorCtx.request;
  const authUser = readAuthUser(vectorCtx);

  if (extra === null || extra === undefined || typeof extra !== 'object' || Array.isArray(extra)) {
    return new DefaultGraphQLResolverContext(
      vector,
      request,
      authUser,
      defaultLoaders
    ) as unknown as GraphQLResolverContext<TExtra, TTypes, TLoaders>;
  }

  const extraRecord = extra as Record<string, unknown>;
  const hasExplicitLoaders =
    Object.prototype.hasOwnProperty.call(extraRecord, 'loaders') && extraRecord.loaders !== undefined;
  const loaders = (hasExplicitLoaders ? extraRecord.loaders : defaultLoaders) as TLoaders;

  return {
    ...extraRecord,
    vector,
    request,
    authUser,
    loaders,
  } as unknown as GraphQLResolverContext<TExtra, TTypes, TLoaders>;
}

/**
 * Builds the per-request GraphQL resolver context with fresh per-request loaders.
 *
 * - Returns `DefaultGraphQLResolverContext` synchronously when `options.context` is omitted.
 * - Keeps synchronous `options.context()` callbacks zero-Promise-hop.
 * - Enforces framework-key precedence (`vector`, `request`, `authUser` always win over user keys).
 * - Allows user `extra.loaders` (own non-undefined property) to override auto-wired `defaultLoaders`.
 */
export function buildGraphQLResolverContext<
  TExtra = Record<string, never>,
  TTypes extends VectorTypes = DefaultVectorTypes,
  TLoaders = unknown,
>(
  vectorCtx: GraphQLHandlerContext<TTypes>,
  options?: Pick<GraphQLHandlerOptions<TExtra, TTypes>, 'context'>,
  loaderDefs?: LoaderDefinitionSetLike<TLoaders>
): GraphQLResolverContext<TExtra, TTypes, TLoaders> | Promise<GraphQLResolverContext<TExtra, TTypes, TLoaders>> {
  const defaultLoaders = (loaderDefs ? loaderDefs.create() : undefined) as TLoaders;
  const contextFn = options?.context;

  if (!contextFn) {
    return new DefaultGraphQLResolverContext(
      vectorCtx as VectorContext<TTypes>,
      vectorCtx.request,
      readAuthUser(vectorCtx),
      defaultLoaders
    ) as unknown as GraphQLResolverContext<TExtra, TTypes, TLoaders>;
  }

  const extraOrPromise = contextFn(vectorCtx as VectorContext<TTypes>);
  if (isThenable<TExtra>(extraOrPromise)) {
    return Promise.resolve(extraOrPromise).then((extra) =>
      mergeResolverContext<TExtra, TTypes, TLoaders>(vectorCtx, extra, defaultLoaders)
    );
  }

  return mergeResolverContext<TExtra, TTypes, TLoaders>(vectorCtx, extraOrPromise, defaultLoaders);
}
