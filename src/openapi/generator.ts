import type { RegisteredRouteDefinition } from '../core/router';
import {
  AuthKind,
  HttpAuthScheme,
  type OpenAPIAuthOptions,
  type OpenAPIInfoOptions,
  type OpenAPISecurityScheme,
  OpenApiSecuritySchemeType,
  type RouteSchemaDefinition,
  type StandardJSONSchemaCapable,
  type VectorTypes,
} from '../types';
import { type ComponentRegistry, createComponentRegistry, normalizeConvertedSchema } from './schema-normalize';

type JsonSchema = Record<string, unknown>;

export interface OpenAPIGenerationOptions {
  target: string;
  info?: OpenAPIInfoOptions;
  auth?: OpenAPIAuthOptions;
}

/**
 * The OpenAPI Operation Object emitted for one route/method. Typed at the generator
 * boundary; the schema-introspection helpers below still mutate it structurally.
 */
export interface OpenAPIOperation {
  operationId: string;
  tags: string[];
  summary?: string;
  description?: string;
  deprecated?: boolean;
  security?: Array<Record<string, string[]>>;
  parameters?: unknown[];
  requestBody?: unknown;
  responses?: Record<string, unknown>;
  [key: string]: unknown;
}

/** The OpenAPI document returned by `generateOpenAPIDocument`. */
export interface OpenAPIDocument {
  openapi: string;
  info: { title: string; version: string; description?: string };
  paths: Record<string, Record<string, OpenAPIOperation>>;
  components?: Record<string, unknown>;
  jsonSchemaDialect?: string;
  [key: string]: unknown;
}

export interface OpenAPIGenerationResult {
  document: OpenAPIDocument;
  warnings: string[];
}

const AUTH_KIND_VALUES = new Set<string>(Object.values(AuthKind));
const DEFAULT_SECURITY_SCHEME_NAMES: Record<AuthKind, string> = {
  [AuthKind.ApiKey]: 'apiKeyAuth',
  [AuthKind.HttpBasic]: 'basicAuth',
  [AuthKind.HttpBearer]: 'bearerAuth',
  [AuthKind.HttpDigest]: 'digestAuth',
  [AuthKind.OAuth2]: 'oauth2Auth',
  [AuthKind.OpenIdConnect]: 'openIdConnectAuth',
  [AuthKind.MutualTls]: 'mutualTlsAuth',
};

function isAuthKind(value: unknown): value is AuthKind {
  return typeof value === 'string' && AUTH_KIND_VALUES.has(value);
}

function resolveRouteAuthKind(
  routeAuth: unknown,
  defaultAuthKind: AuthKind,
  routePath: string,
  warnings: string[]
): AuthKind | null {
  if (routeAuth === undefined || routeAuth === false || routeAuth === null) {
    return null;
  }

  if (routeAuth === true) {
    return defaultAuthKind;
  }

  if (isAuthKind(routeAuth)) {
    return routeAuth;
  }

  // Preserve runtime behavior (the default kind) but surface the misconfiguration.
  warnings.push(
    `[OpenAPI] ${routePath}: unexpected route auth value "${String(routeAuth)}" (expected true, false or an AuthKind); falling back to the default scheme "${defaultAuthKind}".`
  );
  return defaultAuthKind;
}

function resolveSecuritySchemeName(kind: AuthKind, authOptions?: OpenAPIAuthOptions): string {
  const configuredName = authOptions?.securitySchemeNames?.[kind];
  if (typeof configuredName === 'string' && configuredName.trim().length > 0) {
    return configuredName.trim();
  }
  return DEFAULT_SECURITY_SCHEME_NAMES[kind];
}

function toOpenApiSecurityScheme(kind: AuthKind): OpenAPISecurityScheme {
  switch (kind) {
    case AuthKind.ApiKey:
      return {
        type: OpenApiSecuritySchemeType.ApiKey,
        name: 'X-API-Key',
        in: 'header',
      };
    case AuthKind.HttpBasic:
      return {
        type: OpenApiSecuritySchemeType.Http,
        scheme: HttpAuthScheme.Basic,
      };
    case AuthKind.HttpBearer:
      return {
        type: OpenApiSecuritySchemeType.Http,
        scheme: HttpAuthScheme.Bearer,
        bearerFormat: 'JWT',
      };
    case AuthKind.HttpDigest:
      return {
        type: OpenApiSecuritySchemeType.Http,
        scheme: HttpAuthScheme.Digest,
      };
    case AuthKind.OAuth2:
      return {
        type: OpenApiSecuritySchemeType.OAuth2,
        flows: {
          authorizationCode: {
            authorizationUrl: 'https://example.com/oauth/authorize',
            tokenUrl: 'https://example.com/oauth/token',
            scopes: {},
          },
        },
      };
    case AuthKind.OpenIdConnect:
      return {
        type: OpenApiSecuritySchemeType.OpenIdConnect,
        openIdConnectUrl: 'https://example.com/.well-known/openid-configuration',
      };
    case AuthKind.MutualTls:
      return {
        type: OpenApiSecuritySchemeType.MutualTls,
      };
    default: {
      const exhaustiveCheck: never = kind;
      return exhaustiveCheck;
    }
  }
}

