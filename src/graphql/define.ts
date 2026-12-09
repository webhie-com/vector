import type { DirectiveLocation, GraphQLArgumentConfig, GraphQLInputType, GraphQLResolveInfo } from 'graphql';
import type { GetAuthType, StandardSchemaV1, VectorContext, VectorTypes } from '../types';

export const GRAPHQL_SCALAR_SYMBOL = Symbol.for('vector-framework.graphql.scalar');
export const GRAPHQL_OBJECT_DEF_SYMBOL = Symbol.for('vector-framework.graphql.objectDef');
export const GRAPHQL_QUERY_DEF_SYMBOL = Symbol.for('vector-framework.graphql.queryDef');
export const GRAPHQL_MUTATION_DEF_SYMBOL = Symbol.for('vector-framework.graphql.mutationDef');
export const GRAPHQL_LIST_REF_SYMBOL = Symbol.for('vector-framework.graphql.listRef');
export const GRAPHQL_NULLABLE_REF_SYMBOL = Symbol.for('vector-framework.graphql.nullableRef');

export type DefaultGraphQLSchemaContext<TLoaders = unknown, TTypes extends VectorTypes = VectorTypes> = {
  readonly vector: VectorContext<TTypes>;
  readonly request: Request;
  readonly authUser?: GetAuthType<TTypes> | true;
  readonly loaders: TLoaders;
};

