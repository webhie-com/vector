import { describe, expect, it } from 'bun:test';
import {
  buildCurl,
  buildHttpAuthHeaderValue,
  buildRequiredBodyPrefill,
  buildSchemaChildren,
  buildSchemaExtra,
  encodeBasicCredentials,
  escapeHtml,
  escapeHtmlAttribute,
  escapeJsonForInlineScript,
  findOperationByHash,
  getRefName,
  getSchemaTypeLabel,
  groupOperationParameters,
  hasMeaningfulRequestBodySchema,
  highlightJson,
  MAX_SCHEMA_DEPTH,
  mergeDeclaredHeaderParameters,
  parseOpHash,
  renderMarkdown,
  renderRequestBodySchemaHtml,
  renderResponseSchemasHtml,
  renderSchemaFieldNode,
  resolveLinkHref,
  resolvePath,
  resolveSchemaRef,
  resolveSchemaRefWithMeta,
  type SchemaObject,
  schemaDefaultValue,
  shellQuote,
} from '../../../src/openapi/ui/lib';

const BASE_URL = 'http://localhost/docs';

describe('renderMarkdown link allowlist & inline formatting (OAPI-08, VEC-81)', () => {
  const dangerous: Array<[string, string]> = [
    ['control char prefix', '[click](\u0001javascript:alert(1))'],
    ['tab inside scheme', '[click](java\tscript:alert(1))'],
    ['mixed case scheme', '[click](JaVaScRiPt:alert(1))'],
    ['data URL', '[click](data:text/html,<script>alert(1)</script>)'],
    ['vbscript', '[click](vbscript:msgbox(1))'],
    ['leading space', '[click]( javascript:alert(1))'],
    ['newline inside scheme', '[click](java\nscript:alert(1))'],
  ];

  for (const [label, markdown] of dangerous) {
    it(`renders "${label}" as text without an <a> tag`, () => {
      const html = renderMarkdown(markdown, BASE_URL);
      expect(html).not.toContain('<a ');
      expect(html).not.toContain('href');
    });
  }

  it('keeps http/https links with normalized hrefs', () => {
    const html = renderMarkdown('[docs](https://example.com/a?b=1)', BASE_URL);
    expect(html).toContain('<a href="https://example.com/a?b=1"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('drops a link whose URL cannot be parsed instead of passing the raw text through', () => {
    expect(resolveLinkHref('http://[::1', BASE_URL)).toBeNull();
    const html = renderMarkdown('[click](http://[::1)', BASE_URL);
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href');
  });

  it('does not double-escape ampersands in link query strings', () => {
    const html = renderMarkdown('[docs](https://example.com?a=1&b=2&c=3)', BASE_URL);
    expect(html).toContain('href="https://example.com/?a=1&amp;b=2&amp;c=3"');
    expect(html).not.toContain('&amp;amp;');
  });

  it('preserves asterisks inside link URLs without applying italic formatting', () => {
    const html = renderMarkdown('[x](https://example.com/*a*/*b*)', BASE_URL);
    expect(html).toContain('href="https://example.com/*a*/*b*"');
    expect(html).not.toContain('<em>');
  });

  it('preserves inline code spans untouched by bold, italic, and link formatting', () => {
    const mul = renderMarkdown('`a * b * c`', BASE_URL);
    expect(mul).toContain('>a * b * c</code>');
    expect(mul).not.toContain('<em>');

    const boldCode = renderMarkdown('`**bold**`', BASE_URL);
    expect(boldCode).toContain('>**bold**</code>');
    expect(boldCode).not.toContain('<strong>');

    const linkCode = renderMarkdown('`[x](https://example.com)`', BASE_URL);
    expect(linkCode).toContain('>[x](https://example.com)</code>');
    expect(linkCode).not.toContain('<a ');
  });

  it('renders bold, italic, inline code, and formatted link labels together safely', () => {
    const html = renderMarkdown(
      '**bold `a * b` text** and *italic* and [**docs** `v2`](https://example.com?a=1&b=2)',
      BASE_URL
    );
    expect(html).toContain('<strong>bold <code');
    expect(html).toContain('>a * b</code> text</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('href="https://example.com/?a=1&amp;b=2"');
    expect(html).toContain('><strong>docs</strong> <code');
  });

  it('escapes raw HTML XSS payloads and ignores literal placeholder lookalikes', () => {
    const xss = renderMarkdown('<img src=x onerror=alert(1)> and [<img onerror=1>](https://example.com)', BASE_URL);
    expect(xss).not.toContain('<img');
    expect(xss).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(xss).toContain('&lt;img onerror=1&gt;');

    const collision = renderMarkdown('literal <VEC_MD_0> and `code`', BASE_URL);
    expect(collision).toContain('literal &lt;VEC_MD_0&gt; and <code');
    expect(collision).toContain('>code</code>');
  });

  it('keeps mailto links', () => {
    const html = renderMarkdown('[mail](mailto:dev@example.com)', BASE_URL);
    expect(html).toContain('<a href="mailto:dev@example.com"');
  });

  it('resolves relative links against the page URL (http/https)', () => {
    const html = renderMarkdown('[health](/health)', BASE_URL);
    expect(html).toContain('<a href="http://localhost/health"');
  });

  it('rejects protocol-relative and unknown schemes and empty values', () => {
    expect(resolveLinkHref('//evil.example.com', BASE_URL)).toBe('http://evil.example.com/');
    expect(resolveLinkHref('ftp://example.com', BASE_URL)).toBeNull();
    expect(resolveLinkHref('not a url', BASE_URL)).toBe('http://localhost/not%20a%20url');
    expect(renderMarkdown('', BASE_URL)).toBe('');
    expect(renderMarkdown(null, BASE_URL)).toBe('');
  });
});

describe('highlightJson (VEC-81)', () => {
  it('highlights keys, strings, numbers, booleans, and null accurately', () => {
    const input = '{"name": "Ada", "count": -42.5e+2, "ok": true, "off": false, "empty": null}';
    const html = highlightJson(input);

    expect(html).toContain('<span class="json-key">&quot;name&quot;:</span>');
    expect(html).toContain('<span class="json-string">&quot;Ada&quot;</span>');
    expect(html).toContain('<span class="json-key">&quot;count&quot;:</span>');
    expect(html).toContain('<span class="json-number">-42.5e+2</span>');
    expect(html).toContain('<span class="json-boolean">true</span>');
    expect(html).toContain('<span class="json-boolean">false</span>');
    expect(html).toContain('<span class="json-null">null</span>');
  });

  it('escapes apostrophes, ampersands, and HTML inside strings without corrupting entities or inner keywords', () => {
    const input = '{"msg": "it\'s true & <script>42</script>"}';
    const html = highlightJson(input);

    expect(html).toContain('<span class="json-key">&quot;msg&quot;:</span>');
    expect(html).toContain(
      '<span class="json-string">&quot;it&#39;s true &amp; &lt;script&gt;42&lt;/script&gt;&quot;</span>'
    );
    expect(html).not.toContain('&#<span');
    expect(html).not.toContain('json-boolean');
    expect(html).not.toContain('json-number');
    expect(html).not.toContain('<script>');
  });

  it('distinguishes escaped quotes, colons in values, and keys with whitespace before colon', () => {
    const input = '{"k" : "a:b\\"c\\\\d"}';
    const html = highlightJson(input);

    expect(html).toContain('<span class="json-key">&quot;k&quot; :</span>');
    expect(html).toContain('<span class="json-string">&quot;a:b\\&quot;c\\\\d&quot;</span>');
  });

  it('escapes unmatched HTML characters outside JSON tokens', () => {
    const html = highlightJson('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(');
    expect(html).toContain(')&gt;');
  });
});

describe('escapeHtml quoting (OAPI-08)', () => {
  it('escapes double and single quotes in text', () => {
    expect(escapeHtml('say "hi" and \'bye\' <b>')).toBe('say &quot;hi&quot; and &#39;bye&#39; &lt;b&gt;');
    expect(escapeHtmlAttribute('a"b\'c&d')).toBe('a&quot;b&#39;c&amp;d');
  });

  it('escapes JSON safely for inline script embedding', () => {
    const escaped = escapeJsonForInlineScript({ html: '</script>\u2028\u2029' });
    expect(escaped).not.toContain('</script>');
    expect(escaped).toContain('\\u003c/script>');
    expect(escaped).toContain('\\u2028');
    expect(escaped).toContain('\\u2029');
  });
});

describe('HTTP auth helpers (VEC-81)', () => {
  it('encodes ASCII Basic credentials identically to RFC 7617', () => {
    expect(encodeBasicCredentials('Aladdin', 'open sesame')).toBe('QWxhZGRpbjpvcGVuIHNlc2FtZQ==');
  });

  it('UTF-8 encodes non-Latin1 Basic credentials without throwing InvalidCharacterError', () => {
    const encoded = encodeBasicCredentials('üser', 'pässwörd🔑日本語');
    const decodedBytes = Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0));
    const decoded = new TextDecoder().decode(decodedBytes);
    expect(decoded).toBe('üser:pässwörd🔑日本語');

    expect(buildHttpAuthHeaderValue('basic', { username: 'üser', password: 'pässwörd🔑日本語' })).toBe(
      `Basic ${encoded}`
    );
  });

  it('formats Digest auth headers with Digest scheme and preserves existing Digest prefix', () => {
    expect(buildHttpAuthHeaderValue('digest', { token: 'username="Mufasa", realm="test"' })).toBe(
      'Digest username="Mufasa", realm="test"'
    );
    expect(buildHttpAuthHeaderValue('digest', { token: 'Digest username="Mufasa", realm="test"' })).toBe(
      'Digest username="Mufasa", realm="test"'
    );
    expect(buildHttpAuthHeaderValue('digest', { token: '   ' })).toBeNull();
  });

  it('formats Bearer and fallback HTTP auth headers and returns null when empty', () => {
    expect(buildHttpAuthHeaderValue('bearer', { token: 'secret-tok' })).toBe('Bearer secret-tok');
    expect(buildHttpAuthHeaderValue('bearer', {})).toBeNull();
    expect(buildHttpAuthHeaderValue('basic', { username: 'only-user' })).toBeNull();
  });
});

