# Error Reference

Use `APIError` helpers to return consistent error responses.

## Error Payload

```json
{
  "error": true,
  "message": "Error message",
  "statusCode": 400,
  "timestamp": "2026-01-01T00:00:00.000Z"
}
```

## Common Helpers

Omitting `msg` uses the standard HTTP reason phrase for that status code (for example `'Bad Request'`, `'Unauthorized'`, `'Not Found'`, `'Internal Server Error'`), and the aliases default to `'Invalid Argument'`, `'Rate Limit Exceeded'`, and `'Service Under Maintenance'`.

Client errors (4xx):

- `APIError.badRequest()`
- `APIError.unauthorized()`
- `APIError.forbidden()`
- `APIError.notFound()`
- `APIError.conflict()`
- `APIError.unprocessableEntity()`
- `APIError.tooManyRequests()`

Server errors (5xx):

- `APIError.internalServerError()`
- `APIError.notImplemented()`
- `APIError.badGateway()`
- `APIError.serviceUnavailable()`
- `APIError.gatewayTimeout()`

Aliases:

- `APIError.invalidArgument()` (422)
- `APIError.rateLimitExceeded()` (429)
- `APIError.maintenance()` (503)

Custom status:

- `APIError.custom(statusCode, message, contentType?)`

## Example

```ts
import { route, APIError } from "vector-framework";

export const createUser = route(
  { method: "POST", path: "/users", expose: true },
  async (ctx) => {
    const content = ctx.content as { email?: string } | undefined;
    if (!content?.email) {
      throw APIError.badRequest("Email is required");
    }

    if (!ctx.authUser) {
      throw APIError.unauthorized("Please login first");
    }

    return { ok: true };
  },
);
```

A `Response` can be sent only once, so create a new one for each request, as each `APIError.*()` call does, rather than keeping one in a variable to return or throw again. A route that returns or throws a `Response` whose body has already been used is answered with a `500` error response using the standard error payload (`"Internal Server Error"` outside development, the `Response body already used` message in development) and the request's full CORS headers, and the `Response body already used` error is logged; a `HEAD` request gets the same `500` status and headers (including `Content-Length`) without a body.

Thrown `Response` objects — including 5xx `APIError.*` helpers such as `APIError.internalServerError(...)` — are returned as-is without redaction. Throw `ServerError` (from `vector-framework/errors`) or a plain `Error` when you want automatic production 5xx redaction.

## Programmatic Error Mapping

`mapErrorToResponse(error, { development?, contentType? })` (exported from `vector-framework/errors`) maps any thrown value to the standard JSON-serialized error payload (`{ error: true, message, statusCode, timestamp }`). Passing `contentType` sets the response `Content-Type` header while keeping the JSON-serialized standard error body.

## GraphQL Error Mapping

Inside `vector-framework/graphql` resolvers, thrown `APIError.*` responses and `VectorError` instances (`vector-framework/errors`) are mapped automatically to GraphQL errors with `extensions.code` (and `extensions.http.status` for `APIError.*`), stripped stack traces, and production 5xx masking. See [GraphQL Error Mapping](./graphql.md#error-mapping-and-production-security-checklist).
