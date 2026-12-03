import { describe, expect, it } from 'bun:test';
import {
  buildCurl,
  escapeHtml,
  escapeHtmlAttribute,
  renderMarkdown,
  resolveLinkHref,
  resolvePath,
  shellQuote,
} from '../../../src/openapi/ui/lib';

const BASE_URL = 'http://localhost/docs';

describe('renderMarkdown link allowlist (OAPI-08)', () => {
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

  it('keeps mailto links', () => {
    const html = renderMarkdown('[mail](mailto:dev@example.com)', BASE_URL);
    expect(html).toContain('<a href="mailto:dev@example.com"');
  });

  it('resolves relative links against the page URL (http/https)', () => {
    const html = renderMarkdown('[health](/health)', BASE_URL);
    expect(html).toContain('<a href="http://localhost/health"');
  });

  it('rejects protocol-relative and unknown schemes', () => {
    expect(resolveLinkHref('//evil.example.com', BASE_URL)).toBe('http://evil.example.com/');
    expect(resolveLinkHref('ftp://example.com', BASE_URL)).toBeNull();
    expect(resolveLinkHref('not a url', BASE_URL)).toBe('http://localhost/not%20a%20url');
  });
});

describe('escapeHtml quoting (OAPI-08)', () => {
  it('escapes double and single quotes in text', () => {
    expect(escapeHtml('say "hi" and \'bye\' <b>')).toBe('say &quot;hi&quot; and &#39;bye&#39; &lt;b&gt;');
    expect(escapeHtmlAttribute('a"b\'c&d')).toBe('a&quot;b&#39;c&amp;d');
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

  it('keeps slashes for x-vector-greedy parameters', () => {
    expect(resolvePath('/files/{file}', greedyParams, { file: 'a b/c/d.txt' })).toBe('/files/a%20b/c/d.txt');
  });

  it('skips empty or missing values', () => {
    expect(resolvePath('/files/{file}', params, {})).toBe('/files/{file}');
    expect(resolvePath('/files/{file}', params, { file: '' })).toBe('/files/{file}');
  });
});
