import type {
  DirectiveLocation,
  GraphQLArgumentConfig,
  GraphQLDirective,
  GraphQLEnumType,
  GraphQLEnumValueConfigMap,
  GraphQLFieldConfig,
  GraphQLFieldConfigArgumentMap,
  GraphQLFieldConfigMap,
  GraphQLFieldResolver,
  GraphQLInputFieldConfigMap,
  GraphQLInputObjectType,
  GraphQLInputType,
  GraphQLNamedType,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLResolveInfo,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLTypeResolver,
  GraphQLUnionType,
} from 'graphql';
import { ConfigurationError } from '../errors';
import { isPlainObject, type JsonSchema, stableStringify } from '../openapi/schema-normalize';
import type { DefaultVectorTypes, StandardSchemaV1 } from '../types';
import { logger } from '../utils/logger';
import { GRAPHQL_LOADERS_SYMBOL, type LoaderDefinitionSetLike } from './context';
import {
  type DefaultGraphQLSchemaContext,
  type DirectiveApplication,
  type DirectiveDef,
  type FederationOptions,
  GRAPHQL_LIST_REF_SYMBOL,
  GRAPHQL_NULLABLE_REF_SYMBOL,
  GRAPHQL_OBJECT_DEF_SYMBOL,
  GRAPHQL_SCALAR_SYMBOL,
  isListTypeRef,
  isNullableTypeRef,
  isObjectDef,
  type MutationDef,
  type ObjectDef,
  type ObjectFieldDef,
  type QueryDef,
} from './define';
import { resolveDevFlag } from './env';
import { GRAPHQL_NO_INFO_SYMBOL } from './executor';
import {
  assertFederationVersionSupports,
  buildFederationArtifacts,
  buildFieldFederationDirectives,
  buildObjectFederationDirectives,
  FEDERATION_INTERNAL_TYPE_NAMES,
  type FederationEntityEntry,
  type NormalizedFederationKey,
  normalizeFederationKeys,
  normalizeFederationOptions,
} from './federation';
import { type GraphQLPeerModule, requireGraphqlPeer } from './require-peer';
import { withArgs } from './with-args';

const GRAPHQL_NAME_REGEX = /^[_A-Za-z][_0-9A-Za-z]*$/;
const FORBIDDEN_ENUM_VALUES = new Set<string>(['true', 'false', 'null']);
const BUILTIN_SCALAR_NAMES = new Set<string>(['String', 'Int', 'Float', 'Boolean', 'ID']);
const FINGERPRINT_IGNORED_KEYS = new Set<string>([
  '$schema',
  '$id',
  'id',
  '$defs',
  'definitions',
  '$comment',
  'description',
  'examples',
  'example',
]);
const DEFS_PREFIXES = ['#/$defs/', '#/definitions/'] as const;
const DEFAULT_DEPRECATION_REASON = 'No longer supported';
// GraphQL `Int` is a signed 32-bit integer.
const GRAPHQL_INT_MIN = -(2 ** 31);
const GRAPHQL_INT_MAX = 2 ** 31 - 1;

export interface CreateSchemaOptions<
  TLoaders = unknown,
  TContext = DefaultGraphQLSchemaContext<TLoaders, DefaultVectorTypes>,
> {
  readonly query?: Readonly<Record<string, QueryDef<TContext, never, unknown>>>;
  readonly mutation?: Readonly<Record<string, MutationDef<TContext, never, unknown>>>;
  readonly objects?: readonly ObjectDef<unknown, TContext>[] | Readonly<Record<string, ObjectDef<unknown, TContext>>>;
  readonly scalars?: readonly GraphQLScalarType[] | Readonly<Record<string, GraphQLScalarType>>;
  readonly directives?: readonly (DirectiveDef | GraphQLDirective)[];
  readonly schemaDirectives?: readonly DirectiveApplication[];
  readonly loaders?: LoaderDefinitionSetLike<TLoaders>;
  readonly jsonScalar?: boolean;
  readonly federation?: boolean | FederationOptions;
  readonly resolveType?: Readonly<Record<string, GraphQLTypeResolver<unknown, TContext>>>;
}

interface UnwrappedNode {
  readonly node: JsonSchema;
  readonly isNullable: boolean;
  readonly graphqlType?: string;
  readonly description?: string;
  readonly title?: string;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
}

interface RefScope {
  readonly root: JsonSchema;
  readonly defs: ReadonlyMap<string, JsonSchema>;
  readonly refCache: Map<string, GraphQLNamedType>;
  readonly refFps: Map<string, string>;
}

interface RegisteredObjectRecord {
  readonly def: ObjectDef;
  readonly name: string;
  readonly objectType: GraphQLObjectType;
  readonly rootSchemaJson: JsonSchema | null;
  readonly schemaJson: JsonSchema | null;
  readonly schemaDefs: ReadonlyMap<string, JsonSchema>;
  readonly rootRefs: readonly string[];
  readonly fingerprint: string | null;
  readonly keys: readonly NormalizedFederationKey[];
  readonly isResolvableEntity: boolean;
}

interface PreparedObjectField {
  readonly fieldName: string;
  readonly location: string;
  readonly hintBase: string;
  readonly type: GraphQLOutputType;
  readonly override: ObjectFieldDef | undefined;
  readonly description: string | undefined;
  readonly deprecationReason: string | undefined;
  readonly directives: readonly DirectiveApplication[];
}

interface NamedTypeEntry {
  readonly type: GraphQLNamedType;
  readonly fingerprint: string | null;
  readonly namespace: 'output' | 'input' | 'enum' | 'scalar';
}

function assertValidGraphQLName(name: string, kind: string, location: string): void {
  if (typeof name !== 'string' || !GRAPHQL_NAME_REGEX.test(name)) {
    throw new ConfigurationError(
      `[createSchema] ${location}: invalid GraphQL ${kind} name "${String(name)}". Names must match /^[_A-Za-z][_0-9A-Za-z]*$/.`
    );
  }
  if (name.startsWith('__')) {
    throw new ConfigurationError(
      `[createSchema] ${location}: invalid GraphQL ${kind} name "${name}". Names starting with "__" are reserved for GraphQL introspection.`
    );
  }
}

function assertValidEnumValue(value: unknown, location: string): string {
  if (typeof value !== 'string') {
    throw new ConfigurationError(
      `[createSchema] ${location}: GraphQL enum values must be strings, received ${typeof value} (${JSON.stringify(value)}).`
    );
  }
  if (FORBIDDEN_ENUM_VALUES.has(value)) {
    throw new ConfigurationError(
      `[createSchema] ${location}: invalid GraphQL enum value "${value}". GraphQL forbids "true", "false", and "null" as enum values.`
    );
  }
  assertValidGraphQLName(value, 'enum value', location);
  return value;
}

function pascalCase(value: string): string {
  const parts = value
    .replace(/[^A-Za-z0-9_]+/g, ' ')
    .trim()
    .split(/[\s_]+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return 'Anonymous';
  }
  return parts.map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join('');
}

function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  if (value === null || value === undefined || (typeof value !== 'object' && typeof value !== 'function')) {
    return false;
  }
  const std = (value as Record<string, unknown>)['~standard'];
  return isPlainObject(std) && std.version === 1 && typeof std.validate === 'function';
}

function unwrapOutputSpec(spec: unknown): unknown {
  if (
    isPlainObject(spec) &&
    '200' in spec &&
    !(GRAPHQL_OBJECT_DEF_SYMBOL in spec) &&
    !(GRAPHQL_LIST_REF_SYMBOL in spec) &&
    !(GRAPHQL_NULLABLE_REF_SYMBOL in spec) &&
    !('~standard' in spec)
  ) {
    return spec['200'];
  }
  return spec;
}

function resolveDeprecationReason(deprecation: string | boolean | undefined): string | undefined {
  if (deprecation === true) {
    return DEFAULT_DEPRECATION_REASON;
  }
  if (typeof deprecation === 'string') {
    return deprecation;
  }
  return undefined;
}

function validateDirectivesList(
  directives: readonly DirectiveApplication[] | undefined,
  location: string
): DirectiveApplication[] {
  if (!directives || directives.length === 0) {
    return [];
  }
  const validated: DirectiveApplication[] = [];
  for (const app of directives) {
    if (!isPlainObject(app) || typeof app.name !== 'string') {
      throw new ConfigurationError(`[createSchema] ${location}: directive application must have a string "name".`);
    }
    assertValidGraphQLName(app.name, 'directive', location);
    if (app.args !== undefined) {
      if (!isPlainObject(app.args)) {
        throw new ConfigurationError(
          `[createSchema] ${location}: directive "@${app.name}" args must be a plain object.`
        );
      }
      for (const argName of Object.keys(app.args)) {
        assertValidGraphQLName(argName, 'directive argument', `${location} (@${app.name})`);
      }
    }
    validated.push(app);
  }
  return validated;
}

/**
 * A field's `extensions`: its directives and its query cost overrides, which `graphql()` reads
 * (and validates) as `extensions.cost` / `extensions.listSize`.
 */
function fieldExtensions(
  directives: readonly DirectiveApplication[],
  def: { readonly cost?: number; readonly listSize?: number } | undefined
): Record<string, unknown> | undefined {
  const extensions: Record<string, unknown> = {};
  if (directives.length > 0) {
    extensions.directives = directives;
  }
  if (def?.cost !== undefined) {
    extensions.cost = def.cost;
  }
  if (def?.listSize !== undefined) {
    extensions.listSize = def.listSize;
  }
  return Object.keys(extensions).length > 0 ? extensions : undefined;
}

function extractTopLevelKeyFields(keys: readonly NormalizedFederationKey[]): string[] {
  const fields: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    // Strip nested selection blocks `{ ... }` and collect top-level field identifiers.
    let depth = 0;
    let token = '';
    const flush = (): void => {
      if (token.length > 0 && depth === 0 && GRAPHQL_NAME_REGEX.test(token) && !seen.has(token)) {
        seen.add(token);
        fields.push(token);
      }
      token = '';
    };
    for (let i = 0; i < key.fields.length; i += 1) {
      const ch = key.fields[i];
      if (ch === '{') {
        flush();
        depth += 1;
      } else if (ch === '}') {
        flush();
        depth = Math.max(0, depth - 1);
      } else if (ch && /[A-Za-z0-9_]/.test(ch)) {
        if (depth === 0) {
          token += ch;
        }
      } else {
        flush();
      }
    }
    flush();
  }
  return fields;
}

function extractDefsMap(root: JsonSchema): Map<string, JsonSchema> {
  const defs = new Map<string, JsonSchema>();
  for (const key of ['$defs', 'definitions'] as const) {
    const container = root[key];
    if (isPlainObject(container)) {
      for (const [name, def] of Object.entries(container)) {
        if (isPlainObject(def) && !defs.has(name)) {
          defs.set(name, def);
        }
      }
    }
  }
  return defs;
}

function decodeRefSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveLocalRefTarget(
  ref: string,
  root: JsonSchema,
  defs: ReadonlyMap<string, JsonSchema>
): JsonSchema | null {
  if (ref === '#') {
    return root;
  }
  for (const prefix of DEFS_PREFIXES) {
    if (ref.startsWith(prefix)) {
      const localName = decodeRefSegment(ref.slice(prefix.length));
      return defs.get(localName) ?? null;
    }
  }
  return null;
}

