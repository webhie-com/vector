import { describe, expect, it } from 'bun:test';
import { APIError } from '../../../src/http';

const factories = [
  ['badRequest', 400],
  ['unauthorized', 401],
  ['paymentRequired', 402],
  ['forbidden', 403],
  ['notFound', 404],
  ['methodNotAllowed', 405],
  ['notAcceptable', 406],
  ['requestTimeout', 408],
  ['conflict', 409],
  ['gone', 410],
  ['lengthRequired', 411],
  ['preconditionFailed', 412],
  ['payloadTooLarge', 413],
  ['unsupportedMediaType', 415],
  ['rangeNotSatisfiable', 416],
  ['expectationFailed', 417],
  ['imATeapot', 418],
  ['misdirectedRequest', 421],
  ['unprocessableEntity', 422],
  ['locked', 423],
  ['failedDependency', 424],
  ['tooEarly', 425],
  ['upgradeRequired', 426],
  ['preconditionRequired', 428],
  ['tooManyRequests', 429],
  ['requestHeaderFieldsTooLarge', 431],
  ['unavailableForLegalReasons', 451],
  ['internalServerError', 500],
  ['notImplemented', 501],
  ['badGateway', 502],
  ['serviceUnavailable', 503],
  ['gatewayTimeout', 504],
  ['httpVersionNotSupported', 505],
  ['variantAlsoNegotiates', 506],
  ['insufficientStorage', 507],
  ['loopDetected', 508],
  ['notExtended', 510],
  ['networkAuthenticationRequired', 511],
  ['invalidArgument', 422],
  ['rateLimitExceeded', 429],
  ['maintenance', 503],
] as const;

describe('APIError factory coverage', () => {
  for (const [name, status] of factories) {
    it(`APIError.${name}() produces a ${status} response`, async () => {
      const response = (APIError as any)[name]();
      expect(response).toBeInstanceOf(Response);
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toContain('application/json');
      const body = await response.json();
      expect(body).toMatchObject({ error: true, statusCode: status });
      expect(typeof body.message).toBe('string');
      expect(body.message.length).toBeGreaterThan(0);
    });

    it(`APIError.${name}(msg, contentType) honors overrides`, async () => {
      const response = (APIError as any)[name]('custom msg', 'application/xml');
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toBe('application/xml');
    });
  }

  it('APIError.custom() builds an arbitrary status', async () => {
    const response = APIError.custom(499, 'client closed request');
    expect(response.status).toBe(499);
    const body = await response.json();
    expect(body).toMatchObject({ error: true, message: 'client closed request', statusCode: 499 });
  });
});