function resolveSecurityScheme(kind: AuthKind, authOptions?: OpenAPIAuthOptions): OpenAPISecurityScheme {
  const defaultScheme = toOpenApiSecurityScheme(kind);
  const override = authOptions?.securitySchemes?.[kind];
  if (!override) {
    return defaultScheme;
  }

  const merged: OpenAPISecurityScheme = {
    ...defaultScheme,
    ...override,
  };

  if (isRecord(defaultScheme.flows) && isRecord(override.flows)) {
    merged.flows = {
      ...defaultScheme.flows,
      ...override.flows,
    };
  }

  return merged;
}

function isJSONSchemaCapable(schema: unknown): schema is StandardJSONSchemaCapable {
  const standard = (schema as any)?.['~standard'];
  const converter = standard?.jsonSchema;
  return (
    !!standard &&
    typeof standard === 'object' &&
    standard.version === 1 &&
    !!converter &&
    typeof converter.input === 'function' &&
    typeof converter.output === 'function'
  );
}

interface RoutePathShape {
  openapiPath: string;
  pathParamNames: string[];
  greedyParamNames: Set<string>;
  wildcardParamNames: Set<string>;
}

function normalizeRoutePathForOpenAPI(path: string): RoutePathShape {
  let wildcardCount = 0;
  const pathParamNames: string[] = [];
  const greedyParamNames = new Set<string>();
  const wildcardParamNames = new Set<string>();

  // Mirrors `buildRouteRegex` (`src/utils/path.ts`): `:name` / `:name+` only at segment start or after `.`, `*` at segment start.
  const openapiPath = path.replace(
    /(^|\/|\.):(\w+)(\+?)|(^|\/)\*/g,
    (_match: string, paramPrefix?: string, name?: string, plus?: string, wildcardPrefix?: string) => {
      if (name !== undefined) {
        if (plus) greedyParamNames.add(name);
        pathParamNames.push(name);
        return `${paramPrefix ?? ''}{${name}}`;
      }

      wildcardCount += 1;
      const wildcardParamName = wildcardCount === 1 ? 'wildcard' : `wildcard${wildcardCount}`;
      pathParamNames.push(wildcardParamName);
      greedyParamNames.add(wildcardParamName);
      wildcardParamNames.add(wildcardParamName);
      return `${wildcardPrefix ?? ''}{${wildcardParamName}}`;
    }
  );

  return {
    openapiPath,
    pathParamNames,
    greedyParamNames,
    wildcardParamNames,
  };
}

function toOpenAPIPath(path: string): string {
  return normalizeRoutePathForOpenAPI(path).openapiPath;
}

function createOperationId(method: string, path: string): string {
  const normalized = `${method.toLowerCase()}_${path}`
    .replace(/[:{}]/g, '')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized || `${method.toLowerCase()}_operation`;
}

function inferTagFromPath(path: string): string {
  const segments = path.split('/').filter(Boolean);
  for (const segment of segments) {
    if (!segment.startsWith(':') && segment !== '*') {
      return segment.toLowerCase();
    }
  }
  return 'default';
}

function createPathParameter(name: string, shape: RoutePathShape): Record<string, unknown> {
  const parameter: Record<string, unknown> = {
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  };

  if (shape.wildcardParamNames.has(name)) {
    parameter['x-vector-greedy'] = true;
    parameter.description = 'Wildcard path segment; may be empty and may contain "/".';
  } else if (shape.greedyParamNames.has(name)) {
    parameter['x-vector-greedy'] = true;
    parameter.description = 'Greedy path parameter; may contain "/".';
  }

  return parameter;
}

function addMissingPathParameters(operation: Record<string, any>, routePath: string): void {
  const shape = normalizeRoutePathForOpenAPI(routePath);
  const existingPathNames = new Set(
    (operation.parameters || []).filter((p: any) => p.in === 'path').map((p: any) => String(p.name))
  );

  for (const pathName of shape.pathParamNames) {
    if (existingPathNames.has(pathName)) continue;

    (operation.parameters ||= []).push(createPathParameter(pathName, shape));
  }
}

function reconcilePathParameters(operation: Record<string, any>, routePath: string, warnings: string[]): void {
  const shape = normalizeRoutePathForOpenAPI(routePath);
  const templateNames = new Set(shape.pathParamNames);
  const parameters: any[] = Array.isArray(operation.parameters) ? operation.parameters : [];
  const kept: any[] = [];

  for (const parameter of parameters) {
    if (isRecord(parameter) && parameter.in === 'path' && !templateNames.has(String(parameter.name))) {
      warnings.push(
        `[OpenAPI] ${routePath}: dropping path parameter "${parameter.name}" because it is not declared in the path template "${shape.openapiPath}".`
      );
      continue;
    }
    kept.push(parameter);
  }

  if (kept.length > 0) {
    operation.parameters = kept;
  } else {
    delete operation.parameters;
  }

  addMissingPathParameters(operation, routePath);

  for (const parameter of Array.isArray(operation.parameters) ? operation.parameters : []) {
    if (!isRecord(parameter) || parameter.in !== 'path') continue;
    const name = String(parameter.name);
    if (!shape.greedyParamNames.has(name)) continue;
    parameter['x-vector-greedy'] = true;
    if (typeof parameter.description !== 'string' || parameter.description.trim() === '') {
      parameter.description = shape.wildcardParamNames.has(name)
        ? 'Wildcard path segment; may be empty and may contain "/".'
        : 'Greedy path parameter; may contain "/".';
    }
  }
}

function isNoBodyResponseStatus(status: string): boolean {
  const numericStatus = Number(status);
  if (!Number.isInteger(numericStatus)) return false;
  return (
    (numericStatus >= 100 && numericStatus < 200) ||
    numericStatus === 204 ||
    numericStatus === 205 ||
    numericStatus === 304
  );
}