function normalizeNodeForFingerprint(
  value: unknown,
  root: JsonSchema,
  defs: ReadonlyMap<string, JsonSchema>,
  ancestors: Map<object, number>,
  depth: number
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeNodeForFingerprint(item, root, defs, ancestors, depth + 1));
  }
  if (!isPlainObject(value)) {
    return value;
  }

  const existingDepth = ancestors.get(value);
  if (existingDepth !== undefined) {
    return { $circularDepth: depth - existingDepth };
  }

  if (typeof value.$ref === 'string') {
    const target = resolveLocalRefTarget(value.$ref, root, defs);
    if (target) {
      const targetDepth = ancestors.get(target);
      if (targetDepth !== undefined) {
        return { $circularDepth: depth - targetDepth };
      }
      const nextAncestors = new Map<object, number>(ancestors);
      nextAncestors.set(value, depth);
      // `$ref` wrappers are transparent for de Bruijn depth so standalone and
      // `$defs`-embedded recursive schemas produce identical canonical fingerprints.
      const resolved = normalizeNodeForFingerprint(target, root, defs, nextAncestors, depth);
      if (isPlainObject(resolved)) {
        const merged: JsonSchema = { ...resolved };
        for (const [k, v] of Object.entries(value)) {
          if (k === '$ref' || FINGERPRINT_IGNORED_KEYS.has(k)) {
            continue;
          }
          merged[k] = normalizeNodeForFingerprint(v, root, defs, nextAncestors, depth + 1);
        }
        return merged;
      }
      return resolved;
    }
  }

  const nextAncestors = new Map<object, number>(ancestors);
  nextAncestors.set(value, depth);

  const out: JsonSchema = {};
  for (const [key, entry] of Object.entries(value)) {
    if (FINGERPRINT_IGNORED_KEYS.has(key)) {
      continue;
    }
    if (key === 'required' && Array.isArray(entry)) {
      out[key] = [...entry].filter((item): item is string => typeof item === 'string').sort();
      continue;
    }
    out[key] = normalizeNodeForFingerprint(entry, root, defs, nextAncestors, depth + 1);
  }
  return out;
}

function computeStructuralFingerprint(
  node: JsonSchema,
  root: JsonSchema,
  defs: ReadonlyMap<string, JsonSchema>
): string {
  return stableStringify(normalizeNodeForFingerprint(node, root, defs, new Map<object, number>(), 0));
}

function extractJsonSchema(schema: StandardSchemaV1, direction: 'input' | 'output', location: string): JsonSchema {
  const std = (schema as unknown as { '~standard'?: Record<string, unknown> })['~standard'];
  if (!std || typeof std !== 'object') {
    throw new ConfigurationError(
      `[createSchema] ${location}: expected a Standard Schema v1 object, received ${typeof schema}.`
    );
  }

  const converter = std.jsonSchema as
    | {
        readonly input?: (opts: { readonly target: string }) => Record<string, unknown>;
        readonly output?: (opts: { readonly target: string }) => Record<string, unknown>;
      }
    | undefined;

  if (!converter || typeof converter[direction] !== 'function') {
    const vendor = typeof std.vendor === 'string' ? std.vendor : 'unknown';
    throw new ConfigurationError(
      `[createSchema] ${location}: schema (vendor "${vendor}") does not implement Standard JSON Schema ("~standard.jsonSchema.${direction}"). ` +
        'Use Zod v4, ArkType v2, or wrap Valibot schemas with `toStandardJsonSchema()` from `@valibot/to-json-schema`.'
    );
  }

  let raw: Record<string, unknown>;
  try {
    raw = converter[direction]({ target: 'draft-2020-12' });
  } catch (err2020) {
    const msg = err2020 instanceof Error ? err2020.message : String(err2020);
    if (/target|draft-2020-12/i.test(msg)) {
      try {
        raw = converter[direction]({ target: 'draft-07' });
      } catch (err07) {
        const msg07 = err07 instanceof Error ? err07.message : String(err07);
        throw new ConfigurationError(
          `[createSchema] ${location}: failed to convert ${direction} schema to JSON Schema: ${msg07}. ` +
            'Replace unrepresentable constructs (Date, BigInt, Set, Map, Function, output transforms) with GraphQL-compatible types or custom scalars via gqlScalar().'
        );
      }
    } else {
      throw new ConfigurationError(
        `[createSchema] ${location}: ${direction} schema cannot be represented in GraphQL: ${msg}. ` +
          'Replace unrepresentable constructs (Date, BigInt, Set, Map, Function, output transforms) with GraphQL-compatible types or custom scalars via gqlScalar().'
      );
    }
  }

  if (!isPlainObject(raw)) {
    throw new ConfigurationError(
      `[createSchema] ${location}: "~standard.jsonSchema.${direction}()" must return a JSON Schema object.`
    );
  }

  const symScalar = (schema as unknown as Record<symbol, unknown>)[GRAPHQL_SCALAR_SYMBOL];
  if (typeof symScalar === 'string' && typeof raw.graphqlType !== 'string') {
    return { ...raw, graphqlType: symScalar };
  }

  return raw;
}

/**
 * Recognizes a JSON Schema null branch regardless of extra metadata keys
 * (e.g. ArkType attaches `graphqlType` to both string and null branches).
 */
function isNullBranch(branch: unknown): boolean {
  if (!isPlainObject(branch)) {
    return false;
  }
  if (branch.type === 'null') {
    return true;
  }
  return Array.isArray(branch.type) && branch.type.length === 1 && branch.type[0] === 'null';
}

function unwrapNullableNode(rawNode: JsonSchema, location: string): UnwrappedNode {
  let node = rawNode;
  let isNullable = node.nullable === true;
  let graphqlType = typeof node.graphqlType === 'string' ? node.graphqlType : undefined;
  let description = typeof node.description === 'string' ? node.description : undefined;
  let title = typeof node.title === 'string' ? node.title : undefined;
  let hasDefault = 'default' in node && node.default !== undefined;
  let defaultValue = hasDefault ? node.default : undefined;

  // Iteratively unwrap single-branch nullable `anyOf`/`oneOf` and `type: [T, 'null']`.
  for (let depth = 0; depth < 16; depth += 1) {
    if (node.nullable === true) {
      isNullable = true;
    }
    if (graphqlType === undefined && typeof node.graphqlType === 'string') {
      graphqlType = node.graphqlType;
    }
    if (description === undefined && typeof node.description === 'string') {
      description = node.description;
    }
    if (title === undefined && typeof node.title === 'string') {
      title = node.title;
    }
    if (!hasDefault && 'default' in node && node.default !== undefined) {
      hasDefault = true;
      defaultValue = node.default;
    }

    if (Array.isArray(node.type)) {
      const nonNull = node.type.filter((entry) => entry !== 'null');
      const hadNull = nonNull.length !== node.type.length;
      if (hadNull) {
        isNullable = true;
      }
      if (nonNull.length === 0) {
        throw new ConfigurationError(
          `[createSchema] ${location}: pure "null" type cannot be represented in GraphQL. Make a concrete type nullable instead.`
        );
      }
      if (nonNull.length === 1) {
        node = { ...node, type: nonNull[0] };
        continue;
      }
      throw new ConfigurationError(
        `[createSchema] ${location}: primitive type union (${nonNull.join(' | ')}) is not supported in GraphQL.`
      );
    }

    if (node.type === 'null') {
      throw new ConfigurationError(
        `[createSchema] ${location}: pure "null" type cannot be represented in GraphQL. Make a concrete type nullable instead.`
      );
    }

    const unionKey = Array.isArray(node.anyOf) ? 'anyOf' : Array.isArray(node.oneOf) ? 'oneOf' : null;
    if (unionKey !== null) {
      const branches = node[unionKey] as unknown[];
      const nonNullBranches = branches.filter((branch) => !isNullBranch(branch));
      const hadNull = nonNullBranches.length !== branches.length;
      if (hadNull) {
        isNullable = true;
      }
      if (hadNull && nonNullBranches.length === 0) {
        throw new ConfigurationError(`[createSchema] ${location}: pure "null" type cannot be represented in GraphQL.`);
      }
      if (hadNull && nonNullBranches.length === 1 && isPlainObject(nonNullBranches[0])) {
        node = nonNullBranches[0];
        continue;
      }
    }

    break;
  }

  return {
    node,
    isNullable,
    graphqlType,
    description,
    title,
    hasDefault,
    defaultValue,
  };
}

function isOpenRecordSchema(node: JsonSchema): boolean {
  const props = node.properties;
  const hasFixedProps = isPlainObject(props) && Object.keys(props).length > 0;
  if (hasFixedProps) {
    return false;
  }
  const hasOpenAdditional = node.additionalProperties === true || isPlainObject(node.additionalProperties);
  const hasPatternProps = isPlainObject(node.patternProperties) && Object.keys(node.patternProperties).length > 0;
  return hasOpenAdditional || hasPatternProps || 'propertyNames' in node;
}

function isEmptyUnconstrainedSchema(node: JsonSchema): boolean {
  return (
    node.type === undefined &&
    !isPlainObject(node.properties) &&
    !Array.isArray(node.enum) &&
    !('const' in node) &&
    !Array.isArray(node.anyOf) &&
    !Array.isArray(node.oneOf) &&
    !Array.isArray(node.allOf) &&
    typeof node.$ref !== 'string'
  );
}

/**
 * True when the declared bounds of an integer schema keep every allowed value within GraphQL `Int`.
 * A side with no bound, or with a bound past the 32-bit range, does not fit: `z.number().int()`
 * declares +-2^53 (`Number.MAX_SAFE_INTEGER`).
 */
function fitsGraphQLInt(node: JsonSchema): boolean {
  const bound = (value: unknown, fallback: number) => (typeof value === 'number' ? value : fallback);
  const lowest = Math.max(bound(node.minimum, -Infinity), bound(node.exclusiveMinimum, -Infinity) + 1);
  const highest = Math.min(bound(node.maximum, Infinity), bound(node.exclusiveMaximum, Infinity) - 1);
  return lowest >= GRAPHQL_INT_MIN && highest <= GRAPHQL_INT_MAX;
}

function createBuiltInJsonScalar(gql: GraphQLPeerModule): GraphQLScalarType {
  return new gql.GraphQLScalarType({
    name: 'JSON',
    description: 'Arbitrary JSON value',
    serialize: (value: unknown): unknown => value,
    parseValue: (value: unknown): unknown => value,
    parseLiteral: (ast, variables) => gql.valueFromASTUntyped(ast, variables ?? undefined),
  });
}

class SchemaCompiler {
  private readonly gql: GraphQLPeerModule;
  private readonly jsonScalarEnabled: boolean;
  private readonly federationOpts: ReturnType<typeof normalizeFederationOptions>;
  private readonly resolveTypeMap: Readonly<Record<string, GraphQLTypeResolver<unknown, unknown>>>;

