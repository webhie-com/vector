import type {
  ConstDirectiveNode,
  ConstValueNode,
  GraphQLArgument,
  GraphQLDirective,
  GraphQLEnumType,
  GraphQLFieldConfig,
  GraphQLFieldConfigMap,
  GraphQLInputObjectType,
  GraphQLInterfaceType,
  GraphQLNamedType,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLUnionType,
} from 'graphql';
import { ConfigurationError } from '../errors';
import { isPlainObject } from '../openapi/schema-normalize';
import { isError } from '../utils/thrown-value';
import type {
  DirectiveApplication,
  EntityReference,
  FederationFieldOptions,
  FederationKeyDef,
  FederationOptions,
  FederationVersion,
} from './define';
import { GRAPHQL_NO_INFO_SYMBOL } from './executor';
import { type GraphQLPeerModule, requireGraphqlPeer } from './require-peer';

export const DEFAULT_FEDERATION_VERSION: FederationVersion = '2.7';
export const DEFAULT_MAX_REPRESENTATIONS = 100;

const VALID_FEDERATION_VERSIONS = new Set<string>(['2.0', '2.3', '2.7']);

const FEDERATION_DIRECTIVE_NAMES = new Set<string>([
  'link',
  'key',
  'external',
  'requires',
  'provides',
  'shareable',
  'override',
  'inaccessible',
  'tag',
  'composeDirective',
  'interfaceObject',
  'extends',
]);

const FEDERATION_IMPORT_ORDER: readonly string[] = [
  'key',
  'external',
  'requires',
  'provides',
  'shareable',
  'override',
  'inaccessible',
  'tag',
  'composeDirective',
  'interfaceObject',
  'extends',
];

export const FEDERATION_INTERNAL_TYPE_NAMES = new Set<string>([
  '_Service',
  '_Entity',
  '_Any',
  '_FieldSet',
  'link__Import',
  'link__Purpose',
]);

const DEFAULT_DEPRECATION_REASON = 'No longer supported';

export interface NormalizedFederationOptions {
  readonly enabled: boolean;
  readonly version: FederationVersion;
  readonly maxRepresentations: number;
}

export interface NormalizedFederationKey {
  readonly fields: string;
  readonly resolvable: boolean;
}

export interface FederationEntityEntry {
  readonly name: string;
  readonly objectType: GraphQLObjectType;
  readonly resolveReference?: (params: { ref: EntityReference; ctx: unknown }) => unknown;
}

