import { APIError, createResponse } from '../http';
import { type DefaultVectorTypes, type RouteOptions, type VectorTypes } from '../types';
import { parseBody } from '../utils/request-input';
import {
  createValidationErrorPayload,
  extractThrownIssues,
  isStandardRouteSchema,
  normalizeValidationIssues,
  runStandardValidation,
} from '../utils/schema-validation';
import type { VectorRequestContext } from './context';
import type { RequestInputs } from './request-input';

export interface InputValidationResult {
  response: Response | null;
  requiresBody: boolean;
}

export function applyValidatedInput<TTypes extends VectorTypes = DefaultVectorTypes>(
  context: VectorRequestContext<TTypes>,
  validatedValue: unknown
): void {
  context.validatedInput = validatedValue;
}

/**
 * Extracts an issue's root path segment (its `key` for object segments) as a string, or
 * `null` when the issue carries no explicit path. Used to decide whether a body-less
 * early validation failed ONLY on non-body fields (definitive 422) or might involve the
 * body (parse the body and validate again).
 */
export function getIssueRootPath(issue: unknown): string | null {
  if (!issue || typeof issue !== 'object' || !('path' in (issue as Record<string, unknown>))) {
    return null;
  }

  const path = (issue as { path?: unknown }).path;
  if (!Array.isArray(path) || path.length === 0) {
    return null;
  }

  const segment = path[0];
  if (segment && typeof segment === 'object' && 'key' in (segment as Record<string, unknown>)) {
    const key = (segment as { key?: unknown }).key;
    return typeof key === 'string' || typeof key === 'number' ? String(key) : null;
  }
  return typeof segment === 'string' || typeof segment === 'number' ? String(segment) : null;
}

/**
 * The `422` for `schema.input` issues. Outside development, an issue about the whole input or its `headers`
 * or `cookies` gets a generic message: a validator may echo the failing value in its message (ArkType's
 * root-level `.narrow()` prints the whole input), and those values include `Authorization` and HttpOnly cookies.
 */
function validationFailure(issues: readonly unknown[], isDevelopmentMode: boolean, contentType?: string): Response {
  const normalized = normalizeValidationIssues(issues, isDevelopmentMode);
  if (!isDevelopmentMode) {
    for (const issue of normalized) {
      if (issue.path.length === 0 || issue.path[0] === 'headers' || issue.path[0] === 'cookies') {
        issue.message = 'Invalid value';
      }
    }
  }
  return createResponse(422, createValidationErrorPayload('input', normalized), contentType);
}

export function shouldDeferBodyValidation<TTypes extends VectorTypes = DefaultVectorTypes>(
  issues: readonly unknown[],
  context: VectorRequestContext<TTypes>,
  validationOptions?: { includeBody?: boolean; allowBodyDeferral?: boolean }
): boolean {
  if (!(validationOptions?.allowBodyDeferral === true && validationOptions?.includeBody === false)) {
    return false;
  }

  const request = context.request as unknown as Request;
  const mayHaveRequestBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
  if (!mayHaveRequestBody) {
    return false;
  }

  // Success without body is not final: an optional `body` schema must not skip body reading.
  // A failure is an early reject only when EVERY issue names an explicit non-body root path.
  if (issues.length === 0) {
    return true;
  }

  return issues.some((issue) => {
    const rootPath = getIssueRootPath(issue);
    return rootPath === null || rootPath === 'body';
  });
}

export async function buildInputValidationPayload<TTypes extends VectorTypes = DefaultVectorTypes>(
  context: VectorRequestContext<TTypes>,
  options: RouteOptions<TTypes>,
  requestInputs: RequestInputs,
  validationOptions?: { includeBody?: boolean }
): Promise<Record<string, unknown>> {
  const request = context.request;
  const includeBody = validationOptions?.includeBody !== false;
  let body = includeBody && context.hasContent ? context.content : undefined;

  if (includeBody && options.rawRequest && request.method !== 'GET' && request.method !== 'HEAD') {
    try {
      // Read raw body from a clone so handlers/checkpoint forwarding can still consume the original stream.
      body = await parseBody((request as unknown as Request).clone() as unknown as Request, {
        mode: 'raw',
        bodyLimit: options.bodyLimit,
        responseContentType: options.responseContentType,
      });
    } catch (error) {
      if (error instanceof Response) {
        throw error;
      }
      body = null;
    }
  }

  let headers: Record<string, string> | undefined;
  return {
    params: requestInputs.params,
    query: requestInputs.query,
    // VEC-16: lazy, memoized getter declared in the object literal (fixed shape; no
    // post-construction `Object.defineProperty` hidden-class transition): a schema
    // without `headers` never copies the request headers.
    get headers(): Record<string, string> {
      if (headers === undefined) {
        headers = Object.fromEntries(request.headers.entries());
      }
      return headers;
    },
    cookies: requestInputs.cookies,
    body,
  };
}

export async function validateInputSchema<TTypes extends VectorTypes = DefaultVectorTypes>(
  context: VectorRequestContext<TTypes>,
  options: RouteOptions<TTypes>,
  requestInputs: RequestInputs,
  isDevelopmentMode: boolean,
  validationOptions?: { includeBody?: boolean; allowBodyDeferral?: boolean }
): Promise<InputValidationResult> {
  const inputSchema = options.schema?.input;

  if (!inputSchema) {
    return { response: null, requiresBody: false };
  }

  if (options.validate === false) {
    return { response: null, requiresBody: false };
  }

  if (!isStandardRouteSchema(inputSchema)) {
    return {
      response: APIError.internalServerError('Invalid route schema configuration', options.responseContentType),
      requiresBody: false,
    };
  }

  const payload = await buildInputValidationPayload(context, options, requestInputs, {
    includeBody: validationOptions?.includeBody,
  });

  try {
    const validation = await runStandardValidation(inputSchema, payload);
    if (validation.success === false) {
      if (shouldDeferBodyValidation(validation.issues, context, validationOptions)) {
        return { response: null, requiresBody: true };
      }

      return {
        response: validationFailure(validation.issues, isDevelopmentMode, options.responseContentType),
        requiresBody: false,
      };
    }

    applyValidatedInput(context, validation.value);
    // Success without body is not final for streaming requests: an optional `body`
    // schema must not skip body reading and full validation.
    return { response: null, requiresBody: shouldDeferBodyValidation([], context, validationOptions) };
  } catch (error) {
    const thrownIssues = extractThrownIssues(error);
    if (thrownIssues) {
      if (shouldDeferBodyValidation(thrownIssues, context, validationOptions)) {
        return { response: null, requiresBody: true };
      }

      return {
        response: validationFailure(thrownIssues, isDevelopmentMode, options.responseContentType),
        requiresBody: false,
      };
    }

    console.error('Route validation error:', error);
    return {
      response: APIError.internalServerError(
        isDevelopmentMode ? (error instanceof Error ? error.message : 'Validation failed') : 'Internal Server Error',
        options.responseContentType
      ),
      requiresBody: false,
    };
  }
}