  private readonly scalarsMap = new Map<string, GraphQLScalarType>();
  private readonly namedTypes = new Map<string, NamedTypeEntry>();
  private readonly objectRecordsByName = new Map<string, RegisteredObjectRecord>();
  private readonly objectRecordsByDef = new Map<ObjectDef, RegisteredObjectRecord>();
  private readonly schemaRefToObjects = new Map<object, RegisteredObjectRecord[]>();
  private readonly fingerprintToObjects = new Map<string, RegisteredObjectRecord[]>();
  private readonly objectsQueue: RegisteredObjectRecord[] = [];
  private readonly preparedObjectFields = new Map<RegisteredObjectRecord, readonly PreparedObjectField[]>();
  private readonly materializedObjects = new Set<GraphQLObjectType>();
  private readonly materializedInputs = new Set<GraphQLInputObjectType>();

  private readonly customDirectives: GraphQLDirective[] = [];
  private readonly directiveNames = new Set<string>();
  /** Locations of integer schemas mapped to `Float` because they do not fit `Int`, warned about after the build. */
  private readonly floatIntegerLocations: string[] = [];

  constructor(gql: GraphQLPeerModule, options: CreateSchemaOptions<unknown, unknown>) {
    this.gql = gql;
    this.jsonScalarEnabled = options.jsonScalar === true;
    this.federationOpts = normalizeFederationOptions(options.federation);
    this.resolveTypeMap = (options.resolveType ?? {}) as Readonly<
      Record<string, GraphQLTypeResolver<unknown, unknown>>
    >;

    this.registerScalars(options.scalars);
    this.registerDirectives(options.directives);
    this.registerInitialObjects(options.objects);
  }

  /** Throws for a Federation directive or argument the pinned `federation.version` does not have. */
  private assertFederationVersion(directives: readonly DirectiveApplication[], location: string): void {
    if (this.federationOpts.enabled) {
      assertFederationVersionSupports(directives, this.federationOpts.version, location);
    }
  }

  private registerScalars(scalars: CreateSchemaOptions['scalars']): void {
    if (scalars !== undefined) {
      if (Array.isArray(scalars)) {
        for (const scalar of scalars) {
          if (!this.gql.isScalarType(scalar)) {
            throw new ConfigurationError('[createSchema] scalars array must contain GraphQLScalarType instances.');
          }
          this.addCustomScalar(scalar);
        }
      } else if (isPlainObject(scalars)) {
        for (const [key, scalar] of Object.entries(scalars)) {
          if (!this.gql.isScalarType(scalar)) {
            throw new ConfigurationError(`[createSchema] scalars.${key}: expected a GraphQLScalarType instance.`);
          }
          const typedScalar = scalar as GraphQLScalarType;
          assertValidGraphQLName(key, 'scalar', `scalars.${key}`);
          if (key !== typedScalar.name) {
            throw new ConfigurationError(
              `[createSchema] scalars.${key}: record key "${key}" must match GraphQLScalarType name "${typedScalar.name}".`
            );
          }
          this.addCustomScalar(typedScalar);
        }
      } else {
        throw new ConfigurationError(
          '[createSchema] scalars must be an array of GraphQLScalarType or a record mapping scalar names to GraphQLScalarType.'
        );
      }
    }

    if (this.jsonScalarEnabled && !this.scalarsMap.has('JSON')) {
      this.addCustomScalar(createBuiltInJsonScalar(this.gql));
    }
  }

  private assertNotFederationReservedTypeName(name: string, location: string): void {
    if (this.federationOpts.enabled && FEDERATION_INTERNAL_TYPE_NAMES.has(name)) {
      throw new ConfigurationError(
        `[createSchema] ${location}: type name "${name}" is reserved by Apollo Federation v2 when \`federation\` is enabled.`
      );
    }
  }

  private addCustomScalar(scalar: GraphQLScalarType): void {
    assertValidGraphQLName(scalar.name, 'scalar', `scalars.${scalar.name}`);
    this.assertNotFederationReservedTypeName(scalar.name, `scalars.${scalar.name}`);
    if (BUILTIN_SCALAR_NAMES.has(scalar.name)) {
      throw new ConfigurationError(`[createSchema] scalar "${scalar.name}" conflicts with a built-in GraphQL scalar.`);
    }
    if (this.scalarsMap.has(scalar.name)) {
      throw new ConfigurationError(`[createSchema] duplicate scalar name "${scalar.name}".`);
    }
    this.scalarsMap.set(scalar.name, scalar);
    this.namedTypes.set(scalar.name, { type: scalar, fingerprint: null, namespace: 'scalar' });
  }

  private registerDirectives(directives: CreateSchemaOptions['directives']): void {
    if (!directives) {
      return;
    }
    for (const item of directives) {
      if (this.gql.isDirective(item)) {
        assertValidGraphQLName(item.name, 'directive', `directives.${item.name}`);
        if (this.directiveNames.has(item.name)) {
          throw new ConfigurationError(`[createSchema] duplicate directive name "@${item.name}".`);
        }
        this.directiveNames.add(item.name);
        this.customDirectives.push(item);
        continue;
      }

      if (!isPlainObject(item) || typeof item.name !== 'string') {
        throw new ConfigurationError('[createSchema] directives entries must be DirectiveDef or GraphQLDirective.');
      }
      const directiveDef = item as unknown as DirectiveDef;
      assertValidGraphQLName(directiveDef.name, 'directive', `directives.${directiveDef.name}`);
      if (this.directiveNames.has(directiveDef.name)) {
        throw new ConfigurationError(`[createSchema] duplicate directive name "@${directiveDef.name}".`);
      }
      if (!Array.isArray(directiveDef.locations) || directiveDef.locations.length === 0) {
        throw new ConfigurationError(
          `[createSchema] directive "@${directiveDef.name}" must specify at least one DirectiveLocation.`
        );
      }

      let args: GraphQLFieldConfigArgumentMap | undefined;
      if (directiveDef.args !== undefined) {
        args = {};
        for (const [argName, argDef] of Object.entries(directiveDef.args)) {
          assertValidGraphQLName(argName, 'directive argument', `directives.@${directiveDef.name}.${argName}`);
          args[argName] = argDef as GraphQLArgumentConfig;
        }
      }

      const built = new this.gql.GraphQLDirective({
        name: directiveDef.name,
        description: directiveDef.description,
        locations: [...directiveDef.locations] as DirectiveLocation[],
        args,
        isRepeatable: directiveDef.isRepeatable,
      });
      this.directiveNames.add(directiveDef.name);
      this.customDirectives.push(built);
    }
  }

  private registerInitialObjects(objects: CreateSchemaOptions['objects']): void {
    if (!objects) {
      return;
    }
    const list: ObjectDef[] = Array.isArray(objects) ? [...objects] : Object.values(objects);
    for (const def of list) {
      if (!isObjectDef(def)) {
        throw new ConfigurationError('[createSchema] objects must contain definitions created via object().');
      }
      if (this.objectRecordsByDef.has(def) || this.objectRecordsByName.has(def.name)) {
        throw new ConfigurationError(`[createSchema] duplicate object name "${def.name}" in objects.`);
      }
      this.registerObjectDef(def);
    }
  }

  private registerObjectDef(def: ObjectDef): RegisteredObjectRecord {
    const existingByDef = this.objectRecordsByDef.get(def);
    if (existingByDef) {
      return existingByDef;
    }

    const name = def.name;
    assertValidGraphQLName(name, 'object type', `objects.${String(name)}`);
    this.assertNotFederationReservedTypeName(name, `objects.${name}`);

    if (name === 'Query' || name === 'Mutation' || name === 'Subscription') {
      throw new ConfigurationError(
        `[createSchema] object "${name}": root operation type names cannot be registered in objects.`
      );
    }
    if (this.objectRecordsByName.has(name) || this.namedTypes.has(name) || BUILTIN_SCALAR_NAMES.has(name)) {
      throw new ConfigurationError(
        `[createSchema] duplicate type name "${name}". Every registered object, scalar, enum, union, and input type must have a unique name.`
      );
    }

    // Pre-validate `fieldTypes` scalar names eagerly.
    if (def.fieldTypes) {
      for (const [fieldName, scalarName] of Object.entries(def.fieldTypes)) {
        assertValidGraphQLName(fieldName, 'field', `object ${name}.fieldTypes.${fieldName}`);
        this.resolveScalarByName(scalarName, `object ${name}.fieldTypes.${fieldName}`);
      }
    }

    // Pre-validate `externalFields` names.
    if (def.externalFields) {
      for (const extField of def.externalFields) {
        assertValidGraphQLName(extField, 'field', `object ${name}.externalFields.${extField}`);
      }
    }

    // Pre-validate custom directives & Federation keys.
    const objectDirectives = validateDirectivesList(def.directives, `object ${name}`);
    const normalizedKeys = normalizeFederationKeys(def.keys, name);
    if (this.federationOpts.enabled) {
      objectDirectives.push(
        ...buildObjectFederationDirectives(normalizedKeys, {
          shareable: def.shareable,
          inaccessible: def.inaccessible,
          tags: def.tags,
        })
      );
    }
    this.assertFederationVersion(objectDirectives, `object ${name}`);

    let rootSchemaJson: JsonSchema | null = null;
    let schemaJson: JsonSchema | null = null;
    let schemaDefs: Map<string, JsonSchema> = new Map<string, JsonSchema>();
    let rootRefs: readonly string[] = [];
    let fingerprint: string | null = null;

    if (def.schema !== undefined) {
      rootSchemaJson = extractJsonSchema(def.schema, 'output', `object ${name}.schema`);
      schemaDefs = extractDefsMap(rootSchemaJson);
      const unwrapped = unwrapNullableNode(rootSchemaJson, `object ${name}.schema`);
      const resolvedRoot = this.resolveObjectSchemaRoot(
        unwrapped.node,
        rootSchemaJson,
        schemaDefs,
        `object ${name}.schema`
      );
      schemaJson = resolvedRoot.schema;
      rootRefs = resolvedRoot.traversedRefs;
      fingerprint = computeStructuralFingerprint(schemaJson, rootSchemaJson, schemaDefs);
    }

    const isResolvableEntity = this.federationOpts.enabled && normalizedKeys.some((key) => key.resolvable);
    if (isResolvableEntity && def.external !== true && typeof def.resolveReference !== 'function') {
      throw new ConfigurationError(
        `[createSchema] object "${name}": a resolvable Federation entity must define resolveReference. ` +
          'Add resolveReference, set external: true for an entity owned by another subgraph, or mark its keys resolvable: false.'
      );
    }

    const recordHolder: { current: RegisteredObjectRecord | null } = { current: null };

    const objectType = new this.gql.GraphQLObjectType({
      name,
      description:
        def.description ??
        (typeof schemaJson?.description === 'string'
          ? schemaJson.description
          : typeof rootSchemaJson?.description === 'string'
            ? rootSchemaJson.description
            : undefined),
      isTypeOf: def.isTypeOf as
        | ((value: unknown, context: unknown, info: GraphQLResolveInfo) => boolean | Promise<boolean>)
        | undefined,
      extensions: objectDirectives.length > 0 ? { directives: objectDirectives } : undefined,
      fields: () => {
        const rec = recordHolder.current;
        if (!rec) {
          return {};
        }
        return this.finalizeObjectFields(rec);
      },
    });

    const record: RegisteredObjectRecord = {
      def,
      name,
      objectType,
      rootSchemaJson,
      schemaJson,
      schemaDefs,
      rootRefs,
      fingerprint,
      keys: normalizedKeys,
      isResolvableEntity,
    };
    recordHolder.current = record;

    this.objectRecordsByDef.set(def, record);
    this.objectRecordsByName.set(name, record);
    this.namedTypes.set(name, { type: objectType, fingerprint, namespace: 'output' });
    this.objectsQueue.push(record);

    if (def.schema !== undefined && (typeof def.schema === 'object' || typeof def.schema === 'function')) {
      const refList = this.schemaRefToObjects.get(def.schema as object) ?? [];
      refList.push(record);
      this.schemaRefToObjects.set(def.schema as object, refList);
    }

    if (fingerprint !== null) {
      const fpList = this.fingerprintToObjects.get(fingerprint) ?? [];
      fpList.push(record);
      this.fingerprintToObjects.set(fingerprint, fpList);
    }

    return record;
  }