function getResponseDescription(status: string): string {
  const knownDescriptions: Record<string, string> = {
    default: 'Default response',
    '100': 'Continue',
    '101': 'Switching Protocols',
    '102': 'Processing',
    '103': 'Early Hints',
    '200': 'OK',
    '201': 'Created',
    '202': 'Accepted',
    '203': 'Non-Authoritative Information',
    '204': 'No Content',
    '205': 'Reset Content',
    '206': 'Partial Content',
    '207': 'Multi-Status',
    '208': 'Already Reported',
    '226': 'IM Used',
    '300': 'Multiple Choices',
    '301': 'Moved Permanently',
    '302': 'Found',
    '303': 'See Other',
    '304': 'Not Modified',
    '305': 'Use Proxy',
    '307': 'Temporary Redirect',
    '308': 'Permanent Redirect',
    '400': 'Bad Request',
    '401': 'Unauthorized',
    '402': 'Payment Required',
    '403': 'Forbidden',
    '404': 'Not Found',
    '405': 'Method Not Allowed',
    '406': 'Not Acceptable',
    '407': 'Proxy Authentication Required',
    '408': 'Request Timeout',
    '409': 'Conflict',
    '410': 'Gone',
    '411': 'Length Required',
    '412': 'Precondition Failed',
    '413': 'Payload Too Large',
    '414': 'URI Too Long',
    '415': 'Unsupported Media Type',
    '416': 'Range Not Satisfiable',
    '417': 'Expectation Failed',
    '418': "I'm a teapot",
    '421': 'Misdirected Request',
    '422': 'Unprocessable Content',
    '423': 'Locked',
    '424': 'Failed Dependency',
    '425': 'Too Early',
    '426': 'Upgrade Required',
    '428': 'Precondition Required',
    '429': 'Too Many Requests',
    '431': 'Request Header Fields Too Large',
    '451': 'Unavailable For Legal Reasons',
    '500': 'Internal Server Error',
    '501': 'Not Implemented',
    '502': 'Bad Gateway',
    '503': 'Service Unavailable',
    '504': 'Gateway Timeout',
    '505': 'HTTP Version Not Supported',
    '506': 'Variant Also Negotiates',
    '507': 'Insufficient Storage',
    '508': 'Loop Detected',
    '510': 'Not Extended',
    '511': 'Network Authentication Required',
  };
  if (knownDescriptions[status]) {
    return knownDescriptions[status];
  }

  const rangeMatch = /^([1-5])XX$/.exec(status);
  if (rangeMatch) {
    const rangeDescriptions: Record<string, string> = {
      '1': 'Informational Response',
      '2': 'Successful Response',
      '3': 'Redirection',
      '4': 'Client Error',
      '5': 'Server Error',
    };
    return rangeDescriptions[rangeMatch[1] ?? ''] ?? 'OK';
  }

  const numericStatus = Number(status);
  if (Number.isInteger(numericStatus) && numericStatus >= 100 && numericStatus < 200) {
    return 'Informational Response';
  }
  if (Number.isInteger(numericStatus) && numericStatus >= 200 && numericStatus < 300) {
    return 'Successful Response';
  }
  if (Number.isInteger(numericStatus) && numericStatus >= 300 && numericStatus < 400) {
    return 'Redirection';
  }
  if (Number.isInteger(numericStatus) && numericStatus >= 400 && numericStatus < 500) {
    return 'Client Error';
  }
  if (Number.isInteger(numericStatus) && numericStatus >= 500 && numericStatus < 600) {
    return 'Server Error';
  }
  return 'OK';
}

function convertInputSchema(
  routePath: string,
  hint: string,
  inputSchema: unknown,
  target: string,
  registry: ComponentRegistry,
  warnings: string[]
): JsonSchema | null {
  if (!isJSONSchemaCapable(inputSchema)) {
    const fallback = buildFallbackJSONSchema(inputSchema);
    return isEmptyObjectSchema(fallback)
      ? null
      : normalizeConvertedSchema(fallback, { registry, hint, target, warnings });
  }

  try {
    const converted = inputSchema['~standard'].jsonSchema.input({ target });
    return normalizeConvertedSchema(converted, { registry, hint, target, warnings });
  } catch (error) {
    const alternate = tryAlternateTargetConversion(
      inputSchema,
      'input',
      target,
      routePath,
      undefined,
      registry,
      hint,
      warnings
    );
    if (alternate) {
      return alternate;
    }

    warnings.push(
      `[OpenAPI] Failed input schema conversion for ${routePath}: ${
        error instanceof Error ? error.message : String(error)
      }. Falling back to a permissive JSON Schema.`
    );
    const fallback = buildFallbackJSONSchema(inputSchema);
    return isEmptyObjectSchema(fallback)
      ? null
      : normalizeConvertedSchema(fallback, { registry, hint, target, warnings });
  }
}

