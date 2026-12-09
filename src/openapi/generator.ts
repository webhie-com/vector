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
import {
  type ComponentRegistry,
  createComponentRegistry,
  normalizeConvertedSchema,
  stableStringify,
} from './schema-normalize';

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
// OpenAPI 3.x Path Item operation fields; `options` is one too, but routes for it are left out on purpose.
const PATH_ITEM_METHODS = new Set(['get', 'put', 'post', 'delete', 'head', 'patch', 'trace']);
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

// A configured scheme replaces the default one whole: merging would keep fields of the default's type
// (an apiKey scheme with `bearerFormat`) or its placeholder OAuth2 flow.
function resolveSecurityScheme(kind: AuthKind, authOptions?: OpenAPIAuthOptions): OpenAPISecurityScheme {
  return authOptions?.securitySchemes?.[kind] || toOpenApiSecurityScheme(kind);
}

function isJSONSchemaCapable(schema: unknown): schema is StandardJSONSchemaCapable {
  if (!schema || (typeof schema !== 'object' && typeof schema !== 'function')) {
    return false;
  }
  const standard = (schema as Record<string, unknown>)['~standard'];
  if (!isRecord(standard) || standard.version !== 1) {
    return false;
  }
  const converter = standard.jsonSchema;
  return isRecord(converter) && typeof converter.input === 'function' && typeof converter.output === 'function';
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

/** Repeated and trailing slashes removed, as `buildRouteRegex` does before matching. */
function collapseSlashes(path: string): string {
  return path.replace(/\/+(\/|$)/g, '$1');
}

/** The path with parameter names erased too: equal for paths the router matches the same way. */
function pathTemplateShape(openapiPath: string): string {
  return collapseSlashes(openapiPath.replace(/\{[^}]*\}/g, '{}'));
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

function addMissingPathParameters(operation: OpenAPIOperation, shape: RoutePathShape): void {
  const existingPathNames = new Set(
    (operation.parameters || [])
      .filter((p): p is Record<string, unknown> => isRecord(p) && p.in === 'path')
      .map((p) => String(p.name))
  );

  for (const pathName of shape.pathParamNames) {
    if (existingPathNames.has(pathName)) continue;

    (operation.parameters ||= []).push(createPathParameter(pathName, shape));
  }
}

function reconcilePathParameters(
  operation: OpenAPIOperation,
  routePath: string,
  shape: RoutePathShape,
  warnings: string[]
): void {
  const templateNames = new Set(shape.pathParamNames);
  const parameters: unknown[] = Array.isArray(operation.parameters) ? operation.parameters : [];
  const kept: unknown[] = [];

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

  addMissingPathParameters(operation, shape);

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

const KNOWN_RESPONSE_DESCRIPTIONS = new Map<string, string>([
  ['default', 'Default response'],
  ['100', 'Continue'],
  ['101', 'Switching Protocols'],
  ['102', 'Processing'],
  ['103', 'Early Hints'],
  ['200', 'OK'],
  ['201', 'Created'],
  ['202', 'Accepted'],
  ['203', 'Non-Authoritative Information'],
  ['204', 'No Content'],
  ['205', 'Reset Content'],
  ['206', 'Partial Content'],
  ['207', 'Multi-Status'],
  ['208', 'Already Reported'],
  ['226', 'IM Used'],
  ['300', 'Multiple Choices'],
  ['301', 'Moved Permanently'],
  ['302', 'Found'],
  ['303', 'See Other'],
  ['304', 'Not Modified'],
  ['305', 'Use Proxy'],
  ['307', 'Temporary Redirect'],
  ['308', 'Permanent Redirect'],
  ['400', 'Bad Request'],
  ['401', 'Unauthorized'],
  ['402', 'Payment Required'],
  ['403', 'Forbidden'],
  ['404', 'Not Found'],
  ['405', 'Method Not Allowed'],
  ['406', 'Not Acceptable'],
  ['407', 'Proxy Authentication Required'],
  ['408', 'Request Timeout'],
  ['409', 'Conflict'],
  ['410', 'Gone'],
  ['411', 'Length Required'],
  ['412', 'Precondition Failed'],
  ['413', 'Payload Too Large'],
  ['414', 'URI Too Long'],
  ['415', 'Unsupported Media Type'],
  ['416', 'Range Not Satisfiable'],
  ['417', 'Expectation Failed'],
  ['418', "I'm a teapot"],
  ['421', 'Misdirected Request'],
  ['422', 'Unprocessable Content'],
  ['423', 'Locked'],
  ['424', 'Failed Dependency'],
  ['425', 'Too Early'],
  ['426', 'Upgrade Required'],
  ['428', 'Precondition Required'],
  ['429', 'Too Many Requests'],
  ['431', 'Request Header Fields Too Large'],
  ['451', 'Unavailable For Legal Reasons'],
  ['500', 'Internal Server Error'],
  ['501', 'Not Implemented'],
  ['502', 'Bad Gateway'],
  ['503', 'Service Unavailable'],
  ['504', 'Gateway Timeout'],
  ['505', 'HTTP Version Not Supported'],
  ['506', 'Variant Also Negotiates'],
  ['507', 'Insufficient Storage'],
  ['508', 'Loop Detected'],
  ['510', 'Not Extended'],
  ['511', 'Network Authentication Required'],
]);

const STATUS_RANGE_RE = /^([1-5])XX$/;

const RANGE_RESPONSE_DESCRIPTIONS = new Map<string, string>([
  ['1', 'Informational Response'],
  ['2', 'Successful Response'],
  ['3', 'Redirection'],
  ['4', 'Client Error'],
  ['5', 'Server Error'],
]);

function getResponseDescription(status: string): string {
  const known = KNOWN_RESPONSE_DESCRIPTIONS.get(status);
  if (known !== undefined) {
    return known;
  }

  const rangeMatch = STATUS_RANGE_RE.exec(status);
  if (rangeMatch) {
    return RANGE_RESPONSE_DESCRIPTIONS.get(rangeMatch[1] ?? '') ?? 'OK';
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
      : normalizeConvertedSchema(fallback, { registry, hint, target, warnings, routePath });
  }

  try {
    const converted = inputSchema['~standard'].jsonSchema.input({ target });
    return normalizeConvertedSchema(converted, { registry, hint, target, warnings, routePath });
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
      : normalizeConvertedSchema(fallback, { registry, hint, target, warnings, routePath });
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
      : normalizeConvertedSchema(fallback, { registry, hint, target, warnings, routePath });
  }

  try {
    const converted = outputSchema['~standard'].jsonSchema.output({ target });
    return normalizeConvertedSchema(converted, { registry, hint, target, warnings, routePath });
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
    return normalizeConvertedSchema(buildFallbackJSONSchema(outputSchema), {
      registry,
      hint,
      target,
      warnings,
      routePath,
    });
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
      return normalizeConvertedSchema(converted, { registry, hint, target, warnings, routePath });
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
  const value = schema as Record<string, unknown>;
  if (isRecord(value._def)) return value._def;
  if (isRecord(value._zod) && isRecord(value._zod.def)) {
    return value._zod.def;
  }
  if (value.kind === 'schema' && typeof value.type === 'string') {
    return value;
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

const OPTIONAL_WRAPPER_KINDS = new Set(['optional', 'exact_optional', 'default', 'prefault', 'catch']);
const TRANSPARENT_WRAPPER_KINDS = new Set(['nullable', 'readonly', 'branded', 'effects']);

function normalizeSchemaKind(kind: string): string {
  const lower = kind.toLowerCase();
  return lower.startsWith('zod') ? lower.slice(3) : lower;
}

function isOptionalSchema(schema: unknown): boolean {
  let current = schema;
  let guard = 0;
  while (guard < 8) {
    guard += 1;
    const def = getValidatorSchemaDef(current);
    const kind = getSchemaKind(def);
    if (!def || !kind) break;
    const normalized = normalizeSchemaKind(kind);
    if (OPTIONAL_WRAPPER_KINDS.has(normalized)) return true;
    if (!TRANSPARENT_WRAPPER_KINDS.has(normalized)) break;
    const inner = pickSchemaChild(def);
    if (!inner) break;
    current = inner;
  }
  return false;
}

function getObjectShape(def: Record<string, unknown>): Record<string, unknown> {
  const entries = def.entries;
  if (isRecord(entries)) {
    return entries;
  }

  const rawShape = def.shape;
  if (typeof rawShape === 'function') {
    try {
      const resolved = rawShape();
      return isRecord(resolved) ? resolved : {};
    } catch {
      return {};
    }
  }
  return isRecord(rawShape) ? rawShape : {};
}

function extractEnumValues(def: Record<string, unknown>): unknown[] {
  const values = def.values;
  if (Array.isArray(values)) return values;
  if (values && typeof values === 'object') return Object.values(values as Record<string, unknown>);

  const entries = def.entries;
  if (entries && typeof entries === 'object') return Object.values(entries as Record<string, unknown>);

  const enumObject = def.enum;
  if (enumObject && typeof enumObject === 'object') return Object.values(enumObject as Record<string, unknown>);

  const options = def.options;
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

function mapPrimitiveKind(normalized: string): JsonSchema | null {
  if (normalized === 'string') return { type: 'string' };
  if (normalized === 'number') return { type: 'number' };
  if (normalized === 'boolean') return { type: 'boolean' };
  if (normalized === 'bigint') return { type: 'string' };
  if (normalized === 'null') return { type: 'null' };
  if (normalized === 'any' || normalized === 'unknown' || normalized === 'never') return {};
  if (normalized === 'date') return { type: 'string', format: 'date-time' };
  if (normalized === 'custom') return { type: 'object', additionalProperties: true };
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

    const normalized = normalizeSchemaKind(kind);

    const primitive = mapPrimitiveKind(normalized);
    if (primitive) return primitive;

    if (normalized.includes('object')) {
      const shape = getObjectShape(def);
      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      for (const [key, child] of Object.entries(shape)) {
        properties[key] = buildIntrospectedFallbackJSONSchema(child, active);
        if (!isOptionalSchema(child)) required.push(key);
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

    if (normalized === 'array') {
      const itemSchema = pickSchemaObjectCandidate(def, ['element', 'items', 'innerType', 'type']) ?? {};
      return {
        type: 'array',
        items: buildIntrospectedFallbackJSONSchema(itemSchema, active),
      };
    }

    if (normalized === 'record') {
      const valueType = def.valueType ?? def.valueSchema;
      return {
        type: 'object',
        additionalProperties: valueType ? buildIntrospectedFallbackJSONSchema(valueType, active) : true,
      };
    }

    if (normalized.includes('tuple')) {
      const items = Array.isArray(def.items) ? def.items : [];
      const prefixItems = items.map((item) => buildIntrospectedFallbackJSONSchema(item, active));
      return {
        type: 'array',
        prefixItems,
        minItems: prefixItems.length,
        maxItems: prefixItems.length,
      };
    }

    if (normalized.includes('union')) {
      const options = Array.isArray(def.options) ? def.options : Array.isArray(def.schemas) ? def.schemas : [];
      if (options.length === 0) return {};
      return {
        anyOf: options.map((option) => buildIntrospectedFallbackJSONSchema(option, active)),
      };
    }

    if (normalized === 'intersection') {
      const left = def.left;
      const right = def.right;
      if (!left || !right) return {};
      return {
        allOf: [buildIntrospectedFallbackJSONSchema(left, active), buildIntrospectedFallbackJSONSchema(right, active)],
      };
    }

    if (normalized.includes('enum')) {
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

    if (normalized === 'picklist') {
      const enumValues = extractEnumValues(def);
      if (enumValues.length > 0) {
        const allString = enumValues.every((v) => typeof v === 'string');
        if (allString) return { type: 'string', enum: enumValues };
        return { enum: enumValues };
      }
      return {};
    }

    if (normalized === 'literal') {
      const defValue = def.value;
      const value = defValue === undefined ? def.literal : defValue;
      if (value === undefined) return {};
      const valueType = value === null ? 'null' : typeof value;
      if (valueType === 'string' || valueType === 'number' || valueType === 'boolean' || valueType === 'null') {
        return { type: valueType, const: value };
      }
      return { const: value };
    }

    if (normalized === 'nullable') {
      const inner = pickSchemaChild(def);
      if (!inner) return {};
      return {
        anyOf: [buildIntrospectedFallbackJSONSchema(inner, active), { type: 'null' }],
      };
    }

    if (normalized === 'lazy') {
      const getter = def.getter;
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

    const stored = registry.get(name);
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

  // An `allOf` root is one branch, the merge of its object schemas.
  const intersection = resolveObjectIntersection(root, registry);
  if (intersection) {
    return { branches: [intersection], opaqueSchema: null };
  }

  for (const keyword of ['anyOf', 'oneOf'] as const) {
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

    return { branches, opaqueSchema: null };
  }

  return { branches: [], opaqueSchema: root };
}

// The object schemas `schema` is the intersection of: itself if it is one, and every entry of its `allOf`,
// following refs and nested `allOf`s (an intersection of intersections). Null when an entry is not one.
function intersectedObjects(schema: unknown, registry: ComponentRegistry, depth = 0): InputObjectBranch[] | null {
  if (!isRecord(schema) || depth > 16) return null;

  const resolved = resolveRootRefSchema(schema, registry);
  const objects: InputObjectBranch[] = [];
  for (const entry of Array.isArray(resolved.allOf) ? resolved.allOf : []) {
    const nested = intersectedObjects(entry, registry, depth + 1);
    if (!nested) return null;
    objects.push(...nested);
  }

  const direct = asObjectBranch(resolved);
  if (direct) objects.push(direct);

  return objects.length > 0 ? objects : null;
}

// Merges the object schemas of an intersection (an input root or section) into one. A value must satisfy
// all of them, so a property any of them requires is required, and a property several of them declare
// keeps its schema once when they agree, or else gets an `allOf` of their schemas: keeping just one of
// them would document values that another rejects.
function resolveObjectIntersection(schema: unknown, registry: ComponentRegistry): InputObjectBranch | null {
  const objects = intersectedObjects(schema, registry);
  if (!objects) return null;

  // Each property's distinct schemas, keyed by their canonical JSON, in the order they appear.
  const schemas = new Map<string, Map<string, unknown>>();
  const required = new Set<string>();
  for (const object of objects) {
    for (const [key, value] of Object.entries(object.properties)) {
      const distinct = schemas.get(key) ?? new Map<string, unknown>();
      distinct.set(stableStringify(value), value);
      schemas.set(key, distinct);
    }
    for (const key of object.required) required.add(key);
  }

  const properties: Record<string, unknown> = {};
  for (const [key, distinct] of schemas) {
    const values = [...distinct.values()];
    properties[key] = values.length === 1 ? values[0] : allOfSchema(values);
  }
  return { properties, required };
}

// The `allOf` of different schemas. `true` and `{}` accept every value, so they add nothing and are left
// out; `false` accepts none and is written `{ not: {} }`, since OpenAPI 3.0 has no boolean schemas.
// A single schema left is used bare.
function allOfSchema(values: unknown[]): unknown {
  const schemas = values
    .filter((value) => value !== true && !isEmptyObjectSchema(value))
    .map((value) => (value === false ? { not: {} } : value));
  return schemas.length <= 1 ? (schemas[0] ?? {}) : { allOf: schemas };
}

function addStructuredInputToOperation(
  operation: OpenAPIOperation,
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

  const parameters: unknown[] = Array.isArray(operation.parameters) ? operation.parameters : [];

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
      const resolvedSection = resolveObjectIntersection(branch.properties[section.key], registry);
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
    const deduped = new Map<string, unknown>();
    for (const parameter of parameters) {
      if (isRecord(parameter)) {
        deduped.set(`${String(parameter.in)}:${String(parameter.name)}`, parameter);
      }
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
  operation: OpenAPIOperation,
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

  const responses: Record<string, Record<string, unknown>> = {};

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
  // operationId -> the route it was issued to and how, e.g. "GET /users (generated)".
  const issuedOperationIds = new Map<string, string>();
  // "GET /users/{id}" -> the route last documented there; template shape -> first OpenAPI path with it.
  const documentedOperations = new Map<string, string>();
  const pathsByShape = new Map<string, string>();

  for (const route of routes) {
    // `expose: false` hides the route AND 403s it at runtime; `openapi: false` only hides it
    // from the document and docs UI while the route keeps serving requests.
    if (route.options.expose === false) continue;
    if (route.options.openapi === false) continue;
    if (!route.method || !route.path) continue;

    const method = route.method.toLowerCase();
    if (method === 'options') continue;
    const routeLabel = `${method.toUpperCase()} ${route.path}`;
    if (!PATH_ITEM_METHODS.has(method)) {
      warnings.push(`[OpenAPI] ${routeLabel}: skipped, ${method.toUpperCase()} is not an OpenAPI Path Item method.`);
      continue;
    }

    const pathShape = normalizeRoutePathForOpenAPI(route.path);
    const openapiPath = pathShape.openapiPath;
    const operationKey = `${method.toUpperCase()} ${openapiPath}`;
    const documentedBy = documentedOperations.get(operationKey);
    if (documentedBy) {
      warnings.push(
        `[OpenAPI] ${routeLabel}: converts to ${operationKey} like ${documentedBy}; the document keeps only the last one registered.`
      );
    }
    documentedOperations.set(operationKey, routeLabel);
    const templateShape = pathTemplateShape(openapiPath);
    const equivalentPath = pathsByShape.get(templateShape);
    if (equivalentPath === undefined) {
      pathsByShape.set(templateShape, openapiPath);
    } else if (equivalentPath !== openapiPath) {
      const namesDiffer = collapseSlashes(equivalentPath) !== collapseSlashes(openapiPath);
      warnings.push(
        `[OpenAPI] ${route.path}: path ${openapiPath} is equivalent to ${equivalentPath}: Vector matches both against the same URL paths${namesDiffer ? ', and OpenAPI forbids templated paths that differ only in parameter names' : ''}; use one form for both.`
      );
    }

    const operationIdOverride = route.options.schema?.operationId;
    const declaredOperationId = typeof operationIdOverride === 'string' ? operationIdOverride.trim() : '';
    let operationId: string;

    if (declaredOperationId) {
      operationId = declaredOperationId;
      const previous = issuedOperationIds.get(operationId);
      if (previous) {
        throw new Error(
          `[OpenAPI] Duplicate schema.operationId "${operationId}": ${previous} and ${routeLabel} (declared); every operationId must be unique.`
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
    issuedOperationIds.set(operationId, `${routeLabel} (${declaredOperationId ? 'declared' : 'generated'})`);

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
    reconcilePathParameters(operation, route.path, pathShape, warnings);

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
      const responseEntries = Object.values(operation.responses || {});
      for (const response of responseEntries) {
        if (!isRecord(response) || !isRecord(response.content)) continue;
        const mediaEntry = response.content[responseMediaType];
        const responseSchema = isRecord(mediaEntry) ? mediaEntry.schema : undefined;
        if (!isRecord(responseSchema)) continue;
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
  const hasSchemas = registry.size() > 0;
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
      components.schemas = registry.getSchemas();
    }
    document.components = components;
  }

  return {
    document,
    warnings,
  };
}