  private resolveObjectSchemaRoot(
    node: JsonSchema,
    root: JsonSchema,
    defs: ReadonlyMap<string, JsonSchema>,
    location: string
  ): { readonly schema: JsonSchema; readonly traversedRefs: readonly string[] } {
    let current = node;
    const traversedRefs: string[] = [];
    const seen = new Set<string>();

    while (typeof current.$ref === 'string') {
      const ref = current.$ref;
      if (seen.has(ref)) {
        throw new ConfigurationError(
          `[createSchema] ${location}: cyclic root JSON Schema $ref "${ref}" cannot be resolved to an object schema.`
        );
      }
      seen.add(ref);
      traversedRefs.push(ref);
      const target = resolveLocalRefTarget(ref, root, defs);
      if (!target) {
        throw new ConfigurationError(`[createSchema] ${location}: unresolved root JSON Schema $ref "${ref}".`);
      }
      current = unwrapNullableNode(target, location).node;
    }

    if (Array.isArray(current.allOf)) {
      return {
        schema: this.mergeAllOfObjectSchemas(current.allOf, root, defs, location),
        traversedRefs,
      };
    }
    if (isOpenRecordSchema(current)) {
      throw new ConfigurationError(
        `[createSchema] ${location}: object() requires a fixed-property object schema, not an open record.`
      );
    }
    if (current.type !== 'object' && !isPlainObject(current.properties)) {
      throw new ConfigurationError(
        `[createSchema] ${location}: object() schema must be an object schema, received "${String(current.type ?? 'unknown')}".`
      );
    }
    return { schema: current, traversedRefs };
  }

  private resolveScalarByName(name: string, location: string): GraphQLScalarType {
    assertValidGraphQLName(name, 'scalar', location);
    switch (name) {
      case 'String':
        return this.gql.GraphQLString;
      case 'Int':
        return this.gql.GraphQLInt;
      case 'Float':
        return this.gql.GraphQLFloat;
      case 'Boolean':
        return this.gql.GraphQLBoolean;
      case 'ID':
        return this.gql.GraphQLID;
      default: {
        const custom = this.scalarsMap.get(name);
        if (!custom) {
          throw new ConfigurationError(
            `[createSchema] ${location}: unregistered GraphQL scalar "${name}". Register it in createSchema({ scalars: [...] }).`
          );
        }
        return custom;
      }
    }
  }

  /**
   * Pass 1 for registered objects: compiles ONLY output field types (and validates
   * names & directives) without compiling `schema.input` arguments yet, so every
   * output type claims its name before any shared input schema resolves `<Name>Input`.
   */
  private prepareObjectOutputs(record: RegisteredObjectRecord): readonly PreparedObjectField[] {
    const cached = this.preparedObjectFields.get(record);
    if (cached !== undefined) {
      return cached;
    }

    const { def, name, rootSchemaJson, schemaJson, schemaDefs, rootRefs, keys } = record;
    const prepared: PreparedObjectField[] = [];

    const schemaProps: Record<string, unknown> =
      schemaJson && isPlainObject(schemaJson.properties) ? schemaJson.properties : {};
    const requiredSet = new Set<string>(
      schemaJson && Array.isArray(schemaJson.required)
        ? schemaJson.required.filter((entry): entry is string => typeof entry === 'string')
        : []
    );
    const externalFieldSet = new Set<string>(def.externalFields ?? []);
    const overrideFields = def.fields ?? {};

    // Collect ordered set of candidate field names.
    const candidateNames: string[] = [];
    const seenNames = new Set<string>();
    const addCandidate = (fieldName: string): void => {
      if (!seenNames.has(fieldName)) {
        seenNames.add(fieldName);
        candidateNames.push(fieldName);
      }
    };

    for (const propName of Object.keys(schemaProps)) {
      addCandidate(propName);
    }
    for (const overrideName of Object.keys(overrideFields)) {
      addCandidate(overrideName);
    }
    if (this.federationOpts.enabled) {
      for (const extName of externalFieldSet) {
        addCandidate(extName);
      }
      if (def.external && !schemaJson) {
        for (const keyField of extractTopLevelKeyFields(keys)) {
          addCandidate(keyField);
        }
      }
    }

    const refCache = new Map<string, GraphQLNamedType>([['#', record.objectType]]);
    for (const ref of rootRefs) {
      refCache.set(ref, record.objectType);
    }

    const scope: RefScope = {
      root: rootSchemaJson ?? schemaJson ?? {},
      defs: schemaDefs,
      refCache,
      refFps: new Map<string, string>(),
    };

    for (const fieldName of candidateNames) {
      const location = `${name}.${fieldName}`;
      assertValidGraphQLName(fieldName, 'field', location);

      const override = overrideFields[fieldName];
      if (override?.expose === false) {
        continue;
      }

      const rawSchemaProp = schemaProps[fieldName];
      const hasSchemaProp = isPlainObject(rawSchemaProp);
      const explicitOutput = override?.schema?.output ?? override?.output;

      let fieldType: GraphQLOutputType;
      let propDescription: string | undefined;

      if (explicitOutput !== undefined) {
        fieldType = this.compileOutputRef(explicitOutput, location, `${name}${pascalCase(fieldName)}`);
      } else if (hasSchemaProp) {
        const compiled = this.compileJsonSchemaOutput(
          rawSchemaProp,
          scope,
          location,
          `${name}${pascalCase(fieldName)}`,
          def.fieldTypes?.[fieldName]
        );
        const isRequired = requiredSet.has(fieldName);
        fieldType =
          isRequired && !compiled.isNullable && !this.gql.isNonNullType(compiled.type)
            ? new this.gql.GraphQLNonNull(compiled.type)
            : compiled.type;
        propDescription = compiled.description;
      } else if (
        this.federationOpts.enabled &&
        (externalFieldSet.has(fieldName) || (def.external && extractTopLevelKeyFields(keys).includes(fieldName)))
      ) {
        const scalarOverride = def.fieldTypes?.[fieldName];
        const scalarType = scalarOverride
          ? this.resolveScalarByName(scalarOverride, location)
          : fieldName === 'id'
            ? this.gql.GraphQLID
            : this.gql.GraphQLString;
        fieldType = new this.gql.GraphQLNonNull(scalarType);
      } else {
        throw new ConfigurationError(
          `[createSchema] ${location}: field is not in "${name}.schema" and must declare an output type via \`schema: { output }\` or \`output\`.`
        );
      }

      const directives = validateDirectivesList(override?.directives, location);
      if (this.federationOpts.enabled) {
        directives.push(...buildFieldFederationDirectives(override ?? {}, externalFieldSet.has(fieldName)));
      }
      this.assertFederationVersion(directives, location);

      prepared.push({
        fieldName,
        location,
        hintBase: `${name}${pascalCase(fieldName)}`,
        type: fieldType,
        override,
        description: override?.description ?? propDescription,
        deprecationReason: resolveDeprecationReason(override?.deprecation),
        directives,
      });
    }

    if (prepared.length === 0) {
      throw new ConfigurationError(
        `[createSchema] object "${name}": GraphQL object type must define at least one exposed field.`
      );
    }

    this.preparedObjectFields.set(record, prepared);
    return prepared;
  }

  /**
   * Pass 2 for registered objects: compiles `schema.input` arguments (now that all
   * output types are registered) and finalizes resolvers & GraphQLFieldConfigMap.
   */
  private finalizeObjectFields(record: RegisteredObjectRecord): GraphQLFieldConfigMap<unknown, unknown> {
    const preparedFields = this.prepareObjectOutputs(record);
    const fieldsMap: GraphQLFieldConfigMap<unknown, unknown> = {};

    for (const field of preparedFields) {
      const args = this.compileFieldArguments(
        field.override?.schema?.input,
        field.override?.argTypes,
        field.location,
        field.hintBase
      );
      const resolve = this.buildFieldResolver(field.fieldName, field.override);
      fieldsMap[field.fieldName] = {
        type: field.type,
        args,
        resolve,
        description: field.description,
        deprecationReason: field.deprecationReason,
        extensions: fieldExtensions(field.directives, field.override),
      };
    }

    this.materializedObjects.add(record.objectType);
    return fieldsMap;
  }

  private buildFieldResolver(
    fieldName: string,
    fieldDef: ObjectFieldDef | undefined
  ): GraphQLFieldResolver<unknown, unknown> | undefined {
    const hasHandler = typeof fieldDef?.handler === 'function';
    const hasInput = fieldDef?.schema?.input !== undefined;
    const requiresAuth = fieldDef?.auth === true;

    if (!hasHandler && !hasInput && !requiresAuth) {
      // Leave `resolve` undefined for fast DirectProperty access in compiled executor.
      return undefined;
    }

    let resolver: GraphQLFieldResolver<unknown, unknown>;
    if (hasHandler && fieldDef?.handler) {
      const handler = fieldDef.handler;
      resolver = (parent: unknown, args: Record<string, unknown>, ctx: unknown): unknown =>
        handler({ parent, args, ctx: ctx as DefaultGraphQLSchemaContext });
    } else {
      resolver = (parent: unknown): unknown =>
        parent !== null && typeof parent === 'object' ? (parent as Record<string, unknown>)[fieldName] : undefined;
    }

    return this.wrapWithAuthAndArgs(resolver, fieldDef?.schema?.input, requiresAuth);
  }

