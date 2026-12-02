import { Validator } from '@seriousme/openapi-schema-validator';

type Json = Record<string, unknown>;

function isPlainObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function decodeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

export function resolveJsonPointer(document: unknown, pointer: string): unknown {
  if (!pointer.startsWith('#/')) {
    throw new Error(`Only local document refs are supported, got: ${pointer}`);
  }

  let current: unknown = document;
  const segments = pointer.slice(2).split('/');
  for (const segment of segments) {
    const key = decodeJsonPointerSegment(segment);
    if (Array.isArray(current)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        throw new Error(`Invalid array index "${key}" while resolving pointer: ${pointer}`);
      }
      current = current[index];
    } else if (isPlainObject(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, key)) {
        throw new Error(`Missing key "${key}" while resolving pointer: ${pointer}`);
      }
      current = current[key];
    } else {
      throw new Error(`Cannot descend into non-object at "${key}" while resolving pointer: ${pointer}`);
    }
  }
  return current;
}

export function collectLocalRefs(node: unknown, path = '#'): Array<{ ref: string; at: string }> {
  const refs: Array<{ ref: string; at: string }> = [];

  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      refs.push(...collectLocalRefs(item, `${path}/${index}`));
    });
    return refs;
  }

  if (!isPlainObject(node)) return refs;

  if (typeof node.$ref === 'string' && node.$ref.startsWith('#')) {
    refs.push({ ref: node.$ref, at: path });
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref') continue;
    refs.push(...collectLocalRefs(value, `${path}/${key}`));
  }

  return refs;
}

export async function assertValidOpenAPIDocument(document: Json): Promise<void> {
  const validator = new Validator();
  const result = await validator.validate(document);

  if (!result.valid) {
    const detail = typeof result.errors === 'string' ? result.errors : JSON.stringify(result.errors ?? [], null, 2);
    throw new Error(`OpenAPI document failed meta-schema validation:\n${detail}`);
  }

  for (const { ref, at } of collectLocalRefs(document)) {
    try {
      resolveJsonPointer(document, ref);
    } catch (error) {
      throw new Error(`Dangling $ref "${ref}" at ${at}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
