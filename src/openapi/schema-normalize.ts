export type JsonSchema = Record<string, unknown>;

export interface ComponentRegistry {
  register(name: string, schema: JsonSchema): string;
  getSchemas(): Record<string, JsonSchema>;
  size(): number;
}

export interface NormalizeOptions {
  registry: ComponentRegistry;
  hint: string;
  target: string;
  warnings: string[];
}

const SAFE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const UNSAFE_NAME_CHARS = /[^A-Za-z0-9._-]+/g;
const ROOT_SELF_REF = '#';
const DEFS_PREFIXES = ['#/$defs/', '#/definitions/'];
const DROPPED_30_KEYWORDS = [
  '$comment',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'unevaluatedProperties',
  'propertyNames',
  'contains',
] as const;

export function isPlainObject(value: unknown): value is JsonSchema {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJson(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: JsonSchema = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = cloneJson(entry);
    }
    return out as T;
  }
  return value;
}

export function sanitizeComponentName(name: string, fallback = 'schema'): string {
  const sanitized = name
    .replace(UNSAFE_NAME_CHARS, '_')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/^[-_.]+|[-_.]+$/g, '');
  return sanitized.length > 0 ? sanitized : fallback;
}

function pickDefinitionName(definition: JsonSchema, localName: string, hint: string): string {
  for (const key of ['$id', 'id', 'title']) {
    const value = definition[key];
    if (typeof value === 'string' && SAFE_NAME_PATTERN.test(value)) {
      return sanitizeComponentName(value);
    }
  }
  return sanitizeComponentName(`${hint}_${localName}`);
}

function decodeRefSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function createComponentRef(name: string): string {
  return `#/components/schemas/${name}`;
}

export function createComponentRegistry(): ComponentRegistry {
  const schemas = new Map<string, JsonSchema>();
  const hashes = new Map<string, string>();

  return {
    register(name: string, schema: JsonSchema): string {
      const base = sanitizeComponentName(name);
      const hash = stableStringify(schema);
      const existingHash = hashes.get(base);

      if (existingHash === undefined) {
        schemas.set(base, cloneJson(schema));
        hashes.set(base, hash);
        return base;
      }
      if (existingHash === hash) {
        return base;
      }

      let suffix = 2;
      let candidate = `${base}_${suffix}`;
      while (hashes.has(candidate) && hashes.get(candidate) !== hash) {
        suffix += 1;
        candidate = `${base}_${suffix}`;
      }
      if (!hashes.has(candidate)) {
        schemas.set(candidate, cloneJson(schema));
        hashes.set(candidate, hash);
      }
      return candidate;
    },
    getSchemas(): Record<string, JsonSchema> {
      const out: Record<string, JsonSchema> = {};
      for (const [name, schema] of schemas) {
        out[name] = schema;
      }
      return out;
    },
    size(): number {
      return schemas.size;
    },
  };
}

function containsRootSelfRef(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => containsRootSelfRef(item));
  }
  if (!isPlainObject(value)) return false;
  if (value.$ref === ROOT_SELF_REF) return true;
  return Object.keys(value).some((key) => containsRootSelfRef(value[key]));
}

function rewriteRefs(value: unknown, refMap: Map<string, string>, selfRefTarget: string | null): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      rewriteRefs(item, refMap, selfRefTarget);
    }
    return;
  }
  if (!isPlainObject(value)) return;

  const ref = value.$ref;
  if (typeof ref === 'string') {
    if (ref === ROOT_SELF_REF && selfRefTarget) {
      value.$ref = selfRefTarget;
    } else {
      for (const prefix of DEFS_PREFIXES) {
        if (ref.startsWith(prefix)) {
          const localName = decodeRefSegment(ref.slice(prefix.length));
          const canonical = refMap.get(localName);
          if (canonical) {
            value.$ref = createComponentRef(canonical);
          }
          break;
        }
      }
    }
  }

  for (const key of Object.keys(value)) {
    if (key === '$ref') continue;
    rewriteRefs(value[key], refMap, selfRefTarget);
  }
}

function collectRootDefinitions(schema: JsonSchema): Map<string, JsonSchema> {
  const defs = new Map<string, JsonSchema>();
  for (const key of ['$defs', 'definitions']) {
    const container = schema[key];
    if (isPlainObject(container)) {
      for (const [localName, definition] of Object.entries(container)) {
        if (isPlainObject(definition) && !defs.has(localName)) {
          defs.set(localName, definition);
        }
      }
    }
    delete schema[key];
  }
  delete schema.$schema;
  delete schema.id;
  delete schema.$id;
  return defs;
}