  private wrapWithAuthAndArgs(
    coreResolver: GraphQLFieldResolver<unknown, unknown>,
    inputSchema: StandardSchemaV1 | undefined,
    requiresAuth: boolean
  ): GraphQLFieldResolver<unknown, unknown> {
    (coreResolver as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL] = true;

    let current: GraphQLFieldResolver<unknown, unknown> = coreResolver;
    if (inputSchema !== undefined) {
      current = withArgs(inputSchema, current) as GraphQLFieldResolver<unknown, unknown>;
    }

    if (requiresAuth) {
      const next = current;
      const gql = this.gql;
      const authed: GraphQLFieldResolver<unknown, unknown> = (parent, args, ctx, info) => {
        const authUser = ctx !== null && typeof ctx === 'object' ? (ctx as { authUser?: unknown }).authUser : undefined;
        // VEC-91: same rule as route auth, so a falsy `ctx.authUser` (e.g. `false` from a before middleware) is unauthenticated.
        if (!authUser) {
          throw new gql.GraphQLError('Authentication required', {
            extensions: {
              code: 'UNAUTHENTICATED',
              http: { status: 401 },
            },
          });
        }
        return next(parent, args, ctx, info);
      };
      (authed as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL] = true;
      return authed;
    }

    (current as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL] = true;
    return current;
  }

  private compileOperationOutput(
    opKind: 'Query' | 'Mutation',
    fieldName: string,
    def: QueryDef<unknown, never, unknown> | MutationDef<unknown, never, unknown>
  ): {
    readonly fieldName: string;
    readonly location: string;
    readonly hintBase: string;
    readonly def: QueryDef<unknown, never, unknown> | MutationDef<unknown, never, unknown>;
    readonly type: GraphQLOutputType;
    readonly directives: DirectiveApplication[];
  } | null {
    const location = `${opKind}.${fieldName}`;
    assertValidGraphQLName(fieldName, 'field', location);

    if (def.expose === false) {
      return null;
    }

    if (typeof def.handler !== 'function') {
      throw new ConfigurationError(`[createSchema] ${location}: missing required "handler" function.`);
    }

    const rawOutput = def.schema?.output ?? def.output;
    if (rawOutput === undefined) {
      throw new ConfigurationError(
        `[createSchema] ${location}: missing required output type. Provide \`schema: { output }\` or \`output\`.`
      );
    }

    const hintBase = pascalCase(fieldName);
    const outputHint = opKind === 'Mutation' ? `${hintBase}Payload` : `${hintBase}Result`;
    const type = this.compileOutputRef(rawOutput, location, outputHint);
    const directives = validateDirectivesList(def.directives, location);
    this.assertFederationVersion(directives, location);

    return {
      fieldName,
      location,
      hintBase,
      def,
      type,
      directives,
    };
  }

  private finalizeOperationField(prepared: {
    readonly location: string;
    readonly hintBase: string;
    readonly def: QueryDef<unknown, never, unknown> | MutationDef<unknown, never, unknown>;
    readonly type: GraphQLOutputType;
    readonly directives: DirectiveApplication[];
  }): GraphQLFieldConfig<unknown, unknown> {
    const { def, location, hintBase, type, directives } = prepared;
    const args = this.compileFieldArguments(def.schema?.input, def.argTypes, location, hintBase);

    const handler = def.handler;
    const coreResolver: GraphQLFieldResolver<unknown, unknown> = (
      _parent: unknown,
      fieldArgs: Record<string, unknown>,
      ctx: unknown
    ): unknown => handler({ args: fieldArgs as never, ctx });

    const resolve = this.wrapWithAuthAndArgs(coreResolver, def.schema?.input, def.auth === true);

    return {
      type,
      args,
      resolve,
      description: def.description,
      deprecationReason: resolveDeprecationReason(def.deprecation),
      extensions: fieldExtensions(directives, def),
    };
  }

  private compileOutputRef(rawRef: unknown, location: string, hint: string): GraphQLOutputType {
    const ref = unwrapOutputSpec(rawRef);

    if (isNullableTypeRef(ref)) {
      const inner = this.compileOutputRef(ref.ofType, location, hint);
      return this.gql.isNonNullType(inner) ? inner.ofType : inner;
    }

    if (isListTypeRef(ref)) {
      const itemType = this.compileOutputRef(ref.ofType, location, `${hint}Item`);
      return new this.gql.GraphQLNonNull(new this.gql.GraphQLList(itemType));
    }

    if (typeof ref === 'function' && !isStandardSchema(ref)) {
      const resolved = (ref as () => unknown)();
      return this.compileOutputRef(resolved, location, hint);
    }

    if (isObjectDef(ref)) {
      const record = this.registerObjectDef(ref);
      return new this.gql.GraphQLNonNull(record.objectType);
    }

    if (isStandardSchema(ref)) {
      const exactMatches = this.schemaRefToObjects.get(ref as object);
      if (exactMatches && exactMatches.length === 1 && exactMatches[0]) {
        return new this.gql.GraphQLNonNull(exactMatches[0].objectType);
      }
      if (exactMatches && exactMatches.length > 1) {
        const names = exactMatches.map((m) => m.name).join(', ');
        throw new ConfigurationError(
          `[createSchema] ${location}: ambiguous schema reference matches multiple registered objects (${names}). Reference the desired object() definition directly.`
        );
      }

      const jsonSchema = extractJsonSchema(ref, 'output', location);
      const defs = extractDefsMap(jsonSchema);
      const scope: RefScope = {
        root: jsonSchema,
        defs,
        refCache: new Map<string, GraphQLNamedType>(),
        refFps: new Map<string, string>(),
      };
      const compiled = this.compileJsonSchemaOutput(jsonSchema, scope, location, hint);
      return compiled.isNullable || this.gql.isNonNullType(compiled.type)
        ? compiled.type
        : new this.gql.GraphQLNonNull(compiled.type);
    }

    throw new ConfigurationError(
      `[createSchema] ${location}: unsupported output type reference. Expected a Standard Schema, object(), listOf(), nullable(), thunk () => ObjectDef, or { "200": ... }.`
    );
  }

  private compileFieldArguments(
    inputSchema: StandardSchemaV1 | undefined,
    argTypes: Readonly<Record<string, string>> | undefined,
    location: string,
    hintBase: string
  ): GraphQLFieldConfigArgumentMap | undefined {
    if (argTypes) {
      for (const [argName, scalarName] of Object.entries(argTypes)) {
        assertValidGraphQLName(argName, 'argument', `${location}.argTypes.${argName}`);
        this.resolveScalarByName(scalarName, `${location}.argTypes.${argName}`);
      }
    }

    if (inputSchema === undefined) {
      return undefined;
    }

    const jsonSchema = extractJsonSchema(inputSchema, 'input', `${location}.input`);
    const defs = extractDefsMap(jsonSchema);
    const unwrapped = unwrapNullableNode(jsonSchema, `${location}.input`);
    const { schema: rootObj } = this.resolveObjectSchemaRoot(unwrapped.node, jsonSchema, defs, `${location}.input`);

    const properties = isPlainObject(rootObj.properties) ? rootObj.properties : {};
    const requiredSet = new Set<string>(
      Array.isArray(rootObj.required)
        ? rootObj.required.filter((entry): entry is string => typeof entry === 'string')
        : []
    );

    const scope: RefScope = {
      root: jsonSchema,
      defs,
      refCache: new Map<string, GraphQLNamedType>(),
      refFps: new Map<string, string>(),
    };

    const argsMap: GraphQLFieldConfigArgumentMap = {};
    for (const [argName, rawProp] of Object.entries(properties)) {
      const argLocation = `${location}(${argName})`;
      assertValidGraphQLName(argName, 'argument', argLocation);
      if (!isPlainObject(rawProp)) {
        throw new ConfigurationError(`[createSchema] ${argLocation}: invalid JSON Schema for argument.`);
      }

      const compiled = this.compileJsonSchemaInput(
        rawProp,
        scope,
        argLocation,
        `${hintBase}${pascalCase(argName)}Input`,
        argTypes?.[argName]
      );
      const isRequired = requiredSet.has(argName);
      const canBeNonNull = isRequired && !compiled.isNullable && compiled.defaultValue !== null;
      const argType: GraphQLInputType =
        canBeNonNull && !this.gql.isNonNullType(compiled.type)
          ? new this.gql.GraphQLNonNull(compiled.type)
          : compiled.type;

      const argConfig: GraphQLArgumentConfig = {
        type: argType,
        description: compiled.description,
        ...(compiled.hasDefault && !(canBeNonNull && compiled.defaultValue === null)
          ? { defaultValue: compiled.defaultValue }
          : {}),
      };
      argsMap[argName] = argConfig;
    }

    return Object.keys(argsMap).length > 0 ? argsMap : undefined;
  }

  private mergeAllOfObjectSchemas(
    branches: readonly unknown[],
    root: JsonSchema,
    defs: ReadonlyMap<string, JsonSchema>,
    location: string
  ): JsonSchema {
    const mergedProperties: Record<string, unknown> = {};
    const mergedRequired = new Set<string>();

    for (const rawBranch of branches) {
      if (!isPlainObject(rawBranch)) {
        throw new ConfigurationError(`[createSchema] ${location}: allOf intersection branch must be a schema object.`);
      }
      let branch = rawBranch;
      if (typeof branch.$ref === 'string') {
        const target = resolveLocalRefTarget(branch.$ref, root, defs);
        if (!target) {
          throw new ConfigurationError(`[createSchema] ${location}: unresolved $ref "${branch.$ref}".`);
        }
        branch = target;
      }
      if (Array.isArray(branch.allOf)) {
        branch = this.mergeAllOfObjectSchemas(branch.allOf, root, defs, location);
      }
      if (branch.type !== 'object' && !isPlainObject(branch.properties)) {
        throw new ConfigurationError(
          `[createSchema] ${location}: allOf intersections are only supported for object schemas.`
        );
      }
      if (isPlainObject(branch.properties)) {
        for (const [k, v] of Object.entries(branch.properties)) {
          mergedProperties[k] = v;
        }
      }
      if (Array.isArray(branch.required)) {
        for (const r of branch.required) {
          if (typeof r === 'string') {
            mergedRequired.add(r);
          }
        }
      }
    }

    return {
      type: 'object',
      properties: mergedProperties,
      required: [...mergedRequired],
    };
  }

  private compileEnum(
    values: readonly unknown[],
    explicitTitle: string | undefined,
    description: string | undefined,
    hint: string,
    location: string
  ): GraphQLEnumType {
    if (values.length === 0) {
      throw new ConfigurationError(`[createSchema] ${location}: GraphQL enum must define at least one value.`);
    }

    const enumValues: GraphQLEnumValueConfigMap = {};
    const validNames: string[] = [];
    for (const val of values) {
      const valid = assertValidEnumValue(val, location);
      if (!(valid in enumValues)) {
        enumValues[valid] = { value: valid };
        validNames.push(valid);
      }
    }

    const enumName = explicitTitle ?? hint;
    assertValidGraphQLName(enumName, 'enum type', location);
    this.assertNotFederationReservedTypeName(enumName, location);
    const fingerprint = `enum:${stableStringify([...validNames].sort())}`;

    const existing = this.namedTypes.get(enumName);
    if (existing) {
      if (existing.namespace === 'enum' && existing.fingerprint === fingerprint) {
        return existing.type as GraphQLEnumType;
      }
      throw new ConfigurationError(
        `[createSchema] ${location}: duplicate type name "${enumName}" with incompatible definition.`
      );
    }

    const enumType = new this.gql.GraphQLEnumType({
      name: enumName,
      description,
      values: enumValues,
    });
    this.namedTypes.set(enumName, { type: enumType, fingerprint, namespace: 'enum' });
    return enumType;
  }

