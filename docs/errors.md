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

A `Response` can be sent only once, so create a new one for each request, as each `APIError.*()` call does, rather than keeping one in a variable to return or throw again. A `GET` request to a route that returns or throws a `Response` object it already sent is answered with a plain-text `500 Internal Server Error`, and a `Response body already used` server error is logged; that 500 gets only the CORS headers that don't depend on the request, such as `Access-Control-Allow-Origin: *` from `cors: true`, and none for a list of origins.

## GraphQL Error Mapping

Inside `vector-framework/graphql` resolvers, thrown `APIError.*` responses and `VectorError` instances (`vector-framework/errors`) are mapped automatically to GraphQL errors with `extensions.code` (and `extensions.http.status` for `APIError.*`), stripped stack traces, and production 5xx masking. See [GraphQL Error Mapping](./graphql.md#error-mapping-and-production-security-checklist).