export interface DirectiveApplication {
  readonly name: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

export interface DirectiveArgDef {
  readonly type: GraphQLInputType;
  readonly defaultValue?: unknown;
  readonly description?: string;
  readonly deprecationReason?: string;
}

export interface DirectiveDef {
  readonly name: string;
  readonly description?: string;
  readonly locations: readonly (DirectiveLocation | `${DirectiveLocation}`)[];
  readonly args?: Readonly<Record<string, DirectiveArgDef | GraphQLArgumentConfig>>;
  readonly isRepeatable?: boolean;
}

export type FederationVersion = '2.0' | '2.3' | '2.7';

export interface FederationOptions {
  readonly version?: FederationVersion;
  readonly maxRepresentations?: number;
}

export type FederationKeyDef =
  | string
  | {
      readonly fields: string;
      readonly resolvable?: boolean;
    };

export type FederationFieldOverride =
  | string
  | {
      readonly from: string;
      readonly label?: string;
    };

export interface FederationFieldOptions {
  readonly external?: boolean;
  readonly requires?: string;
  readonly provides?: string;
  readonly shareable?: boolean;
  readonly override?: FederationFieldOverride;
  readonly inaccessible?: boolean;
  readonly tags?: readonly string[];
}

export type EntityReference<TParent = Record<string, unknown>> = (TParent extends Record<string, unknown>
  ? Partial<TParent>
  : Record<string, unknown>) & {
  readonly __typename: string;
  readonly [key: string]: unknown;
};

export interface ListTypeRef<T = unknown> {
  readonly [GRAPHQL_LIST_REF_SYMBOL]: true;
  readonly ofType: T;
}

export interface NullableTypeRef<T = unknown> {
  readonly [GRAPHQL_NULLABLE_REF_SYMBOL]: true;
  readonly ofType: T;
}

export interface ObjectDefLike {
  readonly [GRAPHQL_OBJECT_DEF_SYMBOL]: true;
  readonly name: string;
}

/**
 * Non-recursive output type reference constraint accepted by `query()`, `mutation()`,
 * `object.fields`, `listOf()`, and `nullable()`.
 */
export type OutputTypeRef =
  | StandardSchemaV1
  | ObjectDefLike
  | (() => unknown)
  | ListTypeRef<unknown>
  | NullableTypeRef<unknown>
  | { readonly '200': unknown };

export type InferInputType<TInput> = [TInput] extends [StandardSchemaV1]
  ? StandardSchemaV1.InferOutput<TInput>
  : Record<string, never>;

export type InferOutputType<TRef> = TRef extends { readonly '200': infer TInner }
  ? InferOutputType<TInner>
  : TRef extends ListTypeRef<infer TInner>
    ? InferOutputType<TInner>[]
    : TRef extends NullableTypeRef<infer TInner>
      ? InferOutputType<TInner> | null
      : TRef extends () => infer TInner
        ? InferOutputType<TInner>
        : TRef extends ObjectDef<infer TParent, never>
          ? TParent
          : TRef extends StandardSchemaV1
            ? StandardSchemaV1.InferOutput<TRef>
            : unknown;

export interface OperationFieldConfig<
  TContext,
  TInput extends StandardSchemaV1 | undefined,
  TOutput extends OutputTypeRef,
> {
  readonly schema?: {
    readonly input?: TInput;
    readonly output?: TOutput;
  };
  readonly output?: TOutput;
  readonly argTypes?: Readonly<Record<string, string>>;
  readonly auth?: boolean;
  readonly expose?: boolean;
  readonly description?: string;
  readonly deprecation?: string | boolean;
  readonly directives?: readonly DirectiveApplication[];
  /** Query cost of this field itself instead of `1` (see `limits.maxCost`); its children still count. */
  readonly cost?: number;
  /** List size assumed when the request gives no `first`, `last` or `limit` (instead of `limits.defaultListSize`). */
  readonly listSize?: number;
  readonly handler: (params: {
    args: InferInputType<TInput>;
    ctx: TContext;
  }) => InferOutputType<TOutput> | Promise<InferOutputType<TOutput>>;
}

export type QueryConfig<
  TContext,
  TInput extends StandardSchemaV1 | undefined,
  TOutput extends OutputTypeRef,
> = OperationFieldConfig<TContext, TInput, TOutput>;

export type MutationConfig<
  TContext,
  TInput extends StandardSchemaV1 | undefined,
  TOutput extends OutputTypeRef,
> = OperationFieldConfig<TContext, TInput, TOutput>;

export interface QueryDef<TContext = DefaultGraphQLSchemaContext, TArgs = unknown, TResult = unknown> {
  readonly [GRAPHQL_QUERY_DEF_SYMBOL]: true;
  readonly schema?: {
    readonly input?: StandardSchemaV1;
    readonly output?: OutputTypeRef;
  };
  readonly output?: OutputTypeRef;
  readonly argTypes?: Readonly<Record<string, string>>;
  readonly auth?: boolean;
  readonly expose?: boolean;
  readonly description?: string;
  readonly deprecation?: string | boolean;
  readonly directives?: readonly DirectiveApplication[];
  /** Query cost of this field itself instead of `1` (see `limits.maxCost`); its children still count. */
  readonly cost?: number;
  /** List size assumed when the request gives no `first`, `last` or `limit` (instead of `limits.defaultListSize`). */
  readonly listSize?: number;
  handler(params: { args: TArgs; ctx: TContext }): TResult | Promise<TResult>;
}

export interface MutationDef<TContext = DefaultGraphQLSchemaContext, TArgs = unknown, TResult = unknown> {
  readonly [GRAPHQL_MUTATION_DEF_SYMBOL]: true;
  readonly schema?: {
    readonly input?: StandardSchemaV1;
    readonly output?: OutputTypeRef;
  };
  readonly output?: OutputTypeRef;
  readonly argTypes?: Readonly<Record<string, string>>;
  readonly auth?: boolean;
  readonly expose?: boolean;
  readonly description?: string;
  readonly deprecation?: string | boolean;
  readonly directives?: readonly DirectiveApplication[];
  /** Query cost of this field itself instead of `1` (see `limits.maxCost`); its children still count. */
  readonly cost?: number;
  /** List size assumed when the request gives no `first`, `last` or `limit` (instead of `limits.defaultListSize`). */
  readonly listSize?: number;
  handler(params: { args: TArgs; ctx: TContext }): TResult | Promise<TResult>;
}

export interface ObjectFieldDef<
  TParent = unknown,
  TContext = DefaultGraphQLSchemaContext,
  TArgs = Record<string, unknown>,
> extends FederationFieldOptions {
  readonly schema?: {
    readonly input?: StandardSchemaV1;
    readonly output?: OutputTypeRef;
  };
  readonly output?: OutputTypeRef;
  readonly argTypes?: Readonly<Record<string, string>>;
  readonly auth?: boolean;
  readonly expose?: boolean;
  readonly description?: string;
  readonly deprecation?: string | boolean;
  readonly directives?: readonly DirectiveApplication[];
  /** Query cost of this field itself instead of `1` (see `limits.maxCost`); its children still count. */
  readonly cost?: number;
  /** List size assumed when the request gives no `first`, `last` or `limit` (instead of `limits.defaultListSize`). */
  readonly listSize?: number;
  handler?(params: { parent: TParent; args: TArgs; ctx: TContext }): unknown;
}

export interface ObjectConfig<
  TSchema extends StandardSchemaV1 | undefined = undefined,
  TContext = DefaultGraphQLSchemaContext,
> {
  readonly name: string;
  readonly schema?: TSchema;
  readonly description?: string;
  readonly fieldTypes?: Readonly<Record<string, string>>;
  readonly directives?: readonly DirectiveApplication[];
  readonly isTypeOf?: (value: unknown, ctx: TContext, info?: GraphQLResolveInfo) => boolean | Promise<boolean>;
  readonly keys?: FederationKeyDef | readonly FederationKeyDef[];
  readonly external?: boolean;
  readonly externalFields?: readonly string[];
  readonly shareable?: boolean;
  readonly inaccessible?: boolean;
  readonly tags?: readonly string[];
  readonly resolveReference?: (params: {
    ref: EntityReference<
      TSchema extends StandardSchemaV1 ? StandardSchemaV1.InferOutput<TSchema> : Record<string, unknown>
    >;
    ctx: TContext;
  }) => unknown;
  readonly fields?: Readonly<
    Record<
      string,
      ObjectFieldDef<
        TSchema extends StandardSchemaV1 ? StandardSchemaV1.InferOutput<TSchema> : Record<string, unknown>,
        TContext
      >
    >
  >;
}

export interface ObjectDef<TParent = unknown, TContext = DefaultGraphQLSchemaContext> extends ObjectDefLike {
  readonly schema?: StandardSchemaV1;
  readonly description?: string;
  readonly fieldTypes?: Readonly<Record<string, string>>;
  readonly directives?: readonly DirectiveApplication[];
  isTypeOf?(value: unknown, ctx: TContext, info?: GraphQLResolveInfo): boolean | Promise<boolean>;
  readonly keys?: FederationKeyDef | readonly FederationKeyDef[];
  readonly external?: boolean;
  readonly externalFields?: readonly string[];
  readonly shareable?: boolean;
  readonly inaccessible?: boolean;
  readonly tags?: readonly string[];
  resolveReference?(params: { ref: EntityReference<TParent>; ctx: TContext }): unknown;
  readonly fields?: Readonly<Record<string, ObjectFieldDef<TParent, TContext>>>;
  /** Phantom type carrier preserving `TParent` and bivariant `TContext`. */
  readonly _parent?: TParent;
  _ctx?(ctx: TContext): void;
}

interface JsonSchemaLikeConverter {
  readonly input?: (options: {
    readonly target: string;
    readonly libraryOptions?: Record<string, unknown>;
  }) => Record<string, unknown>;
  readonly output?: (options: {
    readonly target: string;
    readonly libraryOptions?: Record<string, unknown>;
  }) => Record<string, unknown>;
}

function attachGraphqlTypeToJsonSchema(raw: Record<string, unknown>, name: string): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...raw, graphqlType: name };
  }
  return raw;
}

