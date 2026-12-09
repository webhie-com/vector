import type { StandardRouteSchema } from '../types';

export interface NormalizedValidationIssue {
  message: string;
  path: Array<string | number>;
  code?: string;
  raw?: unknown;
}

interface StandardValidationSuccess {
  success: true;
  value: unknown;
}

interface StandardValidationFailure {
  success: false;
  issues: readonly unknown[];
}

export type StandardValidationResult = StandardValidationSuccess | StandardValidationFailure;

export function isStandardRouteSchema(schema: unknown): schema is StandardRouteSchema {
  if (!schema || (typeof schema !== 'object' && typeof schema !== 'function')) {
    return false;
  }
  const standard = (schema as Record<string, unknown>)['~standard'];
  if (!standard || typeof standard !== 'object') {
    return false;
  }
  const candidate = standard as Record<string, unknown>;
  return typeof candidate.validate === 'function' && candidate.version === 1;
}

/** Reads a resolved Standard Schema `validate()` result. */
export function readStandardResult(result: unknown): StandardValidationResult {
  const record = result && typeof result === 'object' ? (result as { issues?: unknown; value?: unknown }) : undefined;

  // Standard Schema presence rule: any `issues` array (even `[]`) means validation failed. Check it before
  // `Array.isArray(result)`: ArkType's failure result, `ArkErrors`, is an Array subclass that carries `issues`.
  const issues = record?.issues;
  if (Array.isArray(issues)) {
    return { success: false, issues };
  }
  // Not a result object (null, a primitive, an array without `issues`), or `issues` that is not an array.
  if (!record || issues !== undefined || Array.isArray(result)) {
    return { success: false, issues: [{ message: 'Invalid validation result' }] };
  }

  return { success: true, value: record.value };
}

export async function runStandardValidation(
  schema: StandardRouteSchema,
  value: unknown
): Promise<StandardValidationResult> {
  return readStandardResult(await schema['~standard'].validate(value));
}

export function extractThrownIssues(error: unknown): readonly unknown[] | null {
  try {
    if (Array.isArray(error)) {
      return error;
    }

    if (error && typeof error === 'object') {
      const record = error as { issues?: unknown; cause?: unknown };
      if (Array.isArray(record.issues)) {
        return record.issues;
      }

      if (record.cause && typeof record.cause === 'object') {
        const causeIssues = (record.cause as { issues?: unknown }).issues;
        if (Array.isArray(causeIssues)) {
          return causeIssues;
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

function normalizePath(path: unknown): Array<string | number> {
  if (!Array.isArray(path)) return [];

  const normalized: Array<string | number> = [];

  for (let i = 0; i < path.length; i++) {
    const segment = path[i];
    let value: unknown = segment;

    if (segment && typeof segment === 'object' && 'key' in segment) {
      value = (segment as { key?: unknown }).key;
    }

    if (typeof value === 'string' || typeof value === 'number') {
      normalized.push(value);
    } else if (typeof value === 'symbol') {
      normalized.push(String(value));
    } else if (value !== undefined && value !== null) {
      normalized.push(String(value));
    }
  }

  return normalized;
}

export function normalizeValidationIssues(
  issues: readonly unknown[],
  includeRawIssues: boolean
): NormalizedValidationIssue[] {
  const normalized: NormalizedValidationIssue[] = [];

  for (let i = 0; i < issues.length; i++) {
    const issue = issues[i];
    const maybeIssue = issue && typeof issue === 'object' ? (issue as Record<string, unknown>) : undefined;
    const normalizedIssue: NormalizedValidationIssue = {
      message:
        typeof maybeIssue?.message === 'string' && maybeIssue.message.length > 0 ? maybeIssue.message : 'Invalid value',
      path: normalizePath(maybeIssue?.path),
    };

    if (typeof maybeIssue?.code === 'string') {
      normalizedIssue.code = maybeIssue.code;
    }

    if (includeRawIssues) {
      normalizedIssue.raw = issue;
    }

    normalized.push(normalizedIssue);
  }

  return normalized;
}

export function createValidationErrorPayload(target: 'input' | 'output', issues: NormalizedValidationIssue[]) {
  return {
    error: true,
    message: 'Validation failed',
    statusCode: 422,
    source: 'validation',
    target,
    issues,
    timestamp: new Date().toISOString(),
  };
}