describe('URL hash operation lookup (VEC-81)', () => {
  const ops = [
    { tag: 'users', method: 'GET', path: '/users/{id}', operation: { operationId: 'getUser' } },
    { tag: 'My Tag', method: 'POST', path: '/items/{id}', operation: {} },
  ];

  it('parses valid and percent-encoded hashes', () => {
    expect(parseOpHash('#/users/getUser')).toEqual({ tag: 'users', id: 'getUser' });
    expect(parseOpHash('#/My%20Tag/post_items_id')).toEqual({ tag: 'My Tag', id: 'post_items_id' });
    expect(findOperationByHash(ops, '#/users/getUser')).toBe(ops[0]!);
    expect(findOperationByHash(ops, '#/My%20Tag/post_items_id')).toBe(ops[1]!);
  });

  it('returns null instead of throwing URIError on malformed percent-encoding', () => {
    expect(parseOpHash('#/%E0%A4%A/foo')).toBeNull();
    expect(parseOpHash('#/users/%ZZ')).toBeNull();
    expect(findOperationByHash(ops, '#/%E0%A4%A/foo')).toBeNull();
    expect(parseOpHash('')).toBeNull();
    expect(parseOpHash('#/only-tag')).toBeNull();
  });
});

describe('operation parameter grouping & declared header pre-population (VEC-81)', () => {
  it('groups path, query, header, and cookie parameters', () => {
    const grouped = groupOperationParameters([
      { name: 'id', in: 'path' },
      { name: 'limit', in: 'query' },
      { name: 'X-Tenant', in: 'header' },
      { name: 'session_id', in: 'cookie' },
    ]);

    expect(grouped.path.map((p) => p.name)).toEqual(['id']);
    expect(grouped.query.map((p) => p.name)).toEqual(['limit']);
    expect(grouped.headers.map((p) => p.name)).toEqual(['X-Tenant']);
    expect(grouped.cookies.map((p) => p.name)).toEqual(['session_id']);
  });

  it('pre-populates declared header parameters without duplicating or losing user edits', () => {
    const schemas: Record<string, SchemaObject> = {
      VersionHeader: { type: 'string', default: '2026-01' },
    };
    const opAHeaders: SchemaObject[] = [
      { name: 'X-Request-Id', in: 'header', required: true, schema: { type: 'string' } },
      { name: 'X-Tenant', in: 'header', example: 'acme' },
      { name: 'X-Api-Version', in: 'header', schema: { $ref: '#/components/schemas/VersionHeader' } },
    ];

    // Replaces default blank placeholder row with declared headers.
    const initial = mergeDeclaredHeaderParameters([{ key: '', value: '' }], opAHeaders, schemas);
    expect(initial).toEqual([
      { key: 'X-Request-Id', value: '', autoPopulated: true },
      { key: 'X-Tenant', value: 'acme', autoPopulated: true },
      { key: 'X-Api-Version', value: '2026-01', autoPopulated: true },
    ]);

    // Case-insensitive user override is preserved without duplication.
    const withUserOverride = mergeDeclaredHeaderParameters(
      [
        { key: 'x-tenant', value: 'custom-tenant' },
        { key: 'X-Custom', value: 'keep-me' },
      ],
      opAHeaders,
      schemas
    );
    expect(withUserOverride).toEqual([
      { key: 'x-tenant', value: 'custom-tenant' },
      { key: 'X-Custom', value: 'keep-me' },
      { key: 'X-Request-Id', value: '', autoPopulated: true },
      { key: 'X-Api-Version', value: '2026-01', autoPopulated: true },
    ]);

    // Switching to an endpoint with no declared headers drops untouched auto-populated rows but keeps edited ones.
    const edited = initial.map((entry) =>
      entry.key === 'X-Request-Id' ? { ...entry, value: 'req-123', autoPopulated: false } : entry
    );
    const onOpB = mergeDeclaredHeaderParameters(edited, [], schemas);
    expect(onOpB).toEqual([{ key: 'X-Request-Id', value: 'req-123', autoPopulated: false }]);

    // Switching when only auto-populated rows exist returns a single blank row.
    const allAutoCleared = mergeDeclaredHeaderParameters(initial, [], schemas);
    expect(allAutoCleared).toEqual([{ key: '', value: '' }]);
  });
});