function wrapStandardWithScalar(standard: Record<string, unknown>, name: string): Record<string, unknown> {
  const jsonSchema = standard.jsonSchema as JsonSchemaLikeConverter | undefined;
  if (!jsonSchema || typeof jsonSchema !== 'object') {
    return standard;
  }

  const wrappedConverter: Record<string, unknown> = { ...jsonSchema };
  if (typeof jsonSchema.input === 'function') {
    const origInput = jsonSchema.input.bind(jsonSchema);
    wrappedConverter.input = (opts: { readonly target: string; readonly libraryOptions?: Record<string, unknown> }) =>
      attachGraphqlTypeToJsonSchema(origInput(opts), name);
  }
  if (typeof jsonSchema.output === 'function') {
    const origOutput = jsonSchema.output.bind(jsonSchema);
    wrappedConverter.output = (opts: { readonly target: string; readonly libraryOptions?: Record<string, unknown> }) =>
      attachGraphqlTypeToJsonSchema(origOutput(opts), name);
  }

  return {
    ...standard,
    jsonSchema: wrappedConverter,
  };
}

/**
 * Annotates any Standard Schema (Zod v4, ArkType v2, or custom/Valibot) with a
 * GraphQL scalar name while preserving the exact TypeScript type `T`.
 */
export function gqlScalar<T>(schema: T, name: string): T {
  if (schema === null || schema === undefined || (typeof schema !== 'object' && typeof schema !== 'function')) {
    return schema;
  }

  // Zod v4: immutable `.meta({ graphqlType })` copy preserving exact TS type and chaining
  const maybeMeta = (schema as { meta?: unknown }).meta;
  if (typeof maybeMeta === 'function') {
    return (maybeMeta as (metadata: Record<string, unknown>) => T).call(schema, { graphqlType: name });
  }

  // ArkType v2: immutable `.configure({ graphqlType })` copy preserving exact TS type
  const maybeConfigure = (schema as { configure?: unknown }).configure;
  if (typeof maybeConfigure === 'function') {
    return (maybeConfigure as (config: Record<string, unknown>) => T).call(schema, { graphqlType: name });
  }

  // Fallback for other Standard Schema libraries: non-mutating clone/proxy with Symbol + JSON Schema wrapper
  const existingStandard = (schema as Record<string, unknown>)['~standard'];
  const wrappedStandard =
    existingStandard && typeof existingStandard === 'object'
      ? wrapStandardWithScalar(existingStandard as Record<string, unknown>, name)
      : undefined;

  if (typeof schema === 'function') {
    const origFn = schema as unknown as ((...args: unknown[]) => unknown) & (new (...args: unknown[]) => object);
    // Proxy a fresh extensible forwarding function instead of `schema` directly so
    // ES Proxy `[[Get]]` invariants are never violated when `schema` is `Object.freeze()`d.
    const forwarder = function (this: unknown, ...args: unknown[]): unknown {
      return origFn.apply(this, args);
    };
    return new Proxy(forwarder, {
      apply(_target, thisArg, argArray) {
        return Reflect.apply(origFn, thisArg, argArray);
      },
      construct(_target, argArray, newTarget) {
        return Reflect.construct(origFn, argArray, newTarget === forwarder ? origFn : newTarget);
      },
      get(_target, prop) {
        if (prop === GRAPHQL_SCALAR_SYMBOL) {
          return name;
        }
        if (prop === '~standard' && wrappedStandard !== undefined) {
          return wrappedStandard;
        }
        return Reflect.get(origFn, prop, origFn);
      },
      has(_target, prop) {
        if (prop === GRAPHQL_SCALAR_SYMBOL) {
          return true;
        }
        return Reflect.has(origFn, prop);
      },
      getPrototypeOf() {
        return Reflect.getPrototypeOf(origFn);
      },
      ownKeys(target) {
        const keys = Reflect.ownKeys(origFn);
        for (const targetKey of Reflect.ownKeys(target)) {
          const desc = Reflect.getOwnPropertyDescriptor(target, targetKey);
          if (desc && !desc.configurable && !keys.includes(targetKey)) {
            keys.push(targetKey);
          }
        }
        return keys;
      },
      getOwnPropertyDescriptor(target, prop) {
        const targetDesc = Reflect.getOwnPropertyDescriptor(target, prop);
        if (targetDesc && !targetDesc.configurable) {
          return targetDesc;
        }
        if (prop === GRAPHQL_SCALAR_SYMBOL) {
          return { value: name, enumerable: false, configurable: true, writable: false };
        }
        if (prop === '~standard' && wrappedStandard !== undefined) {
          return { value: wrappedStandard, enumerable: true, configurable: true, writable: false };
        }
        const origDesc = Reflect.getOwnPropertyDescriptor(origFn, prop);
        if (origDesc) {
          return { ...origDesc, configurable: true };
        }
        return targetDesc;
      },
    }) as unknown as T;
  }

  const descriptors = Object.getOwnPropertyDescriptors(schema) as Record<PropertyKey, PropertyDescriptor>;

  descriptors[GRAPHQL_SCALAR_SYMBOL] = {
    value: name,
    enumerable: false,
    configurable: true,
    writable: false,
  };

  if (wrappedStandard !== undefined) {
    descriptors['~standard'] = {
      value: wrappedStandard,
      enumerable: true,
      configurable: true,
      writable: false,
    };
  }

  const cloned = Object.create(Object.getPrototypeOf(schema) as object | null, descriptors);
  return cloned as T;
}