  private tryExtractLiteralEnumValues(branches: readonly unknown[]): string[] | null {
    const values: string[] = [];
    for (const branch of branches) {
      if (!isPlainObject(branch)) {
        return null;
      }
      if ('const' in branch) {
        if (typeof branch.const !== 'string') {
          return null;
        }
        values.push(branch.const);
      } else if (Array.isArray(branch.enum) && branch.enum.every((v) => typeof v === 'string')) {
        values.push(...(branch.enum as string[]));
      } else {
        return null;
      }
    }
    return values.length > 0 ? values : null;
  }

  private compilePrimitiveOrScalar(
    node: JsonSchema,
    unwrapped: UnwrappedNode,
    location: string,
    hint: string,
    scalarOverride?: string
  ): GraphQLScalarType | GraphQLEnumType | null {
    // 1. Explicit `fieldTypes` / `argTypes` override
    if (scalarOverride !== undefined) {
      return this.resolveScalarByName(scalarOverride, location);
    }

    // 2. `gqlScalar` / `gqlId` metadata (`graphqlType`)
    if (unwrapped.graphqlType !== undefined) {
      return this.resolveScalarByName(unwrapped.graphqlType, location);
    }

    // 3. Enum
    if (Array.isArray(node.enum)) {
      return this.compileEnum(node.enum, unwrapped.title, unwrapped.description, hint, location);
    }

    // 4. Single literal `const`
    if ('const' in node) {
      const c = node.const;
      if (typeof c === 'string') {
        return this.gql.GraphQLString;
      }
      if (typeof c === 'boolean') {
        return this.gql.GraphQLBoolean;
      }
      if (typeof c === 'number') {
        return Number.isInteger(c) ? this.compileInteger({ minimum: c, maximum: c }, location) : this.gql.GraphQLFloat;
      }
      throw new ConfigurationError(
        `[createSchema] ${location}: literal const value (${JSON.stringify(c)}) cannot be represented in GraphQL.`
      );
    }

    // 5. Built-in JSON Schema primitive types
    switch (node.type) {
      case 'string':
        if (node.format === 'date-time') {
          const dateTimeScalar = this.scalarsMap.get('DateTime');
          if (dateTimeScalar) {
            return dateTimeScalar;
          }
        }
        return this.gql.GraphQLString;
      case 'integer':
        return this.compileInteger(node, location);
      case 'number':
        return this.gql.GraphQLFloat;
      case 'boolean':
        return this.gql.GraphQLBoolean;
      default:
        return null;
    }
  }

  /** `Int` when the integer schema fits 32 bits, otherwise `Float` (exact up to +-2^53) with a build warning. */
  private compileInteger(node: JsonSchema, location: string): GraphQLScalarType {
    if (fitsGraphQLInt(node)) {
      return this.gql.GraphQLInt;
    }
    this.floatIntegerLocations.push(location);
    return this.gql.GraphQLFloat;
  }

  private compileJsonSchemaOutput(
    rawNode: JsonSchema,
    scope: RefScope,
    location: string,
    hint: string,
    scalarOverride?: string,
    activeRef?: string
  ): {
    readonly type: GraphQLOutputType;
    readonly isNullable: boolean;
    readonly description?: string;
  } {
    const unwrapped = unwrapNullableNode(rawNode, location);
    const { node, isNullable, description, title } = unwrapped;

    // Resolve local `$ref` (`#`, `#/$defs/...`, `#/definitions/...`)
    if (typeof node.$ref === 'string') {
      const ref = node.$ref;
      const cached = scope.refCache.get(ref);
      if (cached && this.gql.isOutputType(cached)) {
        return { type: cached, isNullable, description };
      }
      const target = resolveLocalRefTarget(ref, scope.root, scope.defs);
      if (!target) {
        throw new ConfigurationError(`[createSchema] ${location}: unresolved JSON Schema $ref "${ref}".`);
      }
      const refHint = title ?? (ref === '#' ? hint : pascalCase(decodeRefSegment(ref.split('/').pop() ?? hint)));
      const compiled = this.compileJsonSchemaOutput(target, scope, location, refHint, scalarOverride, ref);
      return {
        type: compiled.type,
        isNullable: isNullable || compiled.isNullable,
        description: description ?? compiled.description,
      };
    }

    // Check primitive / scalar / enum / override first
    const leaf = this.compilePrimitiveOrScalar(node, unwrapped, location, hint, scalarOverride);
    if (leaf !== null) {
      return { type: leaf, isNullable, description };
    }

    // Empty unconstrained schema (`z.unknown()` / `z.any()`)
    if (isEmptyUnconstrainedSchema(node)) {
      if (this.jsonScalarEnabled) {
        return { type: this.resolveScalarByName('JSON', location), isNullable, description };
      }
      throw new ConfigurationError(
        `[createSchema] ${location}: unconstrained schema (z.unknown()/z.any()) cannot be represented in GraphQL. Use a concrete schema or enable \`jsonScalar: true\`.`
      );
    }

    // Array
    if (node.type === 'array' || 'items' in node || 'prefixItems' in node) {
      if (Array.isArray(node.prefixItems) || Array.isArray(node.items)) {
        throw new ConfigurationError(
          `[createSchema] ${location}: tuple schemas (z.tuple) cannot be represented in GraphQL. Use an object or homogeneous array instead.`
        );
      }
      if (!isPlainObject(node.items)) {
        throw new ConfigurationError(`[createSchema] ${location}: array schema must define an object "items" schema.`);
      }
      const itemCompiled = this.compileJsonSchemaOutput(node.items, scope, `${location}[]`, `${hint}Item`);
      const itemType: GraphQLOutputType =
        itemCompiled.isNullable || this.gql.isNonNullType(itemCompiled.type)
          ? itemCompiled.type
          : new this.gql.GraphQLNonNull(itemCompiled.type);
      return { type: new this.gql.GraphQLList(itemType), isNullable, description };
    }

    // Union (`anyOf` / `oneOf` with >= 2 non-null branches)
    const unionKey = Array.isArray(node.anyOf) ? 'anyOf' : Array.isArray(node.oneOf) ? 'oneOf' : null;
    if (unionKey !== null) {
      const branches = (node[unionKey] as unknown[]).filter((branch) => !isNullBranch(branch));
      if (branches.length === 1 && isPlainObject(branches[0])) {
        const inner = this.compileJsonSchemaOutput(branches[0], scope, location, hint, scalarOverride, activeRef);
        return {
          type: inner.type,
          isNullable: isNullable || inner.isNullable,
          description: description ?? inner.description,
        };
      }
      const literalValues = this.tryExtractLiteralEnumValues(branches);
      if (literalValues !== null) {
        return {
          type: this.compileEnum(literalValues, title, description, hint, location),
          isNullable,
          description,
        };
      }
      const unionType = this.compileOutputUnion(branches, scope, title, description, hint, location);
      return { type: unionType, isNullable, description };
    }

    // Intersection (`allOf`)
    if (Array.isArray(node.allOf)) {
      const merged = this.mergeAllOfObjectSchemas(node.allOf, scope.root, scope.defs, location);
      const mergedObj = this.compileOutputObject(merged, scope, title, description, hint, location, activeRef);
      return { type: mergedObj, isNullable, description };
    }

    // Object / Open Record
    if (node.type === 'object' || isPlainObject(node.properties)) {
      if (isOpenRecordSchema(node)) {
        if (this.jsonScalarEnabled) {
          return { type: this.resolveScalarByName('JSON', location), isNullable, description };
        }
        throw new ConfigurationError(
          `[createSchema] ${location}: open record/map schema (e.g. z.record(...)) is not supported by default in GraphQL. Enable \`jsonScalar: true\` to map open records to the JSON scalar, or define explicit object fields.`
        );
      }
      const objType = this.compileOutputObject(node, scope, title, description, hint, location, activeRef);
      return { type: objType, isNullable, description };
    }

    throw new ConfigurationError(
      `[createSchema] ${location}: unsupported JSON Schema node in output position (${JSON.stringify(node)}).`
    );
  }

  private compileOutputObject(
    node: JsonSchema,
    scope: RefScope,
    explicitTitle: string | undefined,
    description: string | undefined,
    hint: string,
    location: string,
    activeRef?: string
  ): GraphQLObjectType {
    const fingerprint = computeStructuralFingerprint(node, scope.root, scope.defs);

    // 1. Structural fingerprint matching against registered `object()` definitions
    const matchedRegistered = this.fingerprintToObjects.get(fingerprint);
    if (matchedRegistered && matchedRegistered.length === 1 && matchedRegistered[0]) {
      if (activeRef && !scope.refCache.has(activeRef)) {
        scope.refCache.set(activeRef, matchedRegistered[0].objectType);
      }
      return matchedRegistered[0].objectType;
    }
    if (matchedRegistered && matchedRegistered.length > 1) {
      const names = matchedRegistered.map((entry) => entry.name).join(', ');
      throw new ConfigurationError(
        `[createSchema] ${location}: ambiguous structural fingerprint matches multiple registered object() definitions (${names}). ` +
          'Reference the desired object() definition directly (e.g. listOf(Type)) or add distinct `.meta({ title })` metadata.'
      );
    }

    const props = isPlainObject(node.properties) ? node.properties : {};
    const propNames = Object.keys(props);
    if (propNames.length === 0) {
      throw new ConfigurationError(
        `[createSchema] ${location}: GraphQL output object type "${explicitTitle ?? hint}" must define at least one field.`
      );
    }

    const typeName = explicitTitle ?? hint;
    assertValidGraphQLName(typeName, 'object type', location);
    this.assertNotFederationReservedTypeName(typeName, location);

    // 2. Check named type collisions (C9: never silently suffix `_2`!)
    const existing = this.namedTypes.get(typeName);
    if (existing) {
      if (
        existing.namespace === 'output' &&
        existing.fingerprint === fingerprint &&
        this.gql.isObjectType(existing.type)
      ) {
        return existing.type;
      }
      throw new ConfigurationError(
        `[createSchema] ${location}: distinct schemas collide on GraphQL type name "${typeName}". Assign unique names via object({ name }) or .meta({ title }).`
      );
    }

    const requiredSet = new Set<string>(
      Array.isArray(node.required) ? node.required.filter((entry): entry is string => typeof entry === 'string') : []
    );

    const isRootNode = node === scope.root;
    const objectType: GraphQLObjectType = new this.gql.GraphQLObjectType({
      name: typeName,
      description,
      fields: () => {
        const fields: GraphQLFieldConfigMap<unknown, unknown> = {};
        for (const propName of propNames) {
          const fieldLoc = `${typeName}.${propName}`;
          assertValidGraphQLName(propName, 'field', fieldLoc);
          const propSchema = props[propName];
          if (!isPlainObject(propSchema)) {
            throw new ConfigurationError(`[createSchema] ${fieldLoc}: invalid property schema.`);
          }
          const compiled = this.compileJsonSchemaOutput(
            propSchema,
            scope,
            fieldLoc,
            `${typeName}${pascalCase(propName)}`
          );
          const isRequired = requiredSet.has(propName);
          fields[propName] = {
            type:
              isRequired && !compiled.isNullable && !this.gql.isNonNullType(compiled.type)
                ? new this.gql.GraphQLNonNull(compiled.type)
                : compiled.type,
            description: compiled.description,
          };
        }
        this.materializedObjects.add(objectType);
        return fields;
      },
    });

    if ((isRootNode || (activeRef !== undefined && scope.root.$ref === activeRef)) && !scope.refCache.has('#')) {
      scope.refCache.set('#', objectType);
    }
    if (activeRef && !scope.refCache.has(activeRef)) {
      scope.refCache.set(activeRef, objectType);
    }
    this.namedTypes.set(typeName, { type: objectType, fingerprint, namespace: 'output' });
    return objectType;
  }