describe('schema $ref, cycle protection, CSP classes, constraints, and composition (VEC-81)', () => {
  it('breaks direct and mutual cyclic $ref recursion and renders a clean leaf indicator', () => {
    const schemas: Record<string, SchemaObject> = {
      Node: {
        type: 'object',
        required: ['id', 'next'],
        properties: {
          id: { type: 'string' },
          next: { $ref: '#/components/schemas/Node' },
          children: { type: 'array', items: { $ref: '#/components/schemas/Node' } },
        },
      },
      Person: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          department: { $ref: '#/components/schemas/Department' },
        },
      },
      Department: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          manager: { $ref: '#/components/schemas/Person' },
        },
      },
      SelfLoop: { $ref: '#/components/schemas/SelfLoop' },
    };

    const nodeHtml = renderRequestBodySchemaHtml({ $ref: '#/components/schemas/Node' }, schemas);
    expect(nodeHtml).toContain('id');
    expect(nodeHtml).toContain('next');
    expect(nodeHtml).toContain('recursive ($ref: Node)');
    expect(nodeHtml).not.toContain('style=');

    const mutualHtml = renderResponseSchemasHtml(
      {
        200: {
          description: 'OK',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Person' } } },
        },
      },
      schemas
    );
    expect(mutualHtml).toContain('department');
    expect(mutualHtml).toContain('manager');
    expect(mutualHtml).toContain('recursive ($ref: Person)');
    expect(mutualHtml).not.toContain('style=');

    expect(schemaDefaultValue({ $ref: '#/components/schemas/Node' }, schemas)).toEqual({
      id: '',
      next: null,
    });
    expect(hasMeaningfulRequestBodySchema({ $ref: '#/components/schemas/Node' }, schemas)).toBe(true);
    expect(hasMeaningfulRequestBodySchema({ $ref: '#/components/schemas/SelfLoop' }, schemas)).toBe(false);

    const selfLoopHtml = renderRequestBodySchemaHtml({ $ref: '#/components/schemas/SelfLoop' }, schemas);
    expect(selfLoopHtml).toContain('recursive ($ref: SelfLoop)');
  });

  it('expands sibling $ref reuse fully without false cycle detection and resolves chained $refs', () => {
    const schemas: Record<string, SchemaObject> = {
      Address: {
        type: 'object',
        properties: {
          street: { type: 'string' },
          city: { type: 'string' },
        },
      },
      AliasAddress: { $ref: '#/components/schemas/Address' },
    };

    const root: SchemaObject = {
      type: 'object',
      properties: {
        billing: { $ref: '#/components/schemas/Address' },
        shipping: { $ref: '#/components/schemas/AliasAddress' },
      },
    };

    const html = renderRequestBodySchemaHtml(root, schemas);
    expect(html.match(/street/g)?.length).toBeGreaterThanOrEqual(2);
    expect(html.match(/city/g)?.length).toBeGreaterThanOrEqual(2);
    expect(html).not.toContain('recursive ($ref:');
    expect(resolveSchemaRef({ $ref: '#/components/schemas/AliasAddress' }, schemas)).toEqual(schemas.Address!);
  });

  it('guards against deeply nested non-cyclic schemas exceeding MAX_SCHEMA_DEPTH and clamps indent classes', () => {
    let deep: SchemaObject = { type: 'string' };
    for (let i = 0; i < MAX_SCHEMA_DEPTH + 10; i += 1) {
      deep = { type: 'object', properties: { [`level${String(i)}`]: deep } };
    }

    const html = renderRequestBodySchemaHtml(deep);
    expect(html).toContain('param-depth-0');
    expect(html).toContain('param-depth-10');
    expect(html).not.toContain('param-depth-11');
    expect(html).not.toContain('style=');
  });

  it('escapes and type-checks numeric schema constraints to prevent XSS', () => {
    const hostile: SchemaObject = {
      type: 'string',
      format: '<script>alert(1)</script>',
      minimum: '<img src=x onerror=alert(1)>',
      maximum: 100,
      exclusiveMinimum: 0,
      exclusiveMaximum: Number.POSITIVE_INFINITY,
      minLength: '1"><svg/onload=alert(1)>',
      maxLength: 64,
      minItems: 'bad',
      maxItems: 10,
      pattern: '^[a-z]+<tag>$',
      enum: ['<ok>', 'safe'],
      uniqueItems: true,
    };

    const extra = buildSchemaExtra(hostile);
    expect(extra).not.toContain('<script>');
    expect(extra).not.toContain('<img');
    expect(extra).not.toContain('<svg');
    expect(extra).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(extra).toContain('max: 100');
    expect(extra).toContain('&gt;0');
    expect(extra).toContain('maxLen: 64');
    expect(extra).toContain('maxItems: 10');
    expect(extra).toContain('unique');
    expect(extra).toContain('/^[a-z]+&lt;tag&gt;$/');
    expect(extra).not.toContain('min: ');
    expect(extra).not.toContain('minLen:');
    expect(extra).not.toContain('minItems:');
  });

  it('resolves $ref request bodies and merges all allOf branches in defaults and field trees', () => {
    const schemas: Record<string, SchemaObject> = {
      Base: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string', example: 'u_1' },
          role: { type: 'string', default: 'member' },
        },
      },
      CreateUser: {
        allOf: [
          { $ref: '#/components/schemas/Base' },
          {
            type: 'object',
            required: ['email', 'role'],
            properties: {
              email: { type: 'string', format: 'email' },
              age: { type: 'integer', minimum: 0 },
            },
          },
        ],
      },
      EmptyObj: {
        type: 'object',
        properties: {},
      },
    };

    expect(hasMeaningfulRequestBodySchema({ $ref: '#/components/schemas/CreateUser' }, schemas)).toBe(true);
    expect(hasMeaningfulRequestBodySchema({ $ref: '#/components/schemas/EmptyObj' }, schemas)).toBe(false);

    expect(schemaDefaultValue({ $ref: '#/components/schemas/CreateUser' }, schemas)).toEqual({
      id: 'u_1',
      role: 'member',
      email: '',
    });
    expect(JSON.parse(buildRequiredBodyPrefill({ $ref: '#/components/schemas/CreateUser' }, schemas))).toEqual({
      id: 'u_1',
      role: 'member',
      email: '',
    });

    const children = buildSchemaChildren({ $ref: '#/components/schemas/CreateUser' }, schemas);
    expect(children.map((c) => [c.name, c.required])).toEqual([
      ['id', true],
      ['role', true],
      ['email', true],
      ['age', false],
    ]);

    const bodyHtml = renderRequestBodySchemaHtml({ $ref: '#/components/schemas/CreateUser' }, schemas);
    expect(bodyHtml).toContain('id');
    expect(bodyHtml).toContain('email');
    expect(bodyHtml).toContain('age');
    expect(bodyHtml).not.toContain('style=');
  });

  it('expands OAS 3.0 nullable allOf $ref and OAS 3.1 anyOf/oneOf schemas instead of empty fields', () => {
    const schemas: Record<string, SchemaObject> = {
      User: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
      Email: {
        type: 'string',
        format: 'email',
        maxLength: 255,
      },
      Cat: {
        type: 'object',
        properties: { meows: { type: 'boolean' } },
      },
      Dog: {
        type: 'object',
        properties: { barks: { type: 'boolean' } },
      },
      TreeNode: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          parent30: { allOf: [{ $ref: '#/components/schemas/TreeNode' }], nullable: true },
          parent31: { anyOf: [{ $ref: '#/components/schemas/TreeNode' }, { type: 'null' }] },
        },
      },
    };

    // OAS 3.0 nullable $ref wrapper
    const nullableUser30: SchemaObject = { allOf: [{ $ref: '#/components/schemas/User' }], nullable: true };
    expect(getSchemaTypeLabel(nullableUser30, schemas)).toBe('object | null');
    expect(buildSchemaChildren(nullableUser30, schemas).map((c) => c.name)).toEqual(['name']);
    expect(renderRequestBodySchemaHtml(nullableUser30, schemas)).toContain('name');

    // OAS 3.0 nullable primitive $ref preserves constraints
    const nullableEmail30: SchemaObject = { allOf: [{ $ref: '#/components/schemas/Email' }], nullable: true };
    expect(getSchemaTypeLabel(nullableEmail30, schemas)).toBe('string | null');
    expect(buildSchemaExtra(nullableEmail30, schemas)).toContain('email');
    expect(buildSchemaExtra(nullableEmail30, schemas)).toContain('maxLen: 255');

    // OAS 3.1 nullable $ref wrapper
    const nullableUser31: SchemaObject = { anyOf: [{ $ref: '#/components/schemas/User' }, { type: 'null' }] };
    expect(getSchemaTypeLabel(nullableUser31, schemas)).toBe('object | null');
    expect(buildSchemaChildren(nullableUser31, schemas).map((c) => c.name)).toEqual(['name']);
    expect(schemaDefaultValue(nullableUser31, schemas)).toEqual({ name: '' });

    // Multi-variant oneOf / anyOf renders variant branches
    const petUnion: SchemaObject = {
      oneOf: [{ $ref: '#/components/schemas/Cat' }, { $ref: '#/components/schemas/Dog' }],
    };
    const petHtml = renderResponseSchemasHtml(
      { 200: { description: 'Pet', content: { 'application/json': { schema: petUnion } } } },
      schemas
    );
    expect(petHtml).toContain('Cat');
    expect(petHtml).toContain('meows');
    expect(petHtml).toContain('Dog');
    expect(petHtml).toContain('barks');
    expect(petHtml).not.toContain('No schema fields');

    // Nullable recursive schemas (both OAS 3.0 and 3.1) terminate cleanly
    const treeHtml = renderRequestBodySchemaHtml({ $ref: '#/components/schemas/TreeNode' }, schemas);
    expect(treeHtml).toContain('parent30');
    expect(treeHtml).toContain('parent31');
    expect(treeHtml).toContain('recursive ($ref: TreeNode) | null');
  });

  it('handles ref name extraction, percent-encoded $ref names, and standalone field rendering', () => {
    expect(getRefName('#/components/schemas/OrderItem')).toBe('OrderItem');
    const schemas: Record<string, SchemaObject> = {
      'a/b~c': { type: 'object', properties: { ok: { type: 'boolean' } } },
    };
    const res = resolveSchemaRefWithMeta({ $ref: '#/components/schemas/a~1b~0c' }, schemas);
    expect(res.circularRef).toBeNull();
    expect(res.schema.type).toBe('object');

    const fieldHtml = renderSchemaFieldNode(
      { name: 'status', schema: { type: 'string', description: 'Current status' }, required: true },
      2,
      'order'
    );
    expect(fieldHtml).toContain('param-depth-2');
    expect(fieldHtml).toContain('data-param-tooltip-related="order.status"');
    expect(fieldHtml).toContain('data-param-tooltip-description="Current status"');
    expect(fieldHtml).not.toContain('style=');
  });
});