/**
 * Convenience helper equivalent to `gqlScalar(schema, 'ID')`.
 */
export function gqlId<T>(schema: T): T {
  return gqlScalar(schema, 'ID');
}

/**
 * Wraps an `ObjectDef`, lazy thunk `() => ObjectDef`, Standard Schema, or nested
 * combinator as a GraphQL list type (`[T!]!`).
 */
export function listOf<T extends OutputTypeRef>(ofType: T): ListTypeRef<T> {
  return Object.freeze({
    [GRAPHQL_LIST_REF_SYMBOL]: true as const,
    ofType,
  });
}

/**
 * Marks an `ObjectDef`, lazy thunk `() => ObjectDef`, Standard Schema, or `listOf(...)`
 * combinator as nullable in GraphQL.
 */
export function nullable<T extends OutputTypeRef>(ofType: T): NullableTypeRef<T> {
  return Object.freeze({
    [GRAPHQL_NULLABLE_REF_SYMBOL]: true as const,
    ofType,
  });
}

/**
 * Defines a typed GraphQL `Query` field for `createSchema`.
 */
export function query<
  TInput extends StandardSchemaV1 | undefined = undefined,
  TOutput extends OutputTypeRef = OutputTypeRef,
  TContext = DefaultGraphQLSchemaContext,