export interface FederationSchemaArtifacts {
  readonly directives: readonly GraphQLDirective[];
  readonly extraTypes: readonly GraphQLNamedType[];
  readonly queryFields: GraphQLFieldConfigMap<unknown, unknown>;
  readonly bindSchema: (schema: GraphQLSchema) => void;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    value !== undefined &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export function normalizeFederationOptions(
  federation: boolean | FederationOptions | undefined
): NormalizedFederationOptions {
  if (!federation) {
    return {
      enabled: false,
      version: DEFAULT_FEDERATION_VERSION,
      maxRepresentations: DEFAULT_MAX_REPRESENTATIONS,
    };
  }
  if (federation === true) {
    return {
      enabled: true,
      version: DEFAULT_FEDERATION_VERSION,
      maxRepresentations: DEFAULT_MAX_REPRESENTATIONS,
    };
  }
  if (!isPlainObject(federation)) {
    throw new ConfigurationError('[createSchema] federation option must be a boolean or FederationOptions object.');
  }

  const rawVersion = federation.version ?? DEFAULT_FEDERATION_VERSION;
  if (typeof rawVersion !== 'string' || !VALID_FEDERATION_VERSIONS.has(rawVersion)) {
    throw new ConfigurationError(
      `[createSchema] unsupported federation version "${String(rawVersion)}". Supported versions: "2.0", "2.3", "2.7".`
    );
  }
  const version = rawVersion as FederationVersion;

  const rawMaxReps = federation.maxRepresentations ?? DEFAULT_MAX_REPRESENTATIONS;
  if (typeof rawMaxReps !== 'number' || !Number.isInteger(rawMaxReps) || rawMaxReps < 1) {
    throw new ConfigurationError(
      `[createSchema] federation.maxRepresentations must be a positive integer, received ${String(rawMaxReps)}.`
    );
  }

  return {
    enabled: true,
    version,
    maxRepresentations: rawMaxReps,
  };
}

/** The Federation version that introduced each version-gated directive or argument Vector can emit. */
const FEDERATION_FEATURES: readonly {
  readonly name: string;
  readonly since: string;
  readonly usedBy: (app: DirectiveApplication) => boolean;
}[] = [
  { name: '@composeDirective', since: '2.1', usedBy: (app) => app.name === 'composeDirective' },
  { name: '@interfaceObject', since: '2.3', usedBy: (app) => app.name === 'interfaceObject' },
  {
    name: '@override(label:)',
    since: '2.7',
    usedBy: (app) => app.name === 'override' && app.args?.label !== undefined,
  },
];

function isVersionAtLeast(version: string, minimum: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const [minMajor = 0, minMinor = 0] = minimum.split('.').map(Number);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

/**
 * Throws when `directives` use a Federation directive or argument newer than the pinned `version`
 * (VEC-104): the subgraph SDL links that version, which does not define it, so composition would fail.
 */
export function assertFederationVersionSupports(
  directives: readonly DirectiveApplication[],
  version: FederationVersion,
  location: string
): void {
  for (const app of directives) {
    const feature = FEDERATION_FEATURES.find((candidate) => candidate.usedBy(app));
    if (feature && !isVersionAtLeast(version, feature.since)) {
      throw new ConfigurationError(
        `[createSchema] ${location}: ${feature.name} requires Apollo Federation ${feature.since} or later, but federation.version is "${version}".`
      );
    }
  }
}

export function normalizeFederationKeys(
  keys: FederationKeyDef | readonly FederationKeyDef[] | undefined,
  objectName: string
): readonly NormalizedFederationKey[] {
  if (keys === undefined) {
    return [];
  }
  const rawList = Array.isArray(keys) ? keys : [keys];
  const result: NormalizedFederationKey[] = [];

  for (const item of rawList) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length === 0) {
        throw new ConfigurationError(`[createSchema] object "${objectName}": Federation key fields must be non-empty.`);
      }
      result.push({ fields: trimmed, resolvable: true });
    } else if (isPlainObject(item) && typeof item.fields === 'string') {
      const trimmed = item.fields.trim();
      if (trimmed.length === 0) {
        throw new ConfigurationError(`[createSchema] object "${objectName}": Federation key fields must be non-empty.`);
      }
      result.push({ fields: trimmed, resolvable: item.resolvable !== false });
    } else {
      throw new ConfigurationError(
        `[createSchema] object "${objectName}": invalid Federation key definition. Expected a field selection string or { fields, resolvable? }.`
      );
    }
  }

  return result;
}

export function buildObjectFederationDirectives(
  keys: readonly NormalizedFederationKey[],
  options: {
    readonly shareable?: boolean;
    readonly inaccessible?: boolean;
    readonly tags?: readonly string[];
  }
): DirectiveApplication[] {
  const directives: DirectiveApplication[] = [];

  for (const key of keys) {
    directives.push({
      name: 'key',
      args: key.resolvable ? { fields: key.fields } : { fields: key.fields, resolvable: false },
    });
  }
  if (options.shareable) {
    directives.push({ name: 'shareable' });
  }
  if (options.inaccessible) {
    directives.push({ name: 'inaccessible' });
  }
  if (options.tags) {
    for (const tag of options.tags) {
      directives.push({ name: 'tag', args: { name: tag } });
    }
  }

  return directives;
}

export function buildFieldFederationDirectives(
  options: FederationFieldOptions,
  isExternalField: boolean
): DirectiveApplication[] {
  const directives: DirectiveApplication[] = [];

  if (options.external || isExternalField) {
    directives.push({ name: 'external' });
  }
  if (typeof options.requires === 'string' && options.requires.trim().length > 0) {
    directives.push({ name: 'requires', args: { fields: options.requires.trim() } });
  }
  if (typeof options.provides === 'string' && options.provides.trim().length > 0) {
    directives.push({ name: 'provides', args: { fields: options.provides.trim() } });
  }
  if (options.shareable) {
    directives.push({ name: 'shareable' });
  }
  if (options.override !== undefined) {
    if (typeof options.override === 'string') {
      directives.push({ name: 'override', args: { from: options.override } });
    } else {
      const overrideArgs: Record<string, unknown> = { from: options.override.from };
      if (options.override.label !== undefined) {
        overrideArgs.label = options.override.label;
      }
      directives.push({ name: 'override', args: overrideArgs });
    }
  }
  if (options.inaccessible) {
    directives.push({ name: 'inaccessible' });
  }
  if (options.tags) {
    for (const tag of options.tags) {
      directives.push({ name: 'tag', args: { name: tag } });
    }
  }

  return directives;
}

/**
 * Builds the Federation v2 built-in scalars, enums, directives, `_Service`, `_Entity`,
 * and `Query._service` / `Query._entities` fields.
 */