describe('buildCurl shell escaping (OAPI-12)', () => {
  const headers = { 'X-Test': 'a$(id)', Authorization: "it's a token" };

  it('single-quotes the method, URL and every header argument', () => {
    const curl = buildCurl('GET', headers, '', '/users?q=1', 'http://localhost:3000');
    expect(curl.startsWith("curl -X 'GET' 'http://localhost:3000/users?q=1'")).toBe(true);
    expect(curl).toContain("  -H 'X-Test: a$(id)'");
    expect(curl).toContain("  -H 'Authorization: it'\\''s a token'");
  });

  it('applies the quote-escape idiom to the request body too', () => {
    const curl = buildCurl('POST', {}, '{"note":"it\'s"}', '/users', 'http://localhost');
    expect(curl).toContain("-d '{\"note\":\"it'\\''s\"}'");
  });

  it('quotes lines with a trailing backslash continuation', () => {
    const curl = buildCurl('GET', { A: 'b' }, 'body', '/x', 'http://localhost');
    expect(curl).toBe("curl -X 'GET' 'http://localhost/x' \\\n  -H 'A: b' \\\n  -d 'body'");
  });

  it('shellQuote escapes embedded single quotes only', () => {
    expect(shellQuote('plain')).toBe("'plain'");
    expect(shellQuote("it's `whoami` $(id)")).toBe("'it'\\''s `whoami` $(id)'");
  });
});

describe('resolvePath (VEC-28 greedy passthrough)', () => {
  const params = [{ name: 'file' }];
  const greedyParams = [{ name: 'file', 'x-vector-greedy': true }];

  it('percent-encodes regular path parameters', () => {
    expect(resolvePath('/files/{file}', params, { file: 'a b/c' })).toBe('/files/a%20b%2Fc');
  });

  // @behaviour OAS-056
  it('keeps slashes for x-vector-greedy parameters', () => {
    expect(resolvePath('/files/{file}', greedyParams, { file: 'a b/c/d.txt' })).toBe('/files/a%20b/c/d.txt');
  });

  it('skips empty or missing values', () => {
    expect(resolvePath('/files/{file}', params, {})).toBe('/files/{file}');
    expect(resolvePath('/files/{file}', params, { file: '' })).toBe('/files/{file}');
  });
});