  private compileOutputUnion(
    branches: readonly unknown[],
    scope: RefScope,
    explicitTitle: string | undefined,
    description: string | undefined,
    hint: string,
    location: string
  ): GraphQLUnionType | GraphQLObjectType {
    const unionName = explicitTitle ?? hint;
    assertValidGraphQLName(unionName, 'union type', location);
    this.assertNotFederationReservedTypeName(unionName, location);

    const members: GraphQLObjectType[] = [];
    const seenMembers = new Set<GraphQLObjectType>();

    for (let i = 0; i < branches.length; i += 1) {
      const branch = branches[i];
      if (!isPlainObject(branch)) {
        throw new ConfigurationError(
          `[createSchema] ${location}: union member at index ${i} must be an object schema.`
        );
      }
      const memberHint = typeof branch.title === 'string' ? branch.title : `${unionName}Member${i + 1}`;
      const compiled = this.compileJsonSchemaOutput(branch, scope, `${location}[${i}]`, memberHint);
      const unwrappedMember = this.gql.isNonNullType(compiled.type) ? compiled.type.ofType : compiled.type;
      if (!this.gql.isObjectType(unwrappedMember)) {
        throw new ConfigurationError(
          `[createSchema] ${location}: GraphQL unions can only contain object types; member "${unwrappedMember.toString()}" is not an object type.`
        );
      }
      if (!seenMembers.has(unwrappedMember)) {
        seenMembers.add(unwrappedMember);
        members.push(unwrappedMember);
      }
    }

    if (members.length === 0) {
      throw new ConfigurationError(
        `[createSchema] ${location}: GraphQL union "${unionName}" must have at least one object member.`
      );
    }
    if (members.length === 1 && members[0]) {
      return members[0];
    }

    const fingerprint = `union:${members
      .map((m) => m.name)
      .sort()
      .join('|')}`;
    const existing = this.namedTypes.get(unionName);
    if (existing) {
      if (
        existing.namespace === 'output' &&
        existing.fingerprint === fingerprint &&
        this.gql.isUnionType(existing.type)
      ) {
        return existing.type;
      }
      throw new ConfigurationError(
        `[createSchema] ${location}: duplicate type name "${unionName}" with incompatible union definition.`
      );
    }

    const explicitResolveType = this.resolveTypeMap[unionName];
    const missingIsTypeOf = members.filter((member) => typeof member.isTypeOf !== 'function');
    if (!explicitResolveType && missingIsTypeOf.length > 0) {
      throw new ConfigurationError(
        `[createSchema] ${location}: GraphQL union "${unionName}" requires either \`resolveType.${unionName}\` in createSchema() ` +
          `or \`isTypeOf\` on every member object type (missing on: ${missingIsTypeOf.map((m) => m.name).join(', ')}).`
      );
    }

    const unionType = new this.gql.GraphQLUnionType({
      name: unionName,
      description,
      types: members,
      resolveType: explicitResolveType,
    });
    this.namedTypes.set(unionName, { type: unionType, fingerprint, namespace: 'output' });
    return unionType;
  }

  private compileJsonSchemaInput(
    rawNode: JsonSchema,
    scope: RefScope,
    location: string,
    hint: string,
    scalarOverride?: string,
    activeRef?: string
  ): {
    readonly type: GraphQLInputType;
    readonly isNullable: boolean;
    readonly description?: string;
    readonly hasDefault: boolean;
    readonly defaultValue?: unknown;
  } {
    const unwrapped = unwrapNullableNode(rawNode, location);
    const { node, isNullable, description, title, hasDefault, defaultValue } = unwrapped;

    if (typeof node.$ref === 'string') {
      const ref = node.$ref;
      const cached = scope.refCache.get(ref);
      if (cached && this.gql.isInputType(cached)) {
        return { type: cached, isNullable, description, hasDefault, defaultValue };
      }
      const target = resolveLocalRefTarget(ref, scope.root, scope.defs);
      if (!target) {
        throw new ConfigurationError(`[createSchema] ${location}: unresolved JSON Schema $ref "${ref}".`);
      }
      const refHint =
        title ?? (ref === '#' ? hint : `${pascalCase(decodeRefSegment(ref.split('/').pop() ?? hint))}Input`);
      const compiled = this.compileJsonSchemaInput(target, scope, location, refHint, scalarOverride, ref);
      return {
        type: compiled.type,
        isNullable: isNullable || compiled.isNullable,
        description: description ?? compiled.description,
        hasDefault: hasDefault || compiled.hasDefault,
        defaultValue: hasDefault ? defaultValue : compiled.defaultValue,
      };
    }

    const leaf = this.compilePrimitiveOrScalar(node, unwrapped, location, hint, scalarOverride);
    if (leaf !== null) {
      return { type: leaf, isNullable, description, hasDefault, defaultValue };
    }

    if (isEmptyUnconstrainedSchema(node)) {
      if (this.jsonScalarEnabled) {
        return {
          type: this.resolveScalarByName('JSON', location),
          isNullable,
          description,
          hasDefault,
          defaultValue,
        };
      }
      throw new ConfigurationError(
        `[createSchema] ${location}: unconstrained schema (z.unknown()/z.any()) cannot be represented in GraphQL input. Enable \`jsonScalar: true\` or use a concrete schema.`
      );
    }

    if (node.type === 'array' || 'items' in node || 'prefixItems' in node) {
      if (Array.isArray(node.prefixItems) || Array.isArray(node.items)) {
        throw new ConfigurationError(
          `[createSchema] ${location}: tuple schemas (z.tuple) cannot be represented in GraphQL input.`
        );
      }
      if (!isPlainObject(node.items)) {
        throw new ConfigurationError(
          `[createSchema] ${location}: array input schema must define an object "items" schema.`
        );
      }
      const itemCompiled = this.compileJsonSchemaInput(node.items, scope, `${location}[]`, `${hint}Item`);
      const itemType: GraphQLInputType =
        itemCompiled.isNullable || this.gql.isNonNullType(itemCompiled.type)
          ? itemCompiled.type
          : new this.gql.GraphQLNonNull(itemCompiled.type);
      return { type: new this.gql.GraphQLList(itemType), isNullable, description, hasDefault, defaultValue };
    }

    const unionKey = Array.isArray(node.anyOf) ? 'anyOf' : Array.isArray(node.oneOf) ? 'oneOf' : null;
    if (unionKey !== null) {
      const branches = (node[unionKey] as unknown[]).filter((branch) => !isNullBranch(branch));
      if (branches.length === 1 && isPlainObject(branches[0])) {
        const inner = this.compileJsonSchemaInput(branches[0], scope, location, hint, scalarOverride, activeRef);
        return {
          type: inner.type,
          isNullable: isNullable || inner.isNullable,
          description: description ?? inner.description,
          hasDefault: hasDefault || inner.hasDefault,
          defaultValue: hasDefault ? defaultValue : inner.defaultValue,
        };
      }
      const literalValues = this.tryExtractLiteralEnumValues(branches);
      if (literalValues !== null) {
        return {
          type: this.compileEnum(literalValues, title, description, hint, location),
          isNullable,
          description,
          hasDefault,
          defaultValue,
        };
      }
      throw new ConfigurationError(
        `[createSchema] ${location}: union types are not supported in GraphQL input position.`
      );
    }

    if (Array.isArray(node.allOf)) {
      const merged = this.mergeAllOfObjectSchemas(node.allOf, scope.root, scope.defs, location);
      const inputObj = this.compileInputObject(merged, scope, title, description, hint, location, activeRef);
      return { type: inputObj, isNullable, description, hasDefault, defaultValue };
    }

    if (node.type === 'object' || isPlainObject(node.properties)) {
      if (isOpenRecordSchema(node)) {
        if (this.jsonScalarEnabled) {
          return {
            type: this.resolveScalarByName('JSON', location),
            isNullable,
            description,
            hasDefault,
            defaultValue,
          };
        }
        throw new ConfigurationError(
          `[createSchema] ${location}: open record/map schema (e.g. z.record(...)) is not supported by default in GraphQL input. Enable \`jsonScalar: true\` or define explicit input fields.`
        );
      }
      const inputObj = this.compileInputObject(node, scope, title, description, hint, location, activeRef);
      return { type: inputObj, isNullable, description, hasDefault, defaultValue };
    }

    throw new ConfigurationError(
      `[createSchema] ${location}: unsupported JSON Schema node in input position (${JSON.stringify(node)}).`
    );
  }

  private resolveInputTypeName(baseName: string, location: string): string {
    assertValidGraphQLName(baseName, 'input type', location);
    this.assertNotFederationReservedTypeName(baseName, location);
    const existing = this.namedTypes.get(baseName);
    if (existing && existing.namespace !== 'input') {
      // Separate input vs output namespace: suffix `<Name>Input` when shared with output type.
      const suffixed = baseName.endsWith('Input') ? baseName : `${baseName}Input`;
      assertValidGraphQLName(suffixed, 'input type', location);
      this.assertNotFederationReservedTypeName(suffixed, location);
      return suffixed;
    }
    return baseName;
  }