function convertOutputSchema(
  routePath: string,
  statusCode: string,
  hint: string,
  outputSchema: unknown,
  target: string,
  registry: ComponentRegistry,
  warnings: string[]
): JsonSchema | null {
  if (!isJSONSchemaCapable(outputSchema)) {
    const fallback = buildFallbackJSONSchema(outputSchema);
    return isEmptyObjectSchema(fallback)
      ? null
      : normalizeConvertedSchema(fallback, { registry, hint, target, warnings });
  }

  try {
    const converted = outputSchema['~standard'].jsonSchema.output({ target });
    return normalizeConvertedSchema(converted, { registry, hint, target, warnings });
  } catch (error) {
    const alternate = tryAlternateTargetConversion(
      outputSchema,
      'output',
      target,
      routePath,
      statusCode,
      registry,
      hint,
      warnings
    );
    if (alternate) {
      return alternate;
    }

    warnings.push(
      `[OpenAPI] Failed output schema conversion for ${routePath} (${statusCode}): ${
        error instanceof Error ? error.message : String(error)
      }. Falling back to a permissive JSON Schema.`
    );
    return normalizeConvertedSchema(buildFallbackJSONSchema(outputSchema), { registry, hint, target, warnings });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isEmptyObjectSchema(value: unknown): value is Record<string, never> {
  return isRecord(value) && Object.keys(value).length === 0;
}

function tryAlternateTargetConversion(
  schema: unknown,
  kind: 'input' | 'output',
  target: string,
  routePath: string,
  statusCode: string | undefined,
  registry: ComponentRegistry,
  hint: string,
  warnings: string[]
): JsonSchema | null {
  if (!isJSONSchemaCapable(schema) || target !== 'openapi-3.0') {
    return null;
  }

  for (const fallbackTarget of ['draft-07', 'draft-2020-12'] as const) {
    try {
      const converted = schema['~standard'].jsonSchema[kind]({ target: fallbackTarget });
      warnings.push(
        kind === 'input'
          ? `[OpenAPI] ${routePath} converter does not support openapi-3.0 target; using ${fallbackTarget} conversion output.`
          : `[OpenAPI] ${routePath} (${statusCode}) converter does not support openapi-3.0 target; using ${fallbackTarget} conversion output.`
      );
      return normalizeConvertedSchema(converted, { registry, hint, target, warnings });
    } catch {
      // Try next fallback target.
    }
  }

  return null;
}

// Best-effort extraction of internal schema definition metadata from common
// standards-compatible validators. If unavailable, callers should fall back to {}.
function getValidatorSchemaDef(schema: unknown): Record<string, unknown> | null {
  if (!schema || (typeof schema !== 'object' && typeof schema !== 'function')) return null;
  const value = schema as Record<string, any>;
  if (isRecord(value._def)) return value._def as Record<string, unknown>;
  if (isRecord(value._zod) && isRecord((value._zod as Record<string, any>).def)) {
    return (value._zod as Record<string, any>).def as Record<string, unknown>;
  }
  if (value.kind === 'schema' && typeof value.type === 'string') {
    return value as Record<string, unknown>;
  }
  return null;
}

function getSchemaKind(def: Record<string, unknown> | null): string | null {
  if (!def) return null;
  const typeName = def.typeName;
  if (typeof typeName === 'string') return typeName;
  const type = def.type;
  if (typeof type === 'string') return type;
  return null;
}

function pickSchemaChild(def: Record<string, unknown>): unknown {
  const candidates = ['innerType', 'schema', 'type', 'out', 'in', 'left', 'right', 'wrapped', 'element'];
  for (const key of candidates) {
    const value = (def as Record<string, unknown>)[key];
    if (isRecord(value)) return value;
  }
  return undefined;
}

function pickSchemaObjectCandidate(def: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const value = (def as Record<string, unknown>)[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value;
    }
  }
  return undefined;
}

function isOptionalWrapperKind(kind: string | null): boolean {
  if (!kind) return false;
  const lower = kind.toLowerCase();
  return lower.includes('optional') || lower.includes('default') || lower.includes('catch');
}

function unwrapOptionalForRequired(schema: unknown): { schema: unknown; optional: boolean } {
  let current = schema;
  let optional = false;
  let guard = 0;
  while (guard < 8) {
    guard += 1;
    const def = getValidatorSchemaDef(current);
    const kind = getSchemaKind(def);
    if (!def || !isOptionalWrapperKind(kind)) break;
    optional = true;
    const inner = pickSchemaChild(def);
    if (!inner) break;
    current = inner;
  }
  return { schema: current, optional };
}

function getObjectShape(def: Record<string, unknown>): Record<string, unknown> {
  const entries = (def as Record<string, any>).entries;
  if (isRecord(entries)) {
    return entries as Record<string, unknown>;
  }

  const rawShape = (def as Record<string, any>).shape;
  if (typeof rawShape === 'function') {
    try {
      const resolved = rawShape();
      return isRecord(resolved) ? (resolved as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return isRecord(rawShape) ? (rawShape as Record<string, unknown>) : {};
}

function extractEnumValues(def: Record<string, unknown>): unknown[] {
  const values = (def as Record<string, any>).values;
  if (Array.isArray(values)) return values;
  if (values && typeof values === 'object') return Object.values(values as Record<string, unknown>);

  const entries = (def as Record<string, any>).entries;
  if (entries && typeof entries === 'object') return Object.values(entries as Record<string, unknown>);

  const enumObject = (def as Record<string, any>).enum;
  if (enumObject && typeof enumObject === 'object') return Object.values(enumObject as Record<string, unknown>);

  const options = (def as Record<string, any>).options;
  if (Array.isArray(options)) {
    return options
      .map((item) => {
        if (item && typeof item === 'object' && 'unit' in (item as Record<string, unknown>)) {
          return (item as Record<string, unknown>).unit;
        }
        return item;
      })
      .filter((item) => item !== undefined);
  }

  return [];
}

function mapPrimitiveKind(kind: string): JsonSchema | null {
  const lower = kind.toLowerCase();
  if (lower.includes('string')) return { type: 'string' };
  if (lower.includes('number')) return { type: 'number' };
  if (lower.includes('boolean')) return { type: 'boolean' };
  if (lower.includes('bigint')) return { type: 'string' };
  if (lower === 'null' || lower.includes('zodnull')) return { type: 'null' };
  if (lower.includes('any') || lower.includes('unknown') || lower.includes('never')) return {};
  if (lower.includes('date')) return { type: 'string', format: 'date-time' };
  if (lower.includes('custom')) return { type: 'object', additionalProperties: true };
  return null;
}

// Universal fallback schema builder used when converter functions throw.
// This keeps docs generation resilient and preserves routes in OpenAPI output.
function buildIntrospectedFallbackJSONSchema(schema: unknown, active: Set<object> = new Set()): JsonSchema {
  if (!schema || (typeof schema !== 'object' && typeof schema !== 'function')) return {};
  const activeKey = schema as object;
  if (active.has(activeKey)) return {};
  active.add(activeKey);

  try {
    const def = getValidatorSchemaDef(schema);
    const kind = getSchemaKind(def);
    if (!def || !kind) return {};

    const primitive = mapPrimitiveKind(kind);
    if (primitive) return primitive;

    const lower = kind.toLowerCase();

    if (lower.includes('object')) {
      const shape = getObjectShape(def);
      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      for (const [key, child] of Object.entries(shape)) {
        const unwrapped = unwrapOptionalForRequired(child);
        properties[key] = buildIntrospectedFallbackJSONSchema(unwrapped.schema, active);
        if (!unwrapped.optional) required.push(key);
      }

      const out: JsonSchema = {
        type: 'object',
        properties,
        additionalProperties: true,
      };

      if (required.length > 0) {
        out.required = required;
      }

      return out;
    }

    if (lower.includes('array')) {
      const itemSchema = pickSchemaObjectCandidate(def, ['element', 'items', 'innerType', 'type']) ?? {};
      return {
        type: 'array',
        items: buildIntrospectedFallbackJSONSchema(itemSchema, active),
      };
    }

    if (lower.includes('record')) {
      const valueType = (def as Record<string, any>).valueType ?? (def as Record<string, any>).valueSchema;
      return {
        type: 'object',
        additionalProperties: valueType ? buildIntrospectedFallbackJSONSchema(valueType, active) : true,
      };
    }

    if (lower.includes('tuple')) {
      const items = Array.isArray((def as Record<string, any>).items)
        ? ((def as Record<string, any>).items as unknown[])
        : [];
      const prefixItems = items.map((item) => buildIntrospectedFallbackJSONSchema(item, active));
      return {
        type: 'array',
        prefixItems,
        minItems: prefixItems.length,
        maxItems: prefixItems.length,
      };
    }

    if (lower.includes('union')) {
      const options =
        ((def as Record<string, any>).options as unknown[]) ??
        ((def as Record<string, any>).schemas as unknown[]) ??
        [];
      if (!Array.isArray(options) || options.length === 0) return {};
      return {
        anyOf: options.map((option) => buildIntrospectedFallbackJSONSchema(option, active)),
      };
    }

    if (lower.includes('intersection')) {
      const left = (def as Record<string, any>).left;
      const right = (def as Record<string, any>).right;
      if (!left || !right) return {};
      return {
        allOf: [buildIntrospectedFallbackJSONSchema(left, active), buildIntrospectedFallbackJSONSchema(right, active)],
      };
    }

    if (lower.includes('enum')) {
      const enumValues = extractEnumValues(def);
      if (enumValues.length > 0) {
        const allString = enumValues.every((v) => typeof v === 'string');
        const allNumber = enumValues.every((v) => typeof v === 'number');
        const allBoolean = enumValues.every((v) => typeof v === 'boolean');
        if (allString) return { type: 'string', enum: enumValues };
        if (allNumber) return { type: 'number', enum: enumValues };
        if (allBoolean) return { type: 'boolean', enum: enumValues };
        return { enum: enumValues };
      }
      return {};
    }

    if (lower.includes('picklist')) {
      const enumValues = extractEnumValues(def);
      if (enumValues.length > 0) {
        const allString = enumValues.every((v) => typeof v === 'string');
        if (allString) return { type: 'string', enum: enumValues };
        return { enum: enumValues };
      }
      return {};
    }

    if (lower.includes('literal')) {
      const defValue = (def as Record<string, any>).value;
      const value = defValue === undefined ? (def as Record<string, any>).literal : defValue;
      if (value === undefined) return {};
      const valueType = value === null ? 'null' : typeof value;
      if (valueType === 'string' || valueType === 'number' || valueType === 'boolean' || valueType === 'null') {
        return { type: valueType, const: value };
      }
      return { const: value };
    }

    if (lower.includes('nullable')) {
      const inner = pickSchemaChild(def);
      if (!inner) return {};
      return {
        anyOf: [buildIntrospectedFallbackJSONSchema(inner, active), { type: 'null' }],
      };
    }

    if (lower.includes('lazy')) {
      const getter = (def as Record<string, any>).getter;
      if (typeof getter !== 'function') return {};
      try {
        return buildIntrospectedFallbackJSONSchema(getter(), active);
      } catch {
        return {};
      }
    }

    const child = pickSchemaChild(def);
    if (child) return buildIntrospectedFallbackJSONSchema(child, active);

    return {};
  } finally {
    active.delete(activeKey);
  }
}

function buildFallbackJSONSchema(schema: unknown): JsonSchema {
  const def = getValidatorSchemaDef(schema);
  if (!def) return {};
  return buildIntrospectedFallbackJSONSchema(schema);
}

const COMPONENT_REF_PREFIX = '#/components/schemas/';
const NO_BODY_INPUT_METHODS = new Set(['get', 'head', 'delete']);

// Follows local `#/components/schemas/<name>` refs through VEC-27's component registry
// (root `$ref` produced by `.meta({ id })` / arktype `#/$defs` conversions).
function resolveRootRefSchema(schema: JsonSchema, registry: ComponentRegistry): JsonSchema {
  let current: unknown = schema;
  const seen = new Set<string>();

  while (isRecord(current) && typeof current.$ref === 'string') {
    const ref = current.$ref;
    if (!ref.startsWith(COMPONENT_REF_PREFIX)) {
      return isRecord(current) ? current : schema;
    }

    const name = ref.slice(COMPONENT_REF_PREFIX.length);
    if (seen.has(name)) return schema;
    seen.add(name);

    const stored = registry.getSchemas()[name];
    if (!isRecord(stored)) return schema;
    current = structuredClone(stored);
  }

  return isRecord(current) ? current : schema;
}

interface InputObjectBranch {
  properties: Record<string, unknown>;
  required: Set<string>;
}

function asObjectBranch(schema: unknown): InputObjectBranch | null {
  if (!isRecord(schema) || schema.type !== 'object' || !isRecord(schema.properties)) {
    return null;
  }
  return {
    properties: schema.properties,
    required: new Set<string>(Array.isArray(schema.required) ? (schema.required as string[]) : []),
  };
}

interface NormalizedInputRoot {
  branches: InputObjectBranch[];
  opaqueSchema: JsonSchema | null;
}

function normalizeInputRoot(inputJSONSchema: JsonSchema, registry: ComponentRegistry): NormalizedInputRoot {
  if (!isRecord(inputJSONSchema)) {
    return { branches: [], opaqueSchema: {} };
  }

  const root = resolveRootRefSchema(inputJSONSchema, registry);

  const single = asObjectBranch(root);
  if (single) {
    return { branches: [single], opaqueSchema: null };
  }

  for (const keyword of ['allOf', 'anyOf', 'oneOf'] as const) {
    const entries = root[keyword];
    if (!Array.isArray(entries)) continue;

    const branches: InputObjectBranch[] = [];
    let allObjects = true;
    for (const entry of entries) {
      const resolved = resolveRootRefSchema(isRecord(entry) ? entry : {}, registry);
      const branch = asObjectBranch(resolved);
      if (!branch) {
        allObjects = false;
        break;
      }
      branches.push(branch);
    }

    if (!allObjects || branches.length === 0) continue;

    if (keyword === 'allOf') {
      const properties: Record<string, unknown> = {};
      const required = new Set<string>();
      for (const branch of branches) {
        Object.assign(properties, branch.properties);
        for (const key of branch.required) required.add(key);
      }
      return { branches: [{ properties, required }], opaqueSchema: null };
    }

    return { branches, opaqueSchema: null };
  }

  return { branches: [], opaqueSchema: root };
}

function resolveObjectSection(schema: unknown, registry: ComponentRegistry, depth = 0): InputObjectBranch | null {
  if (!isRecord(schema) || depth > 16) return null;

  const resolved = resolveRootRefSchema(schema, registry);
  const properties: Record<string, unknown> = {};
  const required = new Set<string>();
  let hasObjectBranch = false;

  if (Array.isArray(resolved.allOf) && resolved.allOf.length > 0) {
    for (const entry of resolved.allOf) {
      const branch = resolveObjectSection(entry, registry, depth + 1);
      if (!branch) {
        return null;
      }
      hasObjectBranch = true;
      Object.assign(properties, branch.properties);
      for (const key of branch.required) {
        required.add(key);
      }
    }
  }

  const direct = asObjectBranch(resolved);
  if (direct) {
    hasObjectBranch = true;
    Object.assign(properties, direct.properties);
    for (const key of direct.required) {
      required.add(key);
    }
  }

  return hasObjectBranch ? { properties, required } : null;
}

function addStructuredInputToOperation(
  operation: Record<string, any>,
  inputJSONSchema: JsonSchema,
  context: { routePath: string; method: string; registry: ComponentRegistry; warnings: string[] }
): void {
  const { routePath, method, registry, warnings } = context;
  const { branches, opaqueSchema } = normalizeInputRoot(inputJSONSchema, registry);

  if (branches.length === 0 && opaqueSchema) {
    const skipsBody = NO_BODY_INPUT_METHODS.has(method);
    warnings.push(
      `[OpenAPI] ${routePath}: input schema root is not an object schema (resolved $ref/allOf/anyOf produced no object properties); ${
        skipsBody ? 'omitting requestBody' : 'attaching it as requestBody'
      }.`
    );
    if (!skipsBody) {
      operation.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: opaqueSchema,
          },
        },
      };
    }
    return;
  }

  const parameters: any[] = Array.isArray(operation.parameters) ? operation.parameters : [];

  const parameterSections: Array<{
    key: string;
    in: 'path' | 'query' | 'header' | 'cookie';
  }> = [
    { key: 'params', in: 'path' },
    { key: 'query', in: 'query' },
    { key: 'headers', in: 'header' },
    { key: 'cookies', in: 'cookie' },
  ];

  for (const section of parameterSections) {
    const mergedProperties: Record<string, unknown> = {};
    let sectionRequired: Set<string> | null = null;

    for (const branch of branches) {
      const resolvedSection = resolveObjectSection(branch.properties[section.key], registry);
      if (!resolvedSection) {
        // A branch without this section can omit it entirely: nothing in it is required.
        sectionRequired = new Set();
        continue;
      }

      Object.assign(mergedProperties, resolvedSection.properties);
      const branchRequired = resolvedSection.required;
      const previous: Set<string> | null = sectionRequired;
      sectionRequired =
        previous === null ? branchRequired : new Set([...branchRequired].filter((k) => previous.has(k)));
    }

    const required = sectionRequired ?? new Set<string>();

    for (const [name, schema] of Object.entries(mergedProperties)) {
      parameters.push({
        name,
        in: section.in,
        required: section.in === 'path' ? true : required.has(name),
        schema: isRecord(schema) ? schema : {},
      });
    }
  }

  if (parameters.length > 0) {
    const deduped = new Map<string, any>();
    for (const parameter of parameters) {
      deduped.set(`${parameter.in}:${parameter.name}`, parameter);
    }
    operation.parameters = [...deduped.values()];
  }

  const bodySchemas: JsonSchema[] = [];
  let bodyRequired = branches.length > 0;
  for (const branch of branches) {
    const bodySchema = branch.properties.body;
    if (bodySchema === undefined) {
      bodyRequired = false;
      continue;
    }
    bodySchemas.push(isRecord(bodySchema) ? bodySchema : {});
    if (!branch.required.has('body')) {
      bodyRequired = false;
    }
  }

  if (bodySchemas.length > 0) {
    operation.requestBody = {
      required: bodyRequired,
      content: {
        'application/json': {
          schema: bodySchemas.length === 1 ? bodySchemas[0] : { anyOf: bodySchemas },
        },
      },
    };
  }
}

function addOutputSchemasToOperation(
  operation: Record<string, any>,
  routePath: string,
  operationId: string,
  routeSchema: RouteSchemaDefinition,
  target: string,
  registry: ComponentRegistry,
  warnings: string[],
  responseMediaType: string
): void {
  const output = routeSchema.output;

  if (!output) {
    operation.responses = {
      200: { description: 'OK' },
    };
    return;
  }

  const responses: Record<string, any> = {};

  // Single output schema shorthand: schema.output = SomeSchema (defaults to 200)
  if ((typeof output === 'object' || typeof output === 'function') && output !== null && '~standard' in output) {
    const outputSchema = convertOutputSchema(
      routePath,
      '200',
      `${operationId}_200`,
      output,
      target,
      registry,
      warnings
    );

    if (outputSchema) {
      responses['200'] = {
        description: 'OK',
        content: {
          [responseMediaType]: {
            schema: outputSchema,
          },
        },
      };
    } else {
      responses['200'] = { description: 'OK' };
    }
  } else {
    for (const [statusCode, schema] of Object.entries(output as Record<string, unknown>)) {
      const status = String(statusCode);
      const outputSchema = convertOutputSchema(
        routePath,
        status,
        `${operationId}_${status}`,
        schema,
        target,
        registry,
        warnings
      );
      const description = getResponseDescription(status);

      if (outputSchema && !isNoBodyResponseStatus(status)) {
        responses[status] = {
          description,
          content: {
            [responseMediaType]: {
              schema: outputSchema,
            },
          },
        };
      } else {
        responses[status] = {
          description,
        };
      }
    }
  }

  if (Object.keys(responses).length === 0) {
    responses['200'] = { description: 'OK' };
  }

  operation.responses = responses;
}

export function generateOpenAPIDocument<TTypes extends VectorTypes>(
  routes: RegisteredRouteDefinition<TTypes>[],
  options: OpenAPIGenerationOptions
): OpenAPIGenerationResult {
  const warnings: string[] = [];
  const paths: Record<string, Record<string, OpenAPIOperation>> = {};
  const registry = createComponentRegistry();
  const configuredDefaultAuthKind = options.auth?.defaultKind;
  const defaultAuthKind = isAuthKind(configuredDefaultAuthKind) ? configuredDefaultAuthKind : AuthKind.HttpBearer;
  const usedAuthKinds = new Set<AuthKind>();
  const issuedOperationIds = new Map<string, string>();

  for (const route of routes) {
    // `expose: false` hides the route AND 403s it at runtime; `openapi: false` only hides it
    // from the document and docs UI while the route keeps serving requests.
    if (route.options.expose === false) continue;
    if (route.options.openapi === false) continue;
    if (!route.method || !route.path) continue;

    const method = route.method.toLowerCase();
    if (method === 'options') continue;

    const openapiPath = toOpenAPIPath(route.path);
    const routeLabel = `${method.toUpperCase()} ${route.path}`;
    const operationIdOverride = route.options.schema?.operationId;
    let operationId: string;

    if (typeof operationIdOverride === 'string' && operationIdOverride.trim().length > 0) {
      operationId = operationIdOverride.trim();
      const previous = issuedOperationIds.get(operationId);
      if (previous) {
        throw new Error(
          `[OpenAPI] Duplicate schema.operationId "${operationId}" declared by routes ${previous} and ${routeLabel}.`
        );
      }
    } else {
      const baseId = createOperationId(method, openapiPath);
      operationId = baseId;
      let suffix = 2;
      while (issuedOperationIds.has(operationId)) {
        operationId = `${baseId}_${suffix}`;
        suffix += 1;
      }
    }
    issuedOperationIds.set(operationId, routeLabel);

    const operation: OpenAPIOperation = {
      operationId,
      tags: [route.options.schema?.tag || inferTagFromPath(route.path)],
    };
    if (typeof route.options.schema?.summary === 'string' && route.options.schema.summary.trim()) {
      operation.summary = route.options.schema.summary.trim();
    }
    const routeSchemaDescription =
      typeof route.options.schema?.description === 'string' && route.options.schema.description.trim()
        ? route.options.schema.description.trim()
        : typeof route.options.schema?.descrition === 'string' && route.options.schema.descrition.trim()
          ? route.options.schema.descrition.trim()
          : undefined;
    if (routeSchemaDescription) {
      operation.description = routeSchemaDescription;
    }
    if (route.options.deprecated === true) {
      operation.deprecated = true;
    }
    const routeAuthKind = resolveRouteAuthKind(route.options.auth, defaultAuthKind, route.path, warnings);
    if (routeAuthKind) {
      if (options.target === 'openapi-3.0' && routeAuthKind === AuthKind.MutualTls) {
        warnings.push(
          `[OpenAPI] ${route.path}: AuthKind.MutualTls ("mutualTLS") is only supported in OpenAPI 3.1.0; omitting security scheme and requirement for openapi-3.0 target.`
        );
      } else {
        usedAuthKinds.add(routeAuthKind);
        const securitySchemeName = resolveSecuritySchemeName(routeAuthKind, options.auth);
        operation.security = [{ [securitySchemeName]: [] }];
      }
    }

    const inputJSONSchema = convertInputSchema(
      route.path,
      `${operationId}_input`,
      route.options.schema?.input,
      options.target,
      registry,
      warnings
    );

    if (inputJSONSchema) {
      if (!operation.summary && typeof inputJSONSchema.title === 'string' && inputJSONSchema.title.trim()) {
        operation.summary = inputJSONSchema.title.trim();
      }
      if (
        !operation.description &&
        typeof inputJSONSchema.description === 'string' &&
        inputJSONSchema.description.trim()
      ) {
        operation.description = inputJSONSchema.description.trim();
      }
      addStructuredInputToOperation(operation, inputJSONSchema, {
        routePath: route.path,
        method,
        registry,
        warnings,
      });
    }
    reconcilePathParameters(operation, route.path, warnings);

    const responseMediaType = route.options.responseContentType?.split(';', 1)[0]?.trim() || 'application/json';
    addOutputSchemasToOperation(
      operation,
      route.path,
      operationId,
      route.options.schema || {},
      options.target,
      registry,
      warnings,
      responseMediaType
    );
    if (!operation.summary || !operation.description) {
      const responseEntries = Object.values(operation.responses || {}) as any[];
      for (const response of responseEntries) {
        const responseSchema = response?.content?.[responseMediaType]?.schema;
        if (!responseSchema || typeof responseSchema !== 'object') continue;
        if (!operation.summary && typeof responseSchema.title === 'string' && responseSchema.title.trim()) {
          operation.summary = responseSchema.title.trim();
        }
        if (
          !operation.description &&
          typeof responseSchema.description === 'string' &&
          responseSchema.description.trim()
        ) {
          operation.description = responseSchema.description.trim();
        }
        if (operation.summary && operation.description) break;
      }
    }

    paths[openapiPath] ||= {};
    paths[openapiPath][method] = operation;
  }

  const openapiVersion = options.target === 'openapi-3.0' ? '3.0.3' : '3.1.0';

  for (const authKind of usedAuthKinds) {
    if (
      (authKind === AuthKind.OAuth2 || authKind === AuthKind.OpenIdConnect) &&
      !options.auth?.securitySchemes?.[authKind]
    ) {
      warnings.push(
        `[OpenAPI] ${DEFAULT_SECURITY_SCHEME_NAMES[authKind]} uses placeholder ${authKind} URLs (https://example.com/...); override openapi.auth.securitySchemes["${authKind}"] to publish real endpoints.`
      );
    }
  }

  const document: OpenAPIDocument = {
    openapi: openapiVersion,
    info: {
      title: options.info?.title || 'Vector API',
      version: options.info?.version || '1.0.0',
      ...(options.info?.description ? { description: options.info.description } : {}),
    },
    paths,
  };

  if (options.target === 'draft-07') {
    document.jsonSchemaDialect = 'http://json-schema.org/draft-07/schema#';
  }
  const schemas = registry.getSchemas();
  const hasSchemas = Object.keys(schemas).length > 0;
  if (usedAuthKinds.size > 0 || hasSchemas) {
    const components: Record<string, unknown> = {};
    if (usedAuthKinds.size > 0) {
      const securitySchemes: Record<string, OpenAPISecurityScheme> = {};
      for (const authKind of usedAuthKinds) {
        const name = resolveSecuritySchemeName(authKind, options.auth);
        securitySchemes[name] = resolveSecurityScheme(authKind, options.auth);
      }
      components.securitySchemes = securitySchemes;
    }
    if (hasSchemas) {
      components.schemas = schemas;
    }
    document.components = components;
  }

  return {
    document,
    warnings,
  };
}