export function downlevelTo30(value: unknown, dropped: { current: boolean } = { current: false }): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => downlevelTo30(item, dropped));
  }
  if (!isPlainObject(value)) return value;

  for (const keyword of DROPPED_30_KEYWORDS) {
    if (keyword in value) {
      delete value[keyword];
      dropped.current = true;
    }
  }

  if (Array.isArray(value.type)) {
    const nonNull = value.type.filter((entry) => entry !== 'null');
    const hadNull = nonNull.length !== value.type.length;
    delete value.type;
    if (nonNull.length === 1) {
      value.type = nonNull[0];
    } else if (nonNull.length > 1) {
      value.anyOf = nonNull.map((entry) => ({ type: entry }));
    }
    if (hadNull) value.nullable = true;
  } else if (value.type === 'null') {
    delete value.type;
    value.nullable = true;
  }

  if ('const' in value) {
    const constant = value.const;
    delete value.const;
    value.enum = [constant];
  }

  if (Array.isArray(value.prefixItems)) {
    const prefixItems = value.prefixItems.map((item) => downlevelTo30(item, dropped));
    delete value.prefixItems;
    const first = prefixItems[0];
    const allEqual = prefixItems.every((item) => stableStringify(item) === stableStringify(first));
    value.items = allEqual ? first : { anyOf: prefixItems };
    value.minItems = prefixItems.length;
    value.maxItems = prefixItems.length;
  }

  for (const keyword of ['anyOf', 'oneOf'] as const) {
    const branches = value[keyword];
    if (!Array.isArray(branches)) continue;

    const nonNull = branches.filter((branch) => !(isPlainObject(branch) && branch.type === 'null'));
    const hadNull = nonNull.length !== branches.length;

    if (hadNull && nonNull.length === 1 && isPlainObject(nonNull[0])) {
      const branch = nonNull[0] as JsonSchema;
      delete value[keyword];
      if (typeof branch.$ref === 'string') {
        value.allOf = [{ $ref: branch.$ref }];
      } else {
        for (const [key, entry] of Object.entries(branch)) {
          if (!(key in value)) {
            value[key] = entry;
          }
        }
      }
      value.nullable = true;
    } else if (hadNull) {
      value[keyword] = nonNull.map((branch) => downlevelTo30(branch, dropped));
      value.nullable = true;
    } else {
      value[keyword] = nonNull.map((branch) => downlevelTo30(branch, dropped));
    }
  }

  if ('examples' in value) {
    const examples = value.examples;
    delete value.examples;
    if (Array.isArray(examples) && examples.length > 0) {
      value.example = examples[0];
    }
  }

  for (const keyword of ['exclusiveMinimum', 'exclusiveMaximum'] as const) {
    const numeric = value[keyword];
    if (typeof numeric === 'number') {
      const bound = keyword === 'exclusiveMinimum' ? 'minimum' : 'maximum';
      if (!(bound in value)) {
        value[bound] = numeric;
      }
      value[keyword] = true;
    }
  }

  for (const key of Object.keys(value)) {
    const entry = value[key];
    if (Array.isArray(entry) || isPlainObject(entry)) {
      value[key] = downlevelTo30(entry, dropped);
    }
  }

  return value;
}

export function normalizeConvertedSchema(schema: unknown, options: NormalizeOptions): JsonSchema {
  const { registry, hint, target, warnings } = options;
  const root = cloneJson(isPlainObject(schema) ? schema : {});
  const definitions = collectRootDefinitions(root);

  const safeHint = sanitizeComponentName(hint);
  const rootIsSelfRef = root.$ref === ROOT_SELF_REF;
  const needsRootComponent = rootIsSelfRef || containsRootSelfRef(root);
  const rootCanonical = needsRootComponent ? registry.register(safeHint, root) : null;
  const selfRefTarget = rootCanonical ? createComponentRef(rootCanonical) : null;

  const refMap = new Map<string, string>();
  for (const [localName, definition] of definitions) {
    const name = pickDefinitionName(definition, localName, safeHint);
    delete definition.$schema;
    delete definition.id;
    delete definition.$id;
    refMap.set(localName, registry.register(name, definition));
  }

  rewriteRefs(root, refMap, selfRefTarget);
  if (definitions.size > 0 || rootCanonical) {
    const stored = registry.getSchemas();
    for (const canonical of refMap.values()) {
      if (stored[canonical]) {
        rewriteRefs(stored[canonical], refMap, selfRefTarget);
      }
    }
    if (rootCanonical && stored[rootCanonical]) {
      rewriteRefs(stored[rootCanonical], refMap, selfRefTarget);
    }
  }

  let result = root;
  if (rootCanonical && rootIsSelfRef) {
    result = { $ref: createComponentRef(rootCanonical) };
  }

  if (target === 'openapi-3.0') {
    const dropped = { current: false };
    downlevelTo30(result, dropped);
    const stored = registry.getSchemas();
    for (const canonical of [...refMap.values(), ...(rootCanonical ? [rootCanonical] : [])]) {
      if (stored[canonical]) {
        downlevelTo30(stored[canonical], dropped);
      }
    }
    if (dropped.current) {
      warnings.push(
        `[OpenAPI] ${hint}: dropped JSON Schema keywords unsupported by OpenAPI 3.0 ($comment, if/then/else, dependentSchemas, unevaluatedProperties, propertyNames, contains).`
      );
    }
  }

  return result;
}
