export type JsonSchema = Record<string, unknown>;

export interface ComponentRegistry {
  register(name: string, schema: JsonSchema): string;
  get(name: string): JsonSchema | undefined;
  getSchemas(): Record<string, JsonSchema>;
  size(): number;
}

export interface NormalizeOptions {
  registry: ComponentRegistry;
  hint: string;
  target: string;
  warnings: string[];
  /** Route named in openapi-3.0 "dropped keyword" warnings (one per keyword and route); defaults to `hint`. */
  routePath?: string;
}

const SAFE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const UNSAFE_NAME_CHARS = /[^A-Za-z0-9._-]+/g;
const ROOT_SELF_REF = '#';
const DEFS_PREFIXES = ['#/$defs/', '#/definitions/'];
const COMPONENT_REF_PREFIX = '#/components/schemas/';
const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
  '$defs',
  'definitions',
]);
const SCHEMA_LITERAL_KEYWORDS = new Set(['default', 'example', 'examples', 'enum', 'const']);
// Fields of the OpenAPI 3.0.3 Schema Object (plus `$ref`). openapi-3.0 output keeps only these and
// `x-` extensions, so keywords from newer JSON Schema drafts (or future ones) cannot leak into it.
const OPENAPI_30_SCHEMA_KEYWORDS = new Set([
  '$ref',
  'title',
  'description',
  'type',
  'format',
  'default',
  'enum',
  'example',
  'multipleOf',
  'maximum',
  'exclusiveMaximum',
  'minimum',
  'exclusiveMinimum',
  'maxLength',
  'minLength',
  'pattern',
  'maxItems',
  'minItems',
  'uniqueItems',
  'maxProperties',
  'minProperties',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'allOf',
  'oneOf',
  'anyOf',
  'not',
  'nullable',
  'discriminator',
  'readOnly',
  'writeOnly',
  'deprecated',
  'xml',
  'externalDocs',
]);
const LITERAL_VALUE_KEYWORDS = new Set(['default', 'example', 'enum']);
const NON_SCHEMA_OBJECT_KEYWORDS = new Set(['required', 'discriminator', 'xml', 'externalDocs']);
const ROOT_NODE_ID = Symbol('root');
type LocalNodeId = string | typeof ROOT_NODE_ID;
const MAX_CYCLIC_MATCH_TRIALS = 64;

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

function encodeRefSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function parseRootDefRef(ref: string): string | null {
  for (const prefix of DEFS_PREFIXES) {
    if (ref.startsWith(prefix)) {
      const rest = ref.slice(prefix.length);
      return rest.includes('/') ? null : decodeRefSegment(rest);
    }
  }
  return null;
}

function createComponentRef(name: string): string {
  return `${COMPONENT_REF_PREFIX}${name}`;
}

function getDiscriminatorMapping(node: JsonSchema): JsonSchema | null {
  return isPlainObject(node.discriminator) && isPlainObject(node.discriminator.mapping)
    ? node.discriminator.mapping
    : null;
}

function forEachChildSchema(schema: JsonSchema, visit: (child: JsonSchema) => void): void {
  const visitValue = (entry: unknown): void => {
    if (Array.isArray(entry)) {
      for (const item of entry) visitValue(item);
    } else if (isPlainObject(entry)) {
      visit(entry);
    }
  };

  for (const [key, entry] of Object.entries(schema)) {
    if (
      key === '$ref' ||
      key.startsWith('x-') ||
      NON_SCHEMA_OBJECT_KEYWORDS.has(key) ||
      SCHEMA_LITERAL_KEYWORDS.has(key)
    ) {
      continue;
    }
    if (SCHEMA_MAP_KEYWORDS.has(key)) {
      if (isPlainObject(entry)) {
        for (const child of Object.values(entry)) {
          if (isPlainObject(child)) visit(child);
        }
      }
      continue;
    }
    visitValue(entry);
  }
}

