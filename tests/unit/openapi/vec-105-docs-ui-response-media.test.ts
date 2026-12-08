// VEC-105 (audit OAS-9): the docs UI showed response schemas only for `application/json`, so a route
// with `responseContentType: 'application/problem+json'` (or `text/csv`, ...) showed "No schema fields"
// although its document has a schema. Documented contract (docs/openapi.md): `/docs` shows a Response
// Schemas section for an endpoint's output schemas, using the first media type that has a schema, with
// JSON preferred. The docs UI renders client-side, so this is a unit test of its renderer.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { renderResponseSchemasHtml } from '../../../src/openapi/ui/lib';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

const objectWith = (field: string) => ({ type: 'object', properties: { [field]: { type: 'string' } } });
const render = (content: Record<string, unknown>) =>
  renderResponseSchemasHtml({ 200: { description: 'OK', content } }, {});

describe('docs UI response schemas for every media type', () => {
  const MEDIA_TYPES = [
    'application/json',
    'application/problem+json',
    'application/vnd.api+json',
    'application/merge-patch+json',
    'text/csv',
    'text/plain',
    'text/html',
    'application/xml',
    'application/octet-stream',
    'image/png',
    '*/*',
  ];

  // @behaviour OAS-057 OAS-069
  test.each(MEDIA_TYPES)('a schema under %s is rendered', (mediaType) => {
    const html = render({ [mediaType]: { schema: objectWith('shownField') } });
    expect(html).toContain('Response Schemas');
    expect(html).toContain('shownField');
    expect(html).not.toContain('No schema fields');
  });

  // @behaviour OAS-057 OAS-069
  test('any media type key with a schema is rendered (property)', () => {
    const token = fc.stringMatching(/^[a-z][a-z0-9.+-]{0,15}$/);
    fc.assert(
      fc.property(token, token, (type, subtype) => {
        const html = render({ [`${type}/${subtype}`]: { schema: objectWith('shownField') } });
        expect(html).toContain('shownField');
      }),
      { numRuns }
    );
  });

  // @behaviour OAS-069
  test.each([
    [{ 'text/plain': objectWith('plainField'), 'application/json': objectWith('jsonField') }, 'jsonField'],
    [{ 'text/csv': objectWith('csvField'), 'application/problem+json': objectWith('jsonField') }, 'jsonField'],
    [{ 'application/xml': objectWith('xmlField'), 'application/vnd.api+json': objectWith('jsonField') }, 'jsonField'],
    [{ 'text/csv': objectWith('csvField'), 'text/plain': objectWith('plainField') }, 'csvField'],
  ])('JSON is preferred, otherwise the first media type: %j shows %s', (schemas, shown) => {
    const content = Object.fromEntries(Object.entries(schemas).map(([type, schema]) => [type, { schema }]));
    const html = render(content);
    for (const field of ['plainField', 'jsonField', 'csvField', 'xmlField']) {
      expect({ field, shown: html.includes(field) }).toEqual({ field, shown: field === shown });
    }
  });

  // @behaviour OAS-069
  test('media types without a schema are skipped, JSON included', () => {
    const html = render({
      'application/json': {},
      'application/problem+json': { example: { a: 1 } },
      'text/csv': { schema: objectWith('csvField') },
    });
    expect(html).toContain('csvField');
  });

  // @behaviour OAS-057 OAS-069
  test('a response without any schema keeps its description and says so', () => {
    const html = render({ 'text/csv': {}, 'application/json': { example: {} } });
    expect(html).toContain('OK');
    expect(html).toContain('No schema fields');
  });
});