export function buildFederationArtifacts(
  gql: GraphQLPeerModule,
  options: NormalizedFederationOptions,
  entities: readonly FederationEntityEntry[]
): FederationSchemaArtifacts {
  const anyScalar = new gql.GraphQLScalarType({
    name: '_Any',
    serialize: (value: unknown): unknown => value,
    parseValue: (value: unknown): unknown => value,
    parseLiteral: (ast, variables) => gql.valueFromASTUntyped(ast, variables ?? undefined),
  });

  const fieldSetScalar = new gql.GraphQLScalarType({
    name: '_FieldSet',
    serialize: (value: unknown): unknown => value,
    parseValue: (value: unknown): unknown => value,
    parseLiteral: (ast) => (ast.kind === gql.Kind.STRING ? ast.value : undefined),
  });

  const linkImportScalar = new gql.GraphQLScalarType({
    name: 'link__Import',
    serialize: (value: unknown): unknown => value,
    parseValue: (value: unknown): unknown => value,
    parseLiteral: (ast, variables) => gql.valueFromASTUntyped(ast, variables ?? undefined),
  });

  const linkPurposeEnum = new gql.GraphQLEnumType({
    name: 'link__Purpose',
    values: {
      SECURITY: { value: 'SECURITY' },
      EXECUTION: { value: 'EXECUTION' },
    },
  });

  const loc = gql.DirectiveLocation;
  const nonNullString = new gql.GraphQLNonNull(gql.GraphQLString);
  const nonNullFieldSet = new gql.GraphQLNonNull(fieldSetScalar);

  const federationDirectives: GraphQLDirective[] = [
    new gql.GraphQLDirective({
      name: 'link',
      locations: [loc.SCHEMA],
      isRepeatable: true,
      args: {
        url: { type: nonNullString },
        as: { type: gql.GraphQLString },
        for: { type: linkPurposeEnum },
        import: { type: new gql.GraphQLList(linkImportScalar) },
      },
    }),
    new gql.GraphQLDirective({
      name: 'key',
      locations: [loc.OBJECT, loc.INTERFACE],
      isRepeatable: true,
      args: {
        fields: { type: nonNullFieldSet },
        resolvable: { type: gql.GraphQLBoolean, defaultValue: true },
      },
    }),
    new gql.GraphQLDirective({
      name: 'external',
      locations: [loc.OBJECT, loc.FIELD_DEFINITION],
    }),
    new gql.GraphQLDirective({
      name: 'requires',
      locations: [loc.FIELD_DEFINITION],
      args: {
        fields: { type: nonNullFieldSet },
      },
    }),
    new gql.GraphQLDirective({
      name: 'provides',
      locations: [loc.FIELD_DEFINITION],
      args: {
        fields: { type: nonNullFieldSet },
      },
    }),
    new gql.GraphQLDirective({
      name: 'shareable',
      locations: [loc.OBJECT, loc.FIELD_DEFINITION],
      isRepeatable: true,
    }),
    new gql.GraphQLDirective({
      name: 'override',
      locations: [loc.FIELD_DEFINITION],
      args: {
        from: { type: nonNullString },
        label: { type: gql.GraphQLString },
      },
    }),
    new gql.GraphQLDirective({
      name: 'inaccessible',
      locations: [
        loc.FIELD_DEFINITION,
        loc.OBJECT,
        loc.INTERFACE,
        loc.UNION,
        loc.ARGUMENT_DEFINITION,
        loc.SCALAR,
        loc.ENUM,
        loc.ENUM_VALUE,
        loc.INPUT_OBJECT,
        loc.INPUT_FIELD_DEFINITION,
      ],
    }),
    new gql.GraphQLDirective({
      name: 'tag',
      locations: [
        loc.FIELD_DEFINITION,
        loc.OBJECT,
        loc.INTERFACE,
        loc.UNION,
        loc.ARGUMENT_DEFINITION,
        loc.SCALAR,
        loc.ENUM,
        loc.ENUM_VALUE,
        loc.INPUT_OBJECT,
        loc.INPUT_FIELD_DEFINITION,
      ],
      isRepeatable: true,
      args: {
        name: { type: nonNullString },
      },
    }),
    new gql.GraphQLDirective({
      name: 'composeDirective',
      locations: [loc.SCHEMA],
      isRepeatable: true,
      args: {
        name: { type: nonNullString },
      },
    }),
    new gql.GraphQLDirective({
      name: 'interfaceObject',
      locations: [loc.OBJECT],
    }),
  ];

  const serviceType = new gql.GraphQLObjectType({
    name: '_Service',
    fields: {
      sdl: { type: nonNullString },
    },
  });

  let boundSchema: GraphQLSchema | null = null;
  let cachedSubgraphSdl: string | null = null;

  const serviceResolver = (): { sdl: string } => {
    if (cachedSubgraphSdl === null) {
      if (boundSchema === null) {
        throw new gql.GraphQLError('Federation schema is not initialized.');
      }
      cachedSubgraphSdl = printFederationSubgraphSDL(boundSchema, options.version, gql);
    }
    return { sdl: cachedSubgraphSdl };
  };
  (serviceResolver as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL] = true;

  const queryFields: GraphQLFieldConfigMap<unknown, unknown> = {
    _service: {
      type: new gql.GraphQLNonNull(serviceType),
      resolve: serviceResolver,
    },
  };

  const extraTypes: GraphQLNamedType[] = [anyScalar, fieldSetScalar, serviceType];

  if (entities.length > 0) {
    const entityByName = new Map<string, FederationEntityEntry>();
    for (const entity of entities) {
      entityByName.set(entity.name, entity);
    }

    // WeakMap preserves concrete entity type without mutating frozen/cached loader values.
    const entityTypeMap = new WeakMap<object, string>();

    const cloneForEntityTag = (value: object): object => {
      try {
        return Object.create(
          Object.getPrototypeOf(value) as object | null,
          Object.getOwnPropertyDescriptors(value)
        ) as object;
      } catch {
        return Object.create(value) as object;
      }
    };

    const tagEntityValue = (value: unknown, typeName: string): unknown => {
      if (value === null || value === undefined) {
        return null;
      }
      if (typeof value === 'object') {
        const existing = entityTypeMap.get(value);
        if (existing === undefined || existing === typeName) {
          entityTypeMap.set(value, typeName);
          return value;
        }
        // Distinct entity type resolving to the same shared/frozen reference: wrap
        // without mutating the original so each slot keeps its own __typename.
        const wrapper = cloneForEntityTag(value);
        entityTypeMap.set(wrapper, typeName);
        return wrapper;
      }
      return value;
    };

    const entityUnion = new gql.GraphQLUnionType({
      name: '_Entity',
      types: entities.map((entry) => entry.objectType),
      resolveType(value: unknown): string | undefined {
        if (value !== null && typeof value === 'object') {
          const tagged = entityTypeMap.get(value);
          if (tagged !== undefined) {
            return tagged;
          }
          const explicit = (value as { __typename?: unknown }).__typename;
          if (typeof explicit === 'string') {
            return explicit;
          }
        }
        return undefined;
      },
    });

    extraTypes.push(entityUnion);

    const maxReps = options.maxRepresentations;

    const entitiesResolver = (_parent: unknown, args: Record<string, unknown>, ctx: unknown): unknown[] => {
      const representations = args.representations;
      if (!Array.isArray(representations)) {
        throw new gql.GraphQLError('Invalid _entities representations: expected an array.', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }

      if (representations.length > maxReps) {
        throw new gql.GraphQLError(
          `Too many entity representations: received ${representations.length}, maximum allowed is ${maxReps}.`,
          { extensions: { code: 'BAD_USER_INPUT' } }
        );
      }

      // Validate ALL representations upfront before invoking any resolveReference.
      const validated: Array<{ readonly entry: FederationEntityEntry; readonly ref: EntityReference }> = [];
      for (let i = 0; i < representations.length; i += 1) {
        const rep = representations[i];
        if (!isPlainObject(rep)) {
          throw new gql.GraphQLError(`Invalid entity representation at index ${i}: expected a non-null object.`, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        const typename = rep.__typename;
        if (typeof typename !== 'string' || typename.length === 0) {
          throw new gql.GraphQLError(`Invalid entity representation at index ${i}: missing string "__typename".`, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        const entry = entityByName.get(typename);
        if (!entry) {
          throw new gql.GraphQLError(
            `Unknown or non-resolvable entity type "${typename}" in _entities representation at index ${i}.`,
            { extensions: { code: 'BAD_USER_INPUT' } }
          );
        }
        validated.push({ entry, ref: rep as EntityReference });
      }

      // Dispatch ALL resolveReference calls synchronously in a single tick so
      // `ctx.loaders` batches all entity lookups into ONE microtask batch.
      const results: unknown[] = [];
      results.length = validated.length;
      for (let i = 0; i < validated.length; i += 1) {
        const item = validated[i];
        if (!item) {
          continue;
        }
        const { entry, ref } = item;
        const typeName = entry.name;

        try {
          // Only an `external` stub may omit resolveReference (createSchema() rejects any other entity
          // without one); it resolves to the representation itself.
          const resolved = entry.resolveReference ? entry.resolveReference({ ref, ctx }) : ref;
          results[i] = isPromiseLike<unknown>(resolved)
            ? Promise.resolve(resolved).then((value) => tagEntityValue(value, typeName))
            : tagEntityValue(resolved, typeName);
        } catch (error) {
          results[i] = isError(error) ? error : Promise.reject(error);
        }
      }

      return results;
    };

    (entitiesResolver as unknown as Record<symbol, unknown>)[GRAPHQL_NO_INFO_SYMBOL] = true;

    const entitiesField: GraphQLFieldConfig<unknown, unknown> = {
      type: new gql.GraphQLNonNull(new gql.GraphQLList(entityUnion)),
      args: {
        representations: {
          type: new gql.GraphQLNonNull(new gql.GraphQLList(new gql.GraphQLNonNull(anyScalar))),
        },
      },
      extensions: {
        listSize: maxReps,
      },
      resolve: entitiesResolver,
    };

    queryFields._entities = entitiesField;
  }

  return {
    directives: federationDirectives,
    extraTypes,
    queryFields,
    bindSchema(schema: GraphQLSchema): void {
      boundSchema = schema;
    },
  };
}

// ============================================================================
// SDL Printer with Directive Preservation (`printSchemaWithDirectives`)
// ============================================================================

interface PrintOptions {
  readonly gql: GraphQLPeerModule;
  readonly federationVersion?: FederationVersion;
}

interface ElementWithDirectives {
  readonly extensions?: Readonly<Record<string, unknown>> | null;
  readonly astNode?: { readonly directives?: readonly ConstDirectiveNode[] } | null;
  readonly extensionASTNodes?: readonly { readonly directives?: readonly ConstDirectiveNode[] }[] | null;
}

function printDescription(
  description: string | null | undefined,
  gql: GraphQLPeerModule,
  indent = '',
  firstInBlock = true
): string {
  if (!description) {
    return '';
  }
  const block = gql.print({ kind: gql.Kind.STRING, value: description, block: true });
  const prefix = indent && !firstInBlock ? '\n' : '';
  if (!indent) {
    return `${block}\n`;
  }
  const indented = block
    .split('\n')
    .map((line) => (line.length > 0 ? `${indent}${line}` : ''))
    .join('\n');
  return `${prefix}${indented}\n`;
}

function formatFallbackValue(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'null';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatFallbackValue(item)).join(', ')}]`;
  }
  if (typeof value === 'object') {
    const entries: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        entries.push(`${k}: ${formatFallbackValue(v)}`);
      }
    }
    return `{ ${entries.join(', ')} }`;
  }
  return JSON.stringify(String(value));
}

function formatDirectiveApplication(app: DirectiveApplication, schema: GraphQLSchema, gql: GraphQLPeerModule): string {
  const args = app.args;
  if (!args) {
    return `@${app.name}`;
  }
  const entries = Object.entries(args).filter(([, val]) => val !== undefined);
  if (entries.length === 0) {
    return `@${app.name}`;
  }

  const dirDef = schema.getDirective(app.name);
  const formattedArgs = entries.map(([argName, argVal]) => {
    const argDef = dirDef?.args.find((a) => a.name === argName);
    if (argDef) {
      const ast = gql.astFromValue(argVal, argDef.type);
      if (ast) {
        return `${argName}: ${gql.print(ast)}`;
      }
    }
    return `${argName}: ${formatFallbackValue(argVal)}`;
  });

  return `@${app.name}(${formattedArgs.join(', ')})`;
}

function collectDirectiveStrings(
  element: ElementWithDirectives,
  schema: GraphQLSchema,
  gql: GraphQLPeerModule,
  usedNames: Set<string>,
  options?: {
    readonly deprecationReason?: string | null;
    readonly specifiedByURL?: string | null;
    readonly isOneOf?: boolean;
    readonly skipNames?: ReadonlySet<string>;
  }
): string[] {
  const parts: string[] = [];
  const seenRendered = new Set<string>();
  const presentNames = new Set<string>();

  const pushUnique = (name: string, rendered: string): void => {
    if (options?.skipNames?.has(name)) {
      return;
    }
    if (!seenRendered.has(rendered)) {
      seenRendered.add(rendered);
      presentNames.add(name);
      usedNames.add(name);
      parts.push(rendered);
    }
  };

  // 1. Structured directives stored in `extensions.directives`
  const extDirectives = element.extensions?.directives;
  if (Array.isArray(extDirectives)) {
    for (const item of extDirectives) {
      if (isPlainObject(item) && typeof item.name === 'string') {
        const app = item as unknown as DirectiveApplication;
        pushUnique(app.name, formatDirectiveApplication(app, schema, gql));
      }
    }
  }

  // 2. AST directives (for schemas created via `buildSchema` / `extendSchema`)
  const astNodes: Array<{ readonly directives?: readonly ConstDirectiveNode[] }> = [];
  if (element.astNode) {
    astNodes.push(element.astNode);
  }
  if (element.extensionASTNodes) {
    for (const extNode of element.extensionASTNodes) {
      astNodes.push(extNode);
    }
  }
  for (const node of astNodes) {
    if (!node.directives) {
      continue;
    }
    for (const dirNode of node.directives) {
      pushUnique(dirNode.name.value, gql.print(dirNode));
    }
  }

  // 3. Built-in metadata directives (`@deprecated`, `@specifiedBy`, `@oneOf`)
  if (options?.specifiedByURL && !presentNames.has('specifiedBy')) {
    pushUnique('specifiedBy', `@specifiedBy(url: ${JSON.stringify(options.specifiedByURL)})`);
  }
  if (options?.isOneOf && !presentNames.has('oneOf')) {
    pushUnique('oneOf', '@oneOf');
  }
  if (
    options?.deprecationReason !== null &&
    options?.deprecationReason !== undefined &&
    !presentNames.has('deprecated')
  ) {
    const rendered =
      options.deprecationReason === DEFAULT_DEPRECATION_REASON
        ? '@deprecated'
        : `@deprecated(reason: ${JSON.stringify(options.deprecationReason)})`;
    pushUnique('deprecated', rendered);
  }

  return parts;
}

function formatDirectiveSuffix(directives: readonly string[]): string {
  return directives.length > 0 ? ` ${directives.join(' ')}` : '';
}

function printInputValue(
  arg: {
    readonly name: string;
    readonly type: GraphQLArgument['type'];
    readonly defaultValue?: unknown;
    readonly default?: { readonly literal?: ConstValueNode; readonly value?: unknown } | null;
    readonly description?: string | null;
    readonly deprecationReason?: string | null;
    readonly extensions?: Readonly<Record<string, unknown>> | null;
    readonly astNode?: { readonly directives?: readonly ConstDirectiveNode[] } | null;
  },
  schema: GraphQLSchema,
  gql: GraphQLPeerModule,
  usedNames: Set<string>
): string {
  let out = `${arg.name}: ${arg.type.toString()}`;
  if (arg.default?.literal) {
    out += ` = ${gql.print(arg.default.literal)}`;
  } else {
    const effectiveDefault = arg.defaultValue !== undefined ? arg.defaultValue : arg.default?.value;
    if (effectiveDefault !== undefined) {
      const ast = gql.astFromValue(effectiveDefault, arg.type);
      if (ast) {
        out += ` = ${gql.print(ast)}`;
      }
    }
  }
  const directives = collectDirectiveStrings(arg, schema, gql, usedNames, {
    deprecationReason: arg.deprecationReason,
  });
  return `${out}${formatDirectiveSuffix(directives)}`;
}

function printArgs(
  args: readonly GraphQLArgument[],
  indent: string,
  schema: GraphQLSchema,
  gql: GraphQLPeerModule,
  usedNames: Set<string>
): string {
  if (args.length === 0) {
    return '';
  }
  const hasDescriptions = args.some((arg) => Boolean(arg.description));
  if (!hasDescriptions) {
    return `(${args.map((arg) => printInputValue(arg, schema, gql, usedNames)).join(', ')})`;
  }
  const argIndent = `${indent}  `;
  const lines = args.map((arg, index) => {
    const desc = printDescription(arg.description, gql, argIndent, index === 0);
    return `${desc}${argIndent}${printInputValue(arg, schema, gql, usedNames)}`;
  });
  return `(\n${lines.join('\n')}\n${indent})`;
}

function printDirectiveDef(
  directive: GraphQLDirective,
  schema: GraphQLSchema,
  gql: GraphQLPeerModule,
  usedNames: Set<string>
): string {
  const desc = printDescription(directive.description, gql);
  const args = printArgs(directive.args, '', schema, gql, usedNames);
  const repeatable = directive.isRepeatable ? ' repeatable' : '';
  const locations = directive.locations.join(' | ');
  return `${desc}directive @${directive.name}${args}${repeatable} on ${locations}`;
}

function printScalarType(
  type: GraphQLScalarType,
  schema: GraphQLSchema,
  gql: GraphQLPeerModule,
  usedNames: Set<string>
): string {
  const desc = printDescription(type.description, gql);
  const directives = collectDirectiveStrings(type, schema, gql, usedNames, {
    specifiedByURL: type.specifiedByURL,
  });
  return `${desc}scalar ${type.name}${formatDirectiveSuffix(directives)}`;
}

function printObjectOrInterfaceType(
  type: GraphQLObjectType | GraphQLInterfaceType,
  keyword: 'type' | 'interface',
  schema: GraphQLSchema,
  gql: GraphQLPeerModule,
  usedNames: Set<string>,
  omitFieldNames?: ReadonlySet<string>
): string | null {
  const allFields = Object.values(type.getFields()) as Array<ReturnType<GraphQLObjectType['getFields']>[string]>;
  const fields = omitFieldNames ? allFields.filter((field) => !omitFieldNames.has(field.name)) : allFields;

  if (omitFieldNames && fields.length === 0) {
    return null;
  }

  const desc = printDescription(type.description, gql);
  const interfaces = type.getInterfaces();
  const implementsClause = interfaces.length > 0 ? ` implements ${interfaces.map((i) => i.name).join(' & ')}` : '';
  const directives = collectDirectiveStrings(type, schema, gql, usedNames);

  const fieldLines = fields.map((field, index) => {
    const fieldDesc = printDescription(field.description, gql, '  ', index === 0);
    const args = printArgs(field.args, '  ', schema, gql, usedNames);
    const fieldDirectives = collectDirectiveStrings(field, schema, gql, usedNames, {
      deprecationReason: field.deprecationReason,
    });
    return `${fieldDesc}  ${field.name}${args}: ${field.type.toString()}${formatDirectiveSuffix(fieldDirectives)}`;
  });

  if (fieldLines.length === 0) {
    return `${desc}${keyword} ${type.name}${implementsClause}${formatDirectiveSuffix(directives)}`;
  }
  return `${desc}${keyword} ${type.name}${implementsClause}${formatDirectiveSuffix(directives)} {\n${fieldLines.join('\n')}\n}`;
}

function printUnionType(
  type: GraphQLUnionType,
  schema: GraphQLSchema,
  gql: GraphQLPeerModule,
  usedNames: Set<string>
): string {
  const desc = printDescription(type.description, gql);
  const directives = collectDirectiveStrings(type, schema, gql, usedNames);
  const members = type.getTypes().map((t) => t.name);
  const membersClause = members.length > 0 ? ` = ${members.join(' | ')}` : '';
  return `${desc}union ${type.name}${formatDirectiveSuffix(directives)}${membersClause}`;
}

function printEnumType(
  type: GraphQLEnumType,
  schema: GraphQLSchema,
  gql: GraphQLPeerModule,
  usedNames: Set<string>
): string {
  const desc = printDescription(type.description, gql);
  const directives = collectDirectiveStrings(type, schema, gql, usedNames);
  const values = type.getValues().map((val, index) => {
    const valDesc = printDescription(val.description, gql, '  ', index === 0);
    const valDirectives = collectDirectiveStrings(val, schema, gql, usedNames, {
      deprecationReason: val.deprecationReason,
    });
    return `${valDesc}  ${val.name}${formatDirectiveSuffix(valDirectives)}`;
  });
  return `${desc}enum ${type.name}${formatDirectiveSuffix(directives)} {\n${values.join('\n')}\n}`;
}

function printInputObjectType(
  type: GraphQLInputObjectType,
  schema: GraphQLSchema,
  gql: GraphQLPeerModule,
  usedNames: Set<string>
): string {
  const desc = printDescription(type.description, gql);
  const directives = collectDirectiveStrings(type, schema, gql, usedNames, {
    isOneOf: (type as GraphQLInputObjectType & { isOneOf?: boolean }).isOneOf,
  });
  const fields = (
    Object.values(type.getFields()) as Array<ReturnType<GraphQLInputObjectType['getFields']>[string]>
  ).map((field, index) => {
    const fieldDesc = printDescription(field.description, gql, '  ', index === 0);
    return `${fieldDesc}  ${printInputValue(field, schema, gql, usedNames)}`;
  });
  return `${desc}input ${type.name}${formatDirectiveSuffix(directives)} {\n${fields.join('\n')}\n}`;
}

function printSchemaInternal(schema: GraphQLSchema, options: PrintOptions): string {
  const { gql, federationVersion } = options;
  const isSubgraph = federationVersion !== undefined;
  const usedDirectiveNames = new Set<string>();

  const directiveBlocks: string[] = [];
  for (const directive of schema.getDirectives()) {
    if (gql.isSpecifiedDirective(directive)) {
      continue;
    }
    if (isSubgraph && FEDERATION_DIRECTIVE_NAMES.has(directive.name)) {
      continue;
    }
    directiveBlocks.push(printDirectiveDef(directive, schema, gql, usedDirectiveNames));
  }

  const queryType = schema.getQueryType();
  const mutationType = schema.getMutationType();
  const subscriptionType = schema.getSubscriptionType();
  const subgraphQueryOmit = isSubgraph ? new Set<string>(['_service', '_entities']) : undefined;

  const typeMap = schema.getTypeMap();
  const typeNames = Object.keys(typeMap).sort((a, b) => a.localeCompare(b));
  const typeBlocks: string[] = [];

  for (const typeName of typeNames) {
    const type = typeMap[typeName];
    if (!type || gql.isIntrospectionType(type) || gql.isSpecifiedScalarType(type)) {
      continue;
    }
    if (isSubgraph && FEDERATION_INTERNAL_TYPE_NAMES.has(type.name)) {
      continue;
    }

    if (gql.isScalarType(type)) {
      typeBlocks.push(printScalarType(type, schema, gql, usedDirectiveNames));
    } else if (gql.isObjectType(type)) {
      const omitFields = type === queryType ? subgraphQueryOmit : undefined;
      const printed = printObjectOrInterfaceType(type, 'type', schema, gql, usedDirectiveNames, omitFields);
      if (printed !== null) {
        typeBlocks.push(printed);
      }
    } else if (gql.isInterfaceType(type)) {
      const printed = printObjectOrInterfaceType(type, 'interface', schema, gql, usedDirectiveNames);
      if (printed !== null) {
        typeBlocks.push(printed);
      }
    } else if (gql.isUnionType(type)) {
      typeBlocks.push(printUnionType(type, schema, gql, usedDirectiveNames));
    } else if (gql.isEnumType(type)) {
      typeBlocks.push(printEnumType(type, schema, gql, usedDirectiveNames));
    } else if (gql.isInputObjectType(type)) {
      typeBlocks.push(printInputObjectType(type, schema, gql, usedDirectiveNames));
    }
  }

  const sections: string[] = [];

  if (isSubgraph) {
    // Collect schema-level directives BEFORE building `@link(import: [...])` so
    // schema-level Federation directives (e.g. `@composeDirective`) are imported.
    const extraSchemaDirs = collectDirectiveStrings(schema, schema, gql, usedDirectiveNames, {
      skipNames: new Set<string>(['link']),
    });
    const imports = FEDERATION_IMPORT_ORDER.filter((name) => usedDirectiveNames.has(name)).map((name) => `@${name}`);
    const linkArgs =
      imports.length > 0
        ? `url: "https://specs.apollo.dev/federation/v${federationVersion}", import: [${imports.map((i) => JSON.stringify(i)).join(', ')}]`
        : `url: "https://specs.apollo.dev/federation/v${federationVersion}"`;

    sections.push(`extend schema @link(${linkArgs})${formatDirectiveSuffix(extraSchemaDirs)}`);
  } else {
    const schemaDirs = collectDirectiveStrings(schema, schema, gql, usedDirectiveNames);
    const hasCustomRoots =
      (queryType && queryType.name !== 'Query') ||
      (mutationType && mutationType.name !== 'Mutation') ||
      (subscriptionType && subscriptionType.name !== 'Subscription');

    if (schema.description || hasCustomRoots || schemaDirs.length > 0) {
      const rootLines: string[] = [];
      if (queryType) {
        rootLines.push(`  query: ${queryType.name}`);
      }
      if (mutationType) {
        rootLines.push(`  mutation: ${mutationType.name}`);
      }
      if (subscriptionType) {
        rootLines.push(`  subscription: ${subscriptionType.name}`);
      }
      const desc = printDescription(schema.description, gql);
      if (rootLines.length > 0) {
        sections.push(`${desc}schema${formatDirectiveSuffix(schemaDirs)} {\n${rootLines.join('\n')}\n}`);
      } else {
        sections.push(`${desc}schema${formatDirectiveSuffix(schemaDirs)}`);
      }
    }
  }

  sections.push(...directiveBlocks, ...typeBlocks);
  return sections.join('\n\n');
}

/**
 * Prints GraphQL SDL while preserving all custom & Federation directive definitions
 * and applications attached to the schema, types, fields, arguments, and enum values.
 */
export function printSchemaWithDirectives(schema: GraphQLSchema): string {
  const gql = requireGraphqlPeer();
  return printSchemaInternal(schema, { gql });
}

/**
 * Prints the Apollo Federation v2 subgraph SDL returned by `_service { sdl }`.
 */
export function printFederationSubgraphSDL(
  schema: GraphQLSchema,
  version: FederationVersion = DEFAULT_FEDERATION_VERSION,
  gql: GraphQLPeerModule = requireGraphqlPeer()
): string {
  return printSchemaInternal(schema, { gql, federationVersion: version });
}