  private compileInputObject(
    node: JsonSchema,
    scope: RefScope,
    explicitTitle: string | undefined,
    description: string | undefined,
    hint: string,
    location: string,
    activeRef?: string
  ): GraphQLInputObjectType {
    const props = isPlainObject(node.properties) ? node.properties : {};
    const propNames = Object.keys(props);
    if (propNames.length === 0) {
      throw new ConfigurationError(
        `[createSchema] ${location}: GraphQL input object type "${explicitTitle ?? hint}" must define at least one field.`
      );
    }

    const baseName = explicitTitle ?? hint;
    const typeName = this.resolveInputTypeName(baseName, location);
    const fingerprint = `input:${computeStructuralFingerprint(node, scope.root, scope.defs)}`;

    const existing = this.namedTypes.get(typeName);
    if (existing) {
      if (
        existing.namespace === 'input' &&
        existing.fingerprint === fingerprint &&
        this.gql.isInputObjectType(existing.type)
      ) {
        return existing.type;
      }
      throw new ConfigurationError(
        `[createSchema] ${location}: distinct input schemas collide on GraphQL input type name "${typeName}". Assign unique names via .meta({ title }).`
      );
    }

    const requiredSet = new Set<string>(
      Array.isArray(node.required) ? node.required.filter((entry): entry is string => typeof entry === 'string') : []
    );

    const isRootNode = node === scope.root;
    const inputType: GraphQLInputObjectType = new this.gql.GraphQLInputObjectType({
      name: typeName,
      description,
      fields: () => {
        const fields: GraphQLInputFieldConfigMap = {};
        for (const propName of propNames) {
          const fieldLoc = `${typeName}.${propName}`;
          assertValidGraphQLName(propName, 'input field', fieldLoc);
          const propSchema = props[propName];
          if (!isPlainObject(propSchema)) {
            throw new ConfigurationError(`[createSchema] ${fieldLoc}: invalid input property schema.`);
          }
          const compiled = this.compileJsonSchemaInput(
            propSchema,
            scope,
            fieldLoc,
            `${typeName}${pascalCase(propName)}Input`
          );
          const isRequired = requiredSet.has(propName);
          const canBeNonNull = isRequired && !compiled.isNullable && compiled.defaultValue !== null;
          fields[propName] = {
            type:
              canBeNonNull && !this.gql.isNonNullType(compiled.type)
                ? new this.gql.GraphQLNonNull(compiled.type)
                : compiled.type,
            description: compiled.description,
            ...(compiled.hasDefault && !(canBeNonNull && compiled.defaultValue === null)
              ? { defaultValue: compiled.defaultValue }
              : {}),
          };
        }
        this.materializedInputs.add(inputType);
        return fields;
      },
    });

    if ((isRootNode || (activeRef !== undefined && scope.root.$ref === activeRef)) && !scope.refCache.has('#')) {
      scope.refCache.set('#', inputType);
    }
    if (activeRef && !scope.refCache.has(activeRef)) {
      scope.refCache.set(activeRef, inputType);
    }
    this.namedTypes.set(typeName, { type: inputType, fingerprint, namespace: 'input' });
    return inputType;
  }

  private prepareAllPass1Outputs(): void {
    let prevQueueLen = -1;
    let prevTypesSize = -1;
    while (prevQueueLen !== this.objectsQueue.length || prevTypesSize !== this.namedTypes.size) {
      prevQueueLen = this.objectsQueue.length;
      prevTypesSize = this.namedTypes.size;
      for (let i = 0; i < this.objectsQueue.length; i += 1) {
        const rec = this.objectsQueue[i];
        if (rec) {
          this.prepareObjectOutputs(rec);
        }
      }
      // Materialize anonymous output objects (which have no input arguments) so any
      // nested output objects/enums/unions claim their output names in Pass 1 too.
      for (const entry of Array.from(this.namedTypes.values())) {
        if (
          this.gql.isObjectType(entry.type) &&
          !this.objectRecordsByName.has(entry.type.name) &&
          !this.materializedObjects.has(entry.type)
        ) {
          entry.type.getFields();
        }
      }
    }
  }

  private materializeAllPendingTypes(): void {
    let prevCount = -1;
    while (prevCount !== this.namedTypes.size) {
      prevCount = this.namedTypes.size;
      for (const entry of Array.from(this.namedTypes.values())) {
        if (this.gql.isObjectType(entry.type) && !this.materializedObjects.has(entry.type)) {
          entry.type.getFields();
        } else if (this.gql.isInputObjectType(entry.type) && !this.materializedInputs.has(entry.type)) {
          entry.type.getFields();
        }
      }
    }
  }

  compile(options: CreateSchemaOptions<unknown, unknown>): GraphQLSchema {
    const schemaDirectives = validateDirectivesList(options.schemaDirectives, 'schema');
    this.assertFederationVersion(schemaDirectives, 'schema');
    const queryEntries = options.query ? Object.entries(options.query) : [];
    const mutationEntries = options.mutation ? Object.entries(options.mutation) : [];

    // Pass 1: Compile ALL output types FIRST (queries, mutations, registered objects,
    // and anonymous output objects) without compiling ANY `schema.input` arguments yet,
    // so every output type name is reserved before any input type chooses `<Name>Input`.
    const preparedQueries = [];
    for (const [fieldName, queryDef] of queryEntries) {
      const prepared = this.compileOperationOutput('Query', fieldName, queryDef);
      if (prepared !== null) {
        preparedQueries.push(prepared);
      }
    }

    const preparedMutations = [];
    for (const [fieldName, mutationDef] of mutationEntries) {
      const prepared = this.compileOperationOutput('Mutation', fieldName, mutationDef);
      if (prepared !== null) {
        preparedMutations.push(prepared);
      }
    }

    this.prepareAllPass1Outputs();

    // Pass 2: Compile ALL input arguments (registered object fields, Query, Mutation)
    // and materialize all remaining objects & input types fail-fast.
    for (let i = 0; i < this.objectsQueue.length; i += 1) {
      const rec = this.objectsQueue[i];
      if (rec && !this.materializedObjects.has(rec.objectType)) {
        rec.objectType.getFields();
      }
    }

    const queryFields: GraphQLFieldConfigMap<unknown, unknown> = {};
    for (const prepared of preparedQueries) {
      queryFields[prepared.fieldName] = this.finalizeOperationField(prepared);
    }

    const mutationFields: GraphQLFieldConfigMap<unknown, unknown> = {};
    for (const prepared of preparedMutations) {
      mutationFields[prepared.fieldName] = this.finalizeOperationField(prepared);
    }

    this.materializeAllPendingTypes();

    // Federation v2 artifacts
    let federationArtifacts: ReturnType<typeof buildFederationArtifacts> | null = null;
    if (this.federationOpts.enabled) {
      const resolvableEntities: FederationEntityEntry[] = [];
      for (const rec of this.objectsQueue) {
        if (rec.isResolvableEntity) {
          resolvableEntities.push({
            name: rec.name,
            objectType: rec.objectType,
            resolveReference: rec.def.resolveReference as
              | ((params: { ref: Record<string, unknown> & { readonly __typename: string }; ctx: unknown }) => unknown)
              | undefined,
          });
        }
      }

      federationArtifacts = buildFederationArtifacts(this.gql, this.federationOpts, resolvableEntities);
      for (const [fedFieldName, fedFieldConfig] of Object.entries(federationArtifacts.queryFields)) {
        if (fedFieldName in queryFields) {
          throw new ConfigurationError(
            `[createSchema] Query.${fedFieldName} is reserved when Apollo Federation is enabled.`
          );
        }
        queryFields[fedFieldName] = fedFieldConfig;
      }
    }

    if (Object.keys(queryFields).length === 0) {
      throw new ConfigurationError(
        '[createSchema] Query must define at least one exposed field (or enable `federation: true`).'
      );
    }

    const queryType = new this.gql.GraphQLObjectType({
      name: 'Query',
      fields: queryFields,
    });

    const mutationType =
      Object.keys(mutationFields).length > 0
        ? new this.gql.GraphQLObjectType({
            name: 'Mutation',
            fields: mutationFields,
          })
        : undefined;

    // Force-materialize any remaining anonymous objects & input objects so any deferred errors throw fail-fast!
    this.materializeAllPendingTypes();

    // Assemble schema types & directives
    const extraTypes: GraphQLNamedType[] = [];
    const seenExtraTypes = new Set<string>();
    for (const entry of this.namedTypes.values()) {
      if (!seenExtraTypes.has(entry.type.name)) {
        seenExtraTypes.add(entry.type.name);
        extraTypes.push(entry.type);
      }
    }
    if (federationArtifacts) {
      for (const fedType of federationArtifacts.extraTypes) {
        if (!seenExtraTypes.has(fedType.name)) {
          seenExtraTypes.add(fedType.name);
          extraTypes.push(fedType);
        }
      }
    }

    const allDirectives: GraphQLDirective[] = [...this.gql.specifiedDirectives];
    const seenDirectiveNames = new Set<string>(allDirectives.map((d) => d.name));
    if (federationArtifacts) {
      for (const fedDir of federationArtifacts.directives) {
        if (!seenDirectiveNames.has(fedDir.name)) {
          seenDirectiveNames.add(fedDir.name);
          allDirectives.push(fedDir);
        }
      }
    }
    for (const customDir of this.customDirectives) {
      if (seenDirectiveNames.has(customDir.name)) {
        throw new ConfigurationError(
          `[createSchema] directive "@${customDir.name}" conflicts with a built-in or Federation directive.`
        );
      }
      seenDirectiveNames.add(customDir.name);
      allDirectives.push(customDir);
    }

    const schema = new this.gql.GraphQLSchema({
      query: queryType,
      mutation: mutationType,
      types: extraTypes,
      directives: allDirectives,
      extensions: schemaDirectives.length > 0 ? { directives: schemaDirectives } : undefined,
    });

    if (federationArtifacts) {
      federationArtifacts.bindSchema(schema);
    }

    const validationErrors = this.gql.validateSchema(schema);
    if (validationErrors.length > 0) {
      throw new ConfigurationError(
        `[createSchema] Invalid GraphQL schema:\n${validationErrors.map((err) => `  - ${err.message}`).join('\n')}`
      );
    }

    // Wire per-request loaders onto the schema via `GRAPHQL_LOADERS_SYMBOL`
    if (options.loaders !== undefined) {
      if (
        options.loaders === null ||
        typeof options.loaders !== 'object' ||
        typeof options.loaders.create !== 'function'
      ) {
        throw new ConfigurationError(
          '[createSchema] loaders must be a LoaderDefinitionSet created by defineLoaders() (with a create() method).'
        );
      }
      Object.defineProperty(schema, GRAPHQL_LOADERS_SYMBOL, {
        value: options.loaders,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    }

    // Development only, like the other `'development'`-gated GraphQL defaults. There is no request
    // context at build time, so this resolves to `NODE_ENV === 'development'`.
    if (resolveDevFlag('development')) {
      for (const location of this.floatIntegerLocations) {
        logger.warn(
          `[createSchema] ${location}: integer schema allows values outside the 32-bit GraphQL Int range (${GRAPHQL_INT_MIN}..${GRAPHQL_INT_MAX}), so it maps to Float. ` +
            'Declare minimum/maximum within that range (e.g. z.int32()) to get Int, or choose the type with gqlScalar().'
        );
      }
    }

    return schema;
  }
}

/**
 * Compiles code-first `query()`, `mutation()`, and `object()` definitions backed by
 * Standard JSON Schema (Zod v4, ArkType v2, Valibot with `toStandardJsonSchema`) into
 * a validated `GraphQLSchema` with fail-fast checks, sync-first `withArgs` validation,
 * field-level auth enforcement, auto-wired `loaders`, custom directives, and optional
 * Apollo Federation v2 support.
 */
export function createSchema<TLoaders = unknown, TContext = DefaultGraphQLSchemaContext<TLoaders, DefaultVectorTypes>>(
  options: CreateSchemaOptions<TLoaders, TContext>
): GraphQLSchema {
  if (!isPlainObject(options)) {
    throw new ConfigurationError('[createSchema] options must be a plain object.');
  }
  const gql = requireGraphqlPeer();
  const compiler = new SchemaCompiler(gql, options as CreateSchemaOptions<unknown, unknown>);
  return compiler.compile(options as CreateSchemaOptions<unknown, unknown>);
}