function pushWarning(warnings: string[], message: string): void {
  if (!warnings.includes(message)) {
    warnings.push(message);
  }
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
    get(name: string): JsonSchema | undefined {
      return schemas.get(name);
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

function containsRootSelfRef(node: JsonSchema): boolean {
  if (node.$ref === ROOT_SELF_REF) return true;
  const mapping = getDiscriminatorMapping(node);
  if (mapping && Object.values(mapping).some((ref) => ref === ROOT_SELF_REF)) return true;
  let found = false;
  forEachChildSchema(node, (child) => {
    if (!found && containsRootSelfRef(child)) found = true;
  });
  return found;
}

function rewriteLocalRef(ref: string, refMap: Map<string, string>, selfRefTarget: string | null): string {
  if (ref === ROOT_SELF_REF && selfRefTarget) {
    return selfRefTarget;
  }
  const localName = parseRootDefRef(ref);
  if (localName !== null) {
    const canonical = refMap.get(localName);
    if (canonical) {
      return createComponentRef(canonical);
    }
  }
  return ref;
}

function rewriteRefs(node: JsonSchema, refMap: Map<string, string>, selfRefTarget: string | null): void {
  if (typeof node.$ref === 'string') {
    node.$ref = rewriteLocalRef(node.$ref, refMap, selfRefTarget);
  }
  const mapping = getDiscriminatorMapping(node);
  if (mapping) {
    for (const [key, mappedRef] of Object.entries(mapping)) {
      if (typeof mappedRef === 'string') {
        mapping[key] = rewriteLocalRef(mappedRef, refMap, selfRefTarget);
      }
    }
  }
  forEachChildSchema(node, (child) => {
    rewriteRefs(child, refMap, selfRefTarget);
  });
}

/** The value `ref` (`#/a/b~1c`, RFC 6901) points at inside `root`, or `undefined`. */
function resolveLocalPointer(root: JsonSchema, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  let current: unknown = root;
  for (const segment of ref.slice(2).split('/').map(decodeRefSegment)) {
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      current = current[Number(segment)];
    } else if (isPlainObject(current) && Object.hasOwn(current, segment)) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

interface LiftedPointerDefinition {
  key: string;
  localName: string;
  schema: JsonSchema;
}

/**
 * Inlines the local `$ref`s that `rewriteRefs` cannot turn into component refs (anything but `#`
 * and `#/$defs/<name>` / `#/definitions/<name>` naming a root definition, e.g. `#/properties/a` or
 * `#/$defs/A/$defs/B`): they would dangle in the document. A ref that does not resolve to a schema
 * object, or that is reached again while being inlined, becomes `{}` and is passed to `onUnresolvedRef`.
 *
 * Also resolves non-root local pointers in `discriminator.mapping` (which in OpenAPI must remain
 * string references, never inline objects): pure `$ref` chains follow to their target, resolvable
 * subschemas are lifted as definitions so `rewriteRefs` points the mapping at `#/components/schemas/...`,
 * and unresolvable or cyclic entries are dropped with `onUnresolvedMapping`.
 */
function inlineLocalPointerRefs(
  root: JsonSchema,
  onUnresolvedRef: (ref: string) => void,
  onUnresolvedMapping: (ref: string) => void
): LiftedPointerDefinition[] {
  const definitionNames = new Set<string>();
  for (const key of ['$defs', 'definitions']) {
    const container = root[key];
    if (!isPlainObject(container)) continue;
    for (const [name, definition] of Object.entries(container)) {
      if (isPlainObject(definition)) definitionNames.add(name);
    }
  }
  const isLiftable = (ref: string): boolean => {
    if (ref === ROOT_SELF_REF) return true;
    const localName = parseRootDefRef(ref);
    return localName !== null && definitionNames.has(localName);
  };
  const needsInlining = (ref: unknown): ref is string =>
    typeof ref === 'string' && ref.startsWith('#') && !isLiftable(ref);
  const needsMappingResolution = (ref: unknown): ref is string =>
    typeof ref === 'string' && ref.startsWith('#') && !ref.startsWith(COMPONENT_REF_PREFIX) && !isLiftable(ref);

  const hasWork = (node: JsonSchema): boolean => {
    if (needsInlining(node.$ref)) return true;
    const mapping = getDiscriminatorMapping(node);
    if (mapping && Object.values(mapping).some(needsMappingResolution)) return true;
    let found = false;
    forEachChildSchema(node, (child) => {
      if (!found && hasWork(child)) found = true;
    });
    return found;
  };
  if (!hasWork(root)) return [];

  const source = cloneJson(root);
  const liftedDefs: LiftedPointerDefinition[] = [];
  const liftedByPointer = new Map<string, string>();
  const usedKeys = new Set<string>(definitionNames);

  const allocateSyntheticKey = (pointer: string): { key: string; localName: string } => {
    const lastSegment = pointer.slice(2).split('/').pop() as string;
    const localName = decodeRefSegment(lastSegment) || 'schema';
    let key = localName;
    let suffix = 2;
    while (usedKeys.has(key)) {
      key = `${localName}_${suffix}`;
      suffix += 1;
    }
    usedKeys.add(key);
    return { key, localName };
  };

  const resolveMappingRef = (originalRef: string): string | null => {
    let currentRef = originalRef;
    const visited = new Set<string>([currentRef]);

    while (true) {
      const existingKey = liftedByPointer.get(currentRef);
      if (existingKey !== undefined) {
        return `#/$defs/${encodeRefSegment(existingKey)}`;
      }

      const target = resolveLocalPointer(source, currentRef);
      if (!isPlainObject(target)) {
        return null;
      }

      const keys = Object.keys(target);
      if (keys.length === 1 && typeof target.$ref === 'string') {
        const nextRef = target.$ref;
        if (isLiftable(nextRef) || nextRef.startsWith(COMPONENT_REF_PREFIX) || !nextRef.startsWith('#')) {
          return nextRef;
        }
        if (visited.has(nextRef)) {
          return null;
        }
        visited.add(nextRef);
        currentRef = nextRef;
        continue;
      }

      const { key, localName } = allocateSyntheticKey(currentRef);
      liftedByPointer.set(currentRef, key);
      const liftedSchema = cloneJson(target);
      visit(liftedSchema, [currentRef]);
      liftedDefs.push({ key, localName, schema: liftedSchema });
      return `#/$defs/${encodeRefSegment(key)}`;
    }
  };

  const visit = (node: JsonSchema, inlining: readonly string[]): void => {
    forEachChildSchema(node, (child) => visit(child, inlining));

    const mapping = getDiscriminatorMapping(node);
    if (mapping) {
      let droppedAny = false;
      for (const mapKey of Object.keys(mapping)) {
        const mappedRef = mapping[mapKey];
        if (!needsMappingResolution(mappedRef)) continue;
        const resolved = resolveMappingRef(mappedRef);
        if (resolved === null) {
          delete mapping[mapKey];
          droppedAny = true;
          onUnresolvedMapping(mappedRef);
        } else {
          mapping[mapKey] = resolved;
        }
      }
      if (droppedAny && Object.keys(mapping).length === 0 && isPlainObject(node.discriminator)) {
        delete node.discriminator.mapping;
      }
    }

    const ref = node.$ref;
    if (!needsInlining(ref)) return;

    delete node.$ref;
    const target = inlining.includes(ref) ? undefined : resolveLocalPointer(source, ref);
    if (!isPlainObject(target)) {
      onUnresolvedRef(ref);
      return;
    }
    const inlined = cloneJson(target);
    visit(inlined, [...inlining, ref]);
    for (const [key, entry] of Object.entries(inlined)) {
      if (!(key in node)) node[key] = entry;
    }
  };
  visit(root, []);
  return liftedDefs;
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

function collapseTupleItemSchemas(items: unknown[]): unknown {
  if (items.length === 0) {
    return {};
  }
  if (items.length === 1) {
    return items[0];
  }
  const seen = new Set<string>();
  const unique: unknown[] = [];
  for (const item of items) {
    const serialized = stableStringify(item);
    if (!seen.has(serialized)) {
      seen.add(serialized);
      unique.push(item);
    }
  }
  return unique.length === 1 ? unique[0] : { anyOf: unique };
}

function isNullOnlyBranch(branch: unknown): boolean {
  if (!isPlainObject(branch)) return false;
  if (branch.type === 'null') return true;
  return Array.isArray(branch.type) && branch.type.length === 1 && branch.type[0] === 'null';
}

function applyDownleveledTuple(
  value: JsonSchema,
  tupleItems: unknown[],
  restItems: unknown,
  downlevel: (node: unknown) => unknown
): void {
  if (isPlainObject(restItems)) {
    const restSchema = downlevel(restItems);
    value.items = collapseTupleItemSchemas([...tupleItems, restSchema]);
    if (tupleItems.length > 0 && typeof value.minItems !== 'number') {
      value.minItems = tupleItems.length;
    }
  } else if (restItems === true) {
    value.items = {};
    if (tupleItems.length > 0 && typeof value.minItems !== 'number') {
      value.minItems = tupleItems.length;
    }
  } else {
    value.items = collapseTupleItemSchemas(tupleItems);
    if (typeof value.minItems !== 'number') {
      value.minItems = tupleItems.length;
    }
    value.maxItems =
      typeof value.maxItems === 'number' ? Math.min(value.maxItems, tupleItems.length) : tupleItems.length;
  }
}

/**
 * Rewrites a JSON Schema in place into an OpenAPI 3.0.3 Schema Object: converts what has a 3.0
 * equivalent (type arrays, `const`, tuples, `examples`, numeric exclusive bounds) and deletes every
 * other keyword outside the 3.0 allow-list, adding its name to `dropped`.
 */
export function downlevelTo30(value: unknown, dropped: Set<string> = new Set()): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => downlevelTo30(item, dropped));
  }
  if (!isPlainObject(value)) return value;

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

  let itemsDownleveled = false;
  if (Array.isArray(value.prefixItems)) {
    const tupleItems = value.prefixItems.map((item) => downlevelTo30(item, dropped));
    const restItems = value.items;
    delete value.prefixItems;
    delete value.additionalItems;
    applyDownleveledTuple(value, tupleItems, restItems, (node) => downlevelTo30(node, dropped));
    itemsDownleveled = true;
  } else if (Array.isArray(value.items)) {
    const tupleItems = value.items.map((item) => downlevelTo30(item, dropped));
    const restItems = value.additionalItems;
    delete value.additionalItems;
    applyDownleveledTuple(value, tupleItems, restItems, (node) => downlevelTo30(node, dropped));
    itemsDownleveled = true;
  } else if ('additionalItems' in value) {
    delete value.additionalItems;
  }

  for (const keyword of ['anyOf', 'oneOf'] as const) {
    const branches = value[keyword];
    if (!Array.isArray(branches)) continue;

    const nonNull = branches.filter((branch) => !isNullOnlyBranch(branch));
    const hadNull = nonNull.length !== branches.length;

    if (hadNull && nonNull.length === 0) {
      delete value[keyword];
      value.nullable = true;
    } else if (hadNull && nonNull.length === 1 && isPlainObject(nonNull[0])) {
      const branch = downlevelTo30(nonNull[0], dropped) as JsonSchema;
      delete value[keyword];
      if (typeof branch.$ref === 'string') {
        if (Array.isArray(value.allOf)) {
          value.allOf.push({ $ref: branch.$ref });
        } else {
          value.allOf = [{ $ref: branch.$ref }];
        }
        for (const [key, entry] of Object.entries(branch)) {
          if (key !== '$ref' && !(key in value)) {
            value[key] = entry;
          }
        }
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

  if (typeof value.exclusiveMinimum === 'number') {
    const exclusive = value.exclusiveMinimum;
    if (typeof value.minimum === 'number') {
      if (exclusive >= value.minimum) {
        value.minimum = exclusive;
        value.exclusiveMinimum = true;
      } else {
        delete value.exclusiveMinimum;
      }
    } else {
      value.minimum = exclusive;
      value.exclusiveMinimum = true;
    }
  }

  if (typeof value.exclusiveMaximum === 'number') {
    const exclusive = value.exclusiveMaximum;
    if (typeof value.maximum === 'number') {
      if (exclusive <= value.maximum) {
        value.maximum = exclusive;
        value.exclusiveMaximum = true;
      } else {
        delete value.exclusiveMaximum;
      }
    } else {
      value.maximum = exclusive;
      value.exclusiveMaximum = true;
    }
  }

  for (const key of Object.keys(value)) {
    if (!OPENAPI_30_SCHEMA_KEYWORDS.has(key) && !key.startsWith('x-')) {
      delete value[key];
      dropped.add(key);
    }
  }

  for (const key of Object.keys(value)) {
    if (LITERAL_VALUE_KEYWORDS.has(key) || NON_SCHEMA_OBJECT_KEYWORDS.has(key) || key.startsWith('x-')) {
      continue;
    }
    if (key === 'anyOf' || key === 'oneOf' || (key === 'items' && itemsDownleveled)) {
      continue;
    }
    const entry = value[key];
    if (key === 'properties') {
      if (isPlainObject(entry)) {
        for (const [entryKey, entrySchema] of Object.entries(entry)) {
          if (Array.isArray(entrySchema) || isPlainObject(entrySchema)) {
            entry[entryKey] = downlevelTo30(entrySchema, dropped);
          }
        }
      }
      continue;
    }
    if (Array.isArray(entry) || isPlainObject(entry)) {
      value[key] = downlevelTo30(entry, dropped);
    }
  }

  return value;
}

function recordLocalRefTarget(
  ref: unknown,
  knownLocalNames: Set<string>,
  hasRootNode: boolean,
  targets: Set<LocalNodeId>
): void {
  if (typeof ref !== 'string') return;
  if (ref === ROOT_SELF_REF) {
    if (hasRootNode) targets.add(ROOT_NODE_ID);
    return;
  }
  const localName = parseRootDefRef(ref);
  if (localName !== null && knownLocalNames.has(localName)) {
    targets.add(localName);
  }
}

function collectLocalRefTargets(
  node: JsonSchema,
  knownLocalNames: Set<string>,
  hasRootNode: boolean,
  targets: Set<LocalNodeId>
): void {
  recordLocalRefTarget(node.$ref, knownLocalNames, hasRootNode, targets);
  const mapping = getDiscriminatorMapping(node);
  if (mapping) {
    for (const mappedRef of Object.values(mapping)) {
      recordLocalRefTarget(mappedRef, knownLocalNames, hasRootNode, targets);
    }
  }
  forEachChildSchema(node, (child) => {
    collectLocalRefTargets(child, knownLocalNames, hasRootNode, targets);
  });
}

function computeSCCs(nodes: LocalNodeId[], adjacency: Map<LocalNodeId, Set<LocalNodeId>>): LocalNodeId[][] {
  let nextIndex = 0;
  const indices = new Map<LocalNodeId, number>();
  const lowlink = new Map<LocalNodeId, number>();
  const onStack = new Set<LocalNodeId>();
  const stack: LocalNodeId[] = [];
  const sccs: LocalNodeId[][] = [];

  function strongConnect(node: LocalNodeId): void {
    indices.set(node, nextIndex);
    lowlink.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    const neighbors = adjacency.get(node);
    if (neighbors) {
      for (const neighbor of neighbors) {
        if (!indices.has(neighbor)) {
          strongConnect(neighbor);
          lowlink.set(node, Math.min(lowlink.get(node) ?? 0, lowlink.get(neighbor) ?? 0));
        } else if (onStack.has(neighbor)) {
          lowlink.set(node, Math.min(lowlink.get(node) ?? 0, indices.get(neighbor) ?? 0));
        }
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component: LocalNodeId[] = [];
      while (stack.length > 0) {
        const member = stack.pop();
        if (member === undefined) break;
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      sccs.push(component);
    }
  }

  for (const node of nodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return sccs;
}

function getExistingCandidatesForBase(base: string, registry: ComponentRegistry): string[] {
  const candidates: string[] = [];
  if (registry.get(base) !== undefined) {
    candidates.push(base);
  }
  let suffix = 2;
  while (registry.get(`${base}_${suffix}`) !== undefined) {
    candidates.push(`${base}_${suffix}`);
    suffix += 1;
  }
  return candidates;
}

function findExistingCyclicAssignment(
  scc: LocalNodeId[],
  nodeSchemas: Map<LocalNodeId, JsonSchema>,
  preferredNames: Map<LocalNodeId, string>,
  registry: ComponentRegistry,
  resolvedRefMap: Map<string, string>,
  resolvedSelfRefTarget: string | null
): Map<LocalNodeId, string> | null {
  const candidateLists: string[][] = [];
  let totalCombinations = 1;

  for (const nodeId of scc) {
    const base = sanitizeComponentName(preferredNames.get(nodeId) ?? 'schema');
    const candidates = getExistingCandidatesForBase(base, registry);
    if (candidates.length === 0) {
      return null;
    }
    totalCombinations *= candidates.length;
    if (totalCombinations > MAX_CYCLIC_MATCH_TRIALS) {
      return null;
    }
    candidateLists.push(candidates);
  }

  const existingHashes = new Map<string, string>();
  const getExistingHash = (name: string): string => {
    const cached = existingHashes.get(name);
    if (cached !== undefined) return cached;
    const computed = stableStringify(registry.get(name));
    existingHashes.set(name, computed);
    return computed;
  };

  const chosen = new Map<LocalNodeId, string>();
  const usedNames = new Set<string>();

  function search(index: number): boolean {
    if (index === scc.length) {
      const trialRefMap = new Map<string, string>(resolvedRefMap);
      let trialSelfRefTarget = resolvedSelfRefTarget;
      for (const [nodeId, canonical] of chosen) {
        if (nodeId === ROOT_NODE_ID) {
          trialSelfRefTarget = createComponentRef(canonical);
        } else {
          trialRefMap.set(nodeId, canonical);
        }
      }

      for (const [nodeId, canonical] of chosen) {
        const schema = nodeSchemas.get(nodeId);
        if (!schema) return false;
        const rewritten = cloneJson(schema);
        rewriteRefs(rewritten, trialRefMap, trialSelfRefTarget);
        if (stableStringify(rewritten) !== getExistingHash(canonical)) {
          return false;
        }
      }
      return true;
    }

    const nodeId = scc[index];
    const candidates = candidateLists[index];
    if (nodeId === undefined || !candidates) return false;

    for (const candidate of candidates) {
      if (usedNames.has(candidate)) continue;
      usedNames.add(candidate);
      chosen.set(nodeId, candidate);
      if (search(index + 1)) {
        return true;
      }
      chosen.delete(nodeId);
      usedNames.delete(candidate);
    }

    return false;
  }

  return search(0) ? chosen : null;
}

export function normalizeConvertedSchema(schema: unknown, options: NormalizeOptions): JsonSchema {
  const { registry, hint, target, warnings, routePath = hint } = options;
  const root = cloneJson(isPlainObject(schema) ? schema : {});
  const liftedPointerDefs = inlineLocalPointerRefs(
    root,
    (ref) => {
      pushWarning(
        warnings,
        `[OpenAPI] ${routePath}: local $ref "${ref}" does not resolve to a schema (or refers to itself); replaced it with {}.`
      );
    },
    (ref) => {
      pushWarning(
        warnings,
        `[OpenAPI] ${routePath}: discriminator mapping "${ref}" does not resolve to a schema (or refers to itself); dropped it.`
      );
    }
  );
  const definitions = collectRootDefinitions(root);
  const liftedLocalNames = new Map<string, string>();
  for (const lifted of liftedPointerDefs) {
    definitions.set(lifted.key, lifted.schema);
    liftedLocalNames.set(lifted.key, lifted.localName);
  }

  const safeHint = sanitizeComponentName(hint);
  const preferredNames = new Map<LocalNodeId, string>();
  for (const [localName, definition] of definitions) {
    preferredNames.set(
      localName,
      pickDefinitionName(definition, liftedLocalNames.get(localName) ?? localName, safeHint)
    );
    delete definition.$schema;
    delete definition.id;
    delete definition.$id;
  }

  if (target === 'openapi-3.0') {
    const dropped = new Set<string>();
    downlevelTo30(root, dropped);
    for (const definition of definitions.values()) {
      downlevelTo30(definition, dropped);
    }
    for (const keyword of dropped) {
      pushWarning(
        warnings,
        `[OpenAPI] ${routePath}: dropped JSON Schema keyword "${keyword}" (not supported by OpenAPI 3.0).`
      );
    }
  }

  const rootIsSelfRef = root.$ref === ROOT_SELF_REF;
  const needsRootComponent =
    rootIsSelfRef ||
    containsRootSelfRef(root) ||
    Array.from(definitions.values()).some((definition) => containsRootSelfRef(definition));

  const nodes: LocalNodeId[] = [];
  const nodeOrder = new Map<LocalNodeId, number>();
  const nodeSchemas = new Map<LocalNodeId, JsonSchema>();
  const knownLocalNames = new Set<string>(definitions.keys());

  for (const [localName, definition] of definitions) {
    nodeOrder.set(localName, nodes.length);
    nodes.push(localName);
    nodeSchemas.set(localName, definition);
  }
  if (needsRootComponent) {
    nodeOrder.set(ROOT_NODE_ID, nodes.length);
    nodes.push(ROOT_NODE_ID);
    nodeSchemas.set(ROOT_NODE_ID, root);
    preferredNames.set(ROOT_NODE_ID, safeHint);
  }

  const adjacency = new Map<LocalNodeId, Set<LocalNodeId>>();
  for (const nodeId of nodes) {
    const targets = new Set<LocalNodeId>();
    const nodeSchema = nodeSchemas.get(nodeId);
    if (nodeSchema) {
      collectLocalRefTargets(nodeSchema, knownLocalNames, needsRootComponent, targets);
    }
    adjacency.set(nodeId, targets);
  }

  const refMap = new Map<string, string>();
  let rootCanonical: string | null = null;
  let selfRefTarget: string | null = null;

  const sccs = computeSCCs(nodes, adjacency);
  for (const scc of sccs) {
    scc.sort((a, b) => (nodeOrder.get(a) ?? 0) - (nodeOrder.get(b) ?? 0));
    const singleNode = scc.length === 1 ? scc[0] : undefined;
    const isCyclic =
      scc.length > 1 || (singleNode !== undefined && (adjacency.get(singleNode)?.has(singleNode) ?? false));

    if (!isCyclic && singleNode !== undefined) {
      const nodeSchema = nodeSchemas.get(singleNode);
      if (!nodeSchema) continue;
      const finalized = cloneJson(nodeSchema);
      rewriteRefs(finalized, refMap, selfRefTarget);
      const canonical = registry.register(preferredNames.get(singleNode) ?? safeHint, finalized);
      if (singleNode === ROOT_NODE_ID) {
        rootCanonical = canonical;
        selfRefTarget = createComponentRef(canonical);
      } else {
        refMap.set(singleNode, canonical);
      }
      continue;
    }

    const matched = findExistingCyclicAssignment(scc, nodeSchemas, preferredNames, registry, refMap, selfRefTarget);

    if (matched) {
      for (const [nodeId, canonical] of matched) {
        if (nodeId === ROOT_NODE_ID) {
          rootCanonical = canonical;
          selfRefTarget = createComponentRef(canonical);
        } else {
          refMap.set(nodeId, canonical);
        }
      }
      continue;
    }

    const reserved = new Set<string>();
    const assigned = new Map<LocalNodeId, string>();
    for (const nodeId of scc) {
      const base = sanitizeComponentName(preferredNames.get(nodeId) ?? safeHint);
      let candidate = base;
      let suffix = 2;
      while (reserved.has(candidate) || registry.get(candidate) !== undefined) {
        candidate = `${base}_${suffix}`;
        suffix += 1;
      }
      reserved.add(candidate);
      assigned.set(nodeId, candidate);
      if (nodeId === ROOT_NODE_ID) {
        rootCanonical = candidate;
        selfRefTarget = createComponentRef(candidate);
      } else {
        refMap.set(nodeId, candidate);
      }
    }

    for (const [nodeId, canonical] of assigned) {
      const nodeSchema = nodeSchemas.get(nodeId);
      if (!nodeSchema) continue;
      const finalized = cloneJson(nodeSchema);
      rewriteRefs(finalized, refMap, selfRefTarget);
      registry.register(canonical, finalized);
    }
  }

  rewriteRefs(root, refMap, selfRefTarget);

  if (rootCanonical && rootIsSelfRef) {
    return { $ref: createComponentRef(rootCanonical) };
  }

  return root;
}