>(
  config: QueryConfig<TContext, TInput, TOutput>
): QueryDef<TContext, InferInputType<TInput>, InferOutputType<TOutput>> {
  return {
    ...config,
    [GRAPHQL_QUERY_DEF_SYMBOL]: true as const,
  } as unknown as QueryDef<TContext, InferInputType<TInput>, InferOutputType<TOutput>>;
}

/**
 * Defines a typed GraphQL `Mutation` field for `createSchema`.
 */
export function mutation<
  TInput extends StandardSchemaV1 | undefined = undefined,
  TOutput extends OutputTypeRef = OutputTypeRef,
  TContext = DefaultGraphQLSchemaContext,
>(
  config: MutationConfig<TContext, TInput, TOutput>
): MutationDef<TContext, InferInputType<TInput>, InferOutputType<TOutput>> {
  return {
    ...config,
    [GRAPHQL_MUTATION_DEF_SYMBOL]: true as const,
  } as unknown as MutationDef<TContext, InferInputType<TInput>, InferOutputType<TOutput>>;
}

/**
 * Defines a named GraphQL object type (with optional schema, relational/computed/hidden
 * fields, directives, and Federation v2 entity annotations) for `createSchema`.
 */
export function object<
  TSchema extends StandardSchemaV1 | undefined = undefined,
  TContext = DefaultGraphQLSchemaContext,
>(
  config: ObjectConfig<TSchema, TContext>
): ObjectDef<
  TSchema extends StandardSchemaV1 ? StandardSchemaV1.InferOutput<TSchema> : Record<string, unknown>,
  TContext
> {
  return {
    ...config,
    [GRAPHQL_OBJECT_DEF_SYMBOL]: true as const,
  } as unknown as ObjectDef<
    TSchema extends StandardSchemaV1 ? StandardSchemaV1.InferOutput<TSchema> : Record<string, unknown>,
    TContext
  >;
}

export function isListTypeRef(value: unknown): value is ListTypeRef {
  return (
    value !== null && typeof value === 'object' && (value as Record<symbol, unknown>)[GRAPHQL_LIST_REF_SYMBOL] === true
  );
}

export function isNullableTypeRef(value: unknown): value is NullableTypeRef {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as Record<symbol, unknown>)[GRAPHQL_NULLABLE_REF_SYMBOL] === true
  );
}

export function isObjectDef(value: unknown): value is ObjectDef {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as Record<symbol, unknown>)[GRAPHQL_OBJECT_DEF_SYMBOL] === true
  );
}
