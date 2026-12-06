import { expectTypeOf } from 'expect-type';
import {
  APIError,
  type CreateResponseOptions,
  createResponse,
  type ResponseCookie,
  type ResponseCookieInput,
  type ResponseCookiePriority,
  type ResponseCookieSameSite,
  type ResponseHeadersInit,
} from '../../src/index';

// createResponse(): data optional, string content-type overload
{
  expectTypeOf(createResponse(204)).toEqualTypeOf<Response>();
  expectTypeOf(createResponse(200, { ok: true })).toEqualTypeOf<Response>();
  expectTypeOf(createResponse(200, 'hello', 'text/plain')).toEqualTypeOf<Response>();
}

// createResponse(): options overload (contentType/headers/cookies/statusText)
{
  const sameSite: ResponseCookieSameSite = 'Strict';
  const priority: ResponseCookiePriority = 'High';
  const headers: ResponseHeadersInit = { 'x-request-id': '1' };
  const cookie: ResponseCookie = { name: 'session', value: 'abc', sameSite, priority };
  const options: CreateResponseOptions = {
    contentType: 'application/json',
    headers,
    cookies: ['raw=1', cookie],
    statusText: 'Created',
  };

  expectTypeOf(createResponse(201, { id: 1 }, options)).toEqualTypeOf<Response>();
  expectTypeOf(options.cookies).toEqualTypeOf<ResponseCookieInput[] | undefined>();
  expectTypeOf(options.headers).toEqualTypeOf<ResponseHeadersInit | undefined>();
}

// APIError helpers return Response for every status family
{
  expectTypeOf(APIError.badRequest()).toEqualTypeOf<Response>();
  expectTypeOf(APIError.notFound('missing', 'text/plain')).toEqualTypeOf<Response>();
  expectTypeOf(APIError.internalServerError()).toEqualTypeOf<Response>();
  expectTypeOf(APIError.custom(499, 'closed')).toEqualTypeOf<Response>();
}

// @ts-expect-error — `statuscode` is not a CreateResponseOptions property
createResponse(200, { ok: true }, { statuscode: 500 });
