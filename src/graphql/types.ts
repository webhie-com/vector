import type { DocumentNode, GraphQLError, GraphQLFormattedError, GraphQLSchema, ValidationRule } from 'graphql';
import type { DefaultVectorTypes, VectorContext, VectorTypes } from '../types';
import type { AnyLoaderBatchFn, LoaderDefinitionSet } from './loaders';
import type { GraphQLPeerModule } from './require-peer';

export interface GraphQLLimits {
  depth?: number | false;
  tokens?: number | false;
  aliases?: number | false;
  directives?: number | false;
  selections?: number | false;
  bodyBytes?: number;
  executionMs?: number | false;
  /** Highest estimated operation cost accepted (default `10000`); `false` or `0` turns the cost limit off. */
  maxCost?: number | false;
  /** List size assumed for a list field without a `first`, `last` or `limit` argument (default `10`, at least `1`). */
  defaultListSize?: number;
}

export type GraphQLHandlerContext<TTypes extends VectorTypes = DefaultVectorTypes> =
  | VectorContext<TTypes>
  | { request: Request };

export type GraphQLFormatErrorFn<TTypes extends VectorTypes = DefaultVectorTypes> = (
  error: GraphQLError,
  ctx: VectorContext<TTypes>
) => GraphQLFormattedError;

export type GraphQLPreValidateHook = (
  document: DocumentNode,
  schema: GraphQLSchema
) => readonly GraphQLError[] | null | undefined | void;

export interface GraphQLHandlerExtensionHooks<TTypes extends VectorTypes = DefaultVectorTypes> {
  formatError?: GraphQLFormatErrorFn<TTypes>;
  maskErrors?: boolean | 'development';
  introspection?: boolean | 'development';
  preValidate?: GraphQLPreValidateHook;
}

export interface GraphQLHandlerOptions<TExtra = Record<string, never>, TTypes extends VectorTypes = DefaultVectorTypes>
  extends GraphQLHandlerExtensionHooks<TTypes> {
  schema: GraphQLSchema;
  context?: (ctx: VectorContext<TTypes>) => TExtra | Promise<TExtra>;
  loaders?: LoaderDefinitionSet<Record<string, AnyLoaderBatchFn>>;
  documentCache?: number;
  errorCache?: number;
  documentCacheMaxQueryBytes?: number;
  compiledExecution?: boolean;
  allowGet?: boolean;
  limits?: GraphQLLimits;
  validationRules?: readonly ValidationRule[];
  rootValue?: unknown;
  graphql?: GraphQLPeerModule;
}

export type GraphQLRequestHandler<TTypes extends VectorTypes = DefaultVectorTypes> = (
  ctx: GraphQLHandlerContext<TTypes>
) => Response | Promise<Response>;

export type { DefaultVectorTypes, VectorContext, VectorTypes };
