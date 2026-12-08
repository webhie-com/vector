import { describe, expect, it } from 'bun:test';
import { resolveOpenAPIDocsJs } from '../../../src/openapi/assets';

class FakeClassList {
  private set = new Set<string>();
  add(...tokens: string[]) {
    for (const token of tokens) this.set.add(token);
  }
  remove(...tokens: string[]) {
    for (const token of tokens) this.set.delete(token);
  }
  toggle(token: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) {
      this.set.add(token);
      return true;
    }
    this.set.delete(token);
    return false;
  }
  contains(token: string) {
    return this.set.has(token);
  }
}

class FakeElement {
  tagName: string;
  id = '';
  type = '';
  value = '';
  placeholder = '';
  autocomplete = '';
  spellcheck = true;
  className = '';
  textContent = '';
  private _innerHTML = '';
  href = '';
  checked = false;
  disabled = false;
  offsetWidth = 0;
  scrollTop = 0;
  scrollLeft = 0;
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  style: Record<string, unknown> = {
    setProperty: () => {},
  };
  classList = new FakeClassList();
  children: FakeElement[] = [];
  listeners = new Map<string, Array<(event: any) => any>>();
  onclick: ((event: any) => any) | null = null;

  constructor(tagName: string, id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val: string) {
    this._innerHTML = val;
    if (val === '') {
      this.children = [];
    } else if (val.includes('<h3') && val.includes('<ul')) {
      this.children = [new FakeElement('h3'), new FakeElement('ul')];
    }
  }

  appendChild(child: FakeElement) {
    this.children.push(child);
    return child;
  }

  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }

  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }

  addEventListener(type: string, handler: (event: any) => any) {
    const existing = this.listeners.get(type) ?? [];
    existing.push(handler);
    this.listeners.set(type, existing);
  }

  async trigger(type: string, event: any = {}) {
    const payload = { preventDefault: () => {}, target: this, currentTarget: this, ...event };
    if (type === 'click' && this.onclick) {
      await this.onclick(payload);
    }
    for (const handler of this.listeners.get(type) ?? []) {
      await handler(payload);
    }
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const tag = selector.toUpperCase();
    const results: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.tagName === tag) {
          results.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return results;
  }
}

class FakeStorage {
  data = new Map<string, string>();
  throwOnGet = false;

  getItem(key: string): string | null {
    if (this.throwOnGet) throw new Error('SecurityError: storage blocked');
    return this.data.has(key) ? (this.data.get(key) as string) : null;
  }

  setItem(key: string, value: string) {
    this.data.set(key, String(value));
  }

  removeItem(key: string) {
    this.data.delete(key);
  }
}

function findAllInputs(root: FakeElement): FakeElement[] {
  return root.querySelectorAll('input');
}

function findAllLinks(root: FakeElement): FakeElement[] {
  return root.querySelectorAll('a');
}

async function runDocsBundle(options: {
  spec: Record<string, unknown>;
  hash?: string;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  localStorage?: FakeStorage;
  sessionStorage?: FakeStorage;
}) {
  const jsText = resolveOpenAPIDocsJs(['./nonexistent/docs.js']);
  if (typeof jsText !== 'string') {
    throw new Error('Expected bundled docs.js string from source');
  }

  const elements = new Map<string, FakeElement>();
  const elementIds = [
    'tag-title',
    'tag-description',
    'sidebar-nav',
    'endpoint-card',
    'endpoint-method',
    'endpoint-title',
    'endpoint-path',
    'deprecated-banner',
    'params-column',
    'request-body-section',
    'body-input',
    'body-highlight',
    'expand-body-btn',
    'result',
    'curl-code',
    'request-param-inputs',
    'header-inputs',
    'auth-fields',
    'auth-toggle',
    'auth-chevron',
    'send-btn',
    'send-btn-spinner',
    'send-btn-label',
    'param-value-tooltip',
    'param-tooltip-line',
    'param-tooltip-description',
  ];
  for (const id of elementIds) {
    elements.set(id, new FakeElement('div', id));
  }

  const cookieWrites: string[] = [];
  const docElement = new FakeElement('html');
  const bodyElement = new FakeElement('body');
  const currentScript = new FakeElement('script');
  currentScript.dataset.specUrl = '/docs/openapi.json';

  const fakeDocument = {
    currentScript,
    documentElement: docElement,
    body: bodyElement,
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => {
      const node = new FakeElement('#text');
      node.textContent = text;
      return node;
    },
    addEventListener: () => {},
    get cookie() {
      return cookieWrites.join('; ');
    },
    set cookie(val: string) {
      cookieWrites.push(val);
    },
  };

  const fakeLocation = {
    hash: options.hash ?? '',
    href: `http://localhost/docs${options.hash ?? ''}`,
    origin: 'http://localhost',
    pathname: '/docs',
    search: '',
  };

  const fakeWindow = {
    location: fakeLocation,
    innerWidth: 1280,
    innerHeight: 900,
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: () => {},
    setTimeout: (fn: () => void) => {
      fn();
      return 1;
    },
    clearTimeout: () => {},
  };

  const fakeHistory = {
    pushState: (_state: unknown, _title: string, url: string) => {
      fakeLocation.hash = url;
    },
    replaceState: (_state: unknown, _title: string, url: string) => {
      fakeLocation.hash = url;
    },
  };

  const localStorage = options.localStorage ?? new FakeStorage();
  const sessionStorage = options.sessionStorage ?? new FakeStorage();
  const requests: Array<{ url: string; init?: RequestInit }> = [];

  const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === '/docs/openapi.json') {
      return new Response(JSON.stringify(options.spec), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    requests.push({ url, init });
    if (options.fetchImpl) {
      return options.fetchImpl(url, init);
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const g = globalThis as Record<string, unknown>;
  const saved = {
    document: g.document,
    window: g.window,
    history: g.history,
    localStorage: g.localStorage,
    sessionStorage: g.sessionStorage,
    fetch: g.fetch,
  };

  g.document = fakeDocument;
  g.window = fakeWindow;
  g.history = fakeHistory;
  g.localStorage = localStorage;
  g.sessionStorage = sessionStorage;
  g.fetch = fakeFetch;

  const restore = () => {
    g.document = saved.document;
    g.window = saved.window;
    g.history = saved.history;
    g.localStorage = saved.localStorage;
    g.sessionStorage = saved.sessionStorage;
    g.fetch = saved.fetch;
  };

  try {
    // Execute the bundled source-mode docs.js as a classic browser script!
    const run = new Function(jsText);
    run();
    // Flush microtasks so async main() completes fetch -> boot().
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { elements, cookieWrites, requests, localStorage, sessionStorage, restore };
  } catch (error) {
    restore();
    throw error;
  }
}

describe('OpenAPI docs client runtime behavior (VEC-81)', () => {
  it('survives malformed URL hash, renders cookie params, pre-populates headers, masks secret inputs, and handles storage errors', async () => {
    const sessionStorage = new FakeStorage();
    const spec = {
      openapi: '3.1.0',
      info: { title: 'Test API', version: '1.0.0' },
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer' },
          apiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-Api-Key' },
          oauthAuth: { type: 'oauth2', flows: {} },
          oidcAuth: { type: 'openIdConnect', openIdConnectUrl: 'https://example.com/.well-known' },
          digestAuth: { type: 'http', scheme: 'digest' },
          basicAuth: { type: 'http', scheme: 'basic' },
        },
        schemas: {
          Node: {
            type: 'object',
            required: ['id'],
            properties: {
              id: { type: 'string' },
              next: { $ref: '#/components/schemas/Node' },
            },
          },
        },
      },
      paths: {
        '/nodes': {
          post: {
            operationId: 'createNode',
            tags: ['nodes'],
            parameters: [
              { name: 'X-Trace-Id', in: 'header', required: true, example: 'trace-1', schema: { type: 'string' } },
              { name: 'sid', in: 'cookie', required: false, schema: { type: 'string' } },
            ],
            requestBody: {
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Node' },
                },
              },
            },
            responses: {
              200: {
                description: 'Created node',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } },
              },
            },
          },
        },
      },
    };

    const env = await runDocsBundle({
      spec,
      hash: '#/%E0%A4%A/foo',
      sessionStorage,
    });

    try {
      // Boot completed despite malformed URL hash.
      expect(env.elements.get('endpoint-title')?.textContent).toBe('CreateNode');

      // Cookie Parameters section rendered & cyclic $ref rendered safely without inline style="".
      const paramsHtml = env.elements.get('params-column')?.innerHTML ?? '';
      expect(paramsHtml).toContain('Cookie Parameters');
      expect(paramsHtml).toContain('sid');
      expect(paramsHtml).toContain('Header Parameters');
      expect(paramsHtml).toContain('X-Trace-Id');
      expect(paramsHtml).toContain('recursive ($ref: Node)');
      expect(paramsHtml).not.toContain('style=');

      // $ref request body is NOT hidden and prefilled!
      expect(env.elements.get('request-body-section')?.classList.contains('hidden')).toBe(false);
      expect(env.elements.get('body-input')?.value).toContain('"id"');

      // Declared header parameter pre-populated into Try-It header inputs.
      const headerInputs = findAllInputs(env.elements.get('header-inputs')!);
      expect(headerInputs.length).toBeGreaterThanOrEqual(2);
      expect(headerInputs[0]?.value).toBe('X-Trace-Id');
      expect(headerInputs[1]?.value).toBe('trace-1');

      // Secret inputs are masked with type="password", autocomplete="off", spellcheck=false.
      const authInputs = findAllInputs(env.elements.get('auth-fields')!).filter((inp) => inp.type !== 'checkbox');
      const byPlaceholder = new Map(authInputs.map((inp) => [inp.placeholder, inp]));
      expect(byPlaceholder.get('Bearer token…')?.type).toBe('password');
      expect(byPlaceholder.get('X-Api-Key (header)')?.type).toBe('password');
      expect(byPlaceholder.get('OAuth2 access token…')?.type).toBe('password');
      expect(byPlaceholder.get('OpenID Connect token…')?.type).toBe('password');
      expect(byPlaceholder.get('Digest token…')?.type).toBe('password');
      expect(byPlaceholder.get('Password')?.type).toBe('password');
      expect(byPlaceholder.get('Username')?.type).toBe('text');
      for (const inp of authInputs) {
        expect(inp.autocomplete).toBe('off');
        expect(inp.spellcheck).toBe(false);
      }

      // Toggling "Remember on this device" does not throw when previousStorage.getItem throws!
      sessionStorage.throwOnGet = true;
      const rememberCheckbox = findAllInputs(env.elements.get('auth-fields')!).find((inp) => inp.type === 'checkbox');
      expect(rememberCheckbox).toBeDefined();
      rememberCheckbox!.checked = true;
      await expect(rememberCheckbox!.trigger('change')).resolves.toBeUndefined();
    } finally {
      env.restore();
    }
  });

  it('guards in-flight send-btn against switching selected operation and clears targetOp cookies', async () => {
    let resolveInFlight!: (response: Response) => void;
    const inFlight = new Promise<Response>((resolve) => {
      resolveInFlight = resolve;
    });

    const spec = {
      openapi: '3.1.0',
      info: { title: 'Race API', version: '1.0.0' },
      components: {
        securitySchemes: {
          cookieA: { type: 'apiKey', in: 'cookie', name: 'cookie_a' },
          cookieB: { type: 'apiKey', in: 'cookie', name: 'cookie_b' },
        },
      },
      paths: {
        '/op-a': {
          get: {
            operationId: 'opA',
            summary: 'Op A',
            tags: ['ops'],
            security: [{ cookieA: [] }],
            responses: { 200: { description: 'OK' } },
          },
        },
        '/op-b': {
          get: {
            operationId: 'opB',
            summary: 'Op B',
            tags: ['ops'],
            security: [{ cookieB: [] }],
            responses: { 200: { description: 'OK' } },
          },
        },
      },
    };

    const sessionStorage = new FakeStorage();
    sessionStorage.setItem(
      'vector-docs-auth-v1',
      JSON.stringify({
        cookieA: { value: 'secret-a' },
        cookieB: { value: 'secret-b' },
      })
    );

    const env = await runDocsBundle({
      spec,
      sessionStorage,
      fetchImpl: () => inFlight,
    });

    try {
      expect(env.elements.get('endpoint-title')?.textContent).toBe('Op A');

      // Start request for Op A (do not await yet).
      const sendPromise = env.elements.get('send-btn')!.trigger('click');
      await new Promise((resolve) => setTimeout(resolve, 5));

      // Verify cookie_a was applied for Op A.
      expect(env.cookieWrites.some((c) => c.startsWith('cookie_a=secret-a;'))).toBe(true);

      // Switch to Op B while Op A's request is still in flight!
      const sidebarLinks = findAllLinks(env.elements.get('sidebar-nav')!);
      const opBLink = sidebarLinks.find((link) => link.querySelectorAll('span').some((s) => s.textContent === 'Op B'));
      expect(opBLink).toBeDefined();
      await opBLink!.trigger('click');
      expect(env.elements.get('endpoint-title')?.textContent).toBe('Op B');
      expect(env.elements.get('result')?.dataset.body).toBe('');

      // Now resolve Op A's slow response.
      resolveInFlight(
        new Response(JSON.stringify({ from: 'op-a' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
      await sendPromise;

      // Op A's stale response MUST NOT overwrite Op B's response panel!
      expect(env.elements.get('result')?.dataset.body).toBe('');
      expect(env.elements.get('result')?.innerHTML).not.toContain('op-a');

      // Op A's temporary cookie MUST be cleared (NOT Op B's)!
      expect(env.cookieWrites.some((c) => c.startsWith('cookie_a=; path=/; Max-Age=0;'))).toBe(true);
      expect(env.cookieWrites.some((c) => c.startsWith('cookie_b=;'))).toBe(false);
    } finally {
      env.restore();
    }
  });

  it('emits Digest Authorization header, UTF-8 Basic Authorization header, and masks Default Auth token input', async () => {
    const digestSpec = {
      openapi: '3.1.0',
      info: { title: 'Auth API', version: '1.0.0' },
      components: {
        securitySchemes: {
          digestAuth: { type: 'http', scheme: 'digest' },
          basicAuth: { type: 'http', scheme: 'basic' },
        },
      },
      paths: {
        '/digest': {
          get: {
            operationId: 'getDigest',
            summary: 'Digest Endpoint',
            tags: ['auth'],
            security: [{ digestAuth: [] }],
            responses: { 200: { description: 'OK' } },
          },
        },
        '/basic': {
          get: {
            operationId: 'getBasic',
            summary: 'Basic Endpoint',
            tags: ['auth'],
            security: [{ basicAuth: [] }],
            responses: { 200: { description: 'OK' } },
          },
        },
      },
    };

    const sessionStorage = new FakeStorage();
    sessionStorage.setItem(
      'vector-docs-auth-v1',
      JSON.stringify({
        digestAuth: { token: 'username="Mufasa", realm="test"' },
        basicAuth: { username: 'üser', password: 'pässwörd🔑' },
      })
    );

    const env = await runDocsBundle({ spec: digestSpec, sessionStorage });
    try {
      expect(env.elements.get('curl-code')?.textContent).toContain(
        'Authorization: Digest username="Mufasa", realm="test"'
      );
      expect(env.elements.get('curl-code')?.textContent).not.toContain('Authorization: Bearer');

      // Switch to Basic endpoint and check UTF-8 Basic auth header.
      const sidebarLinks = findAllLinks(env.elements.get('sidebar-nav')!);
      const basicLink = sidebarLinks.find((link) =>
        link.querySelectorAll('span').some((s) => s.textContent === 'Basic Endpoint')
      );
      expect(basicLink).toBeDefined();
      await basicLink!.trigger('click');

      const expectedBytes = new TextEncoder().encode('üser:pässwörd🔑');
      const expectedB64 = btoa(String.fromCharCode(...expectedBytes));
      expect(env.elements.get('curl-code')?.textContent).toContain(`Authorization: Basic ${expectedB64}`);
    } finally {
      env.restore();
    }

    // Default Auth (no securitySchemes) also renders masked password input.
    const noSchemesEnv = await runDocsBundle({
      spec: {
        openapi: '3.1.0',
        info: { title: 'Default Auth API', version: '1.0.0' },
        paths: {
          '/ping': {
            get: { operationId: 'ping', tags: ['default'], responses: { 200: { description: 'OK' } } },
          },
        },
      },
    });
    try {
      const authInputs = findAllInputs(noSchemesEnv.elements.get('auth-fields')!).filter(
        (inp) => inp.type !== 'checkbox'
      );
      expect(authInputs.length).toBe(1);
      expect(authInputs[0]?.type).toBe('password');
      expect(authInputs[0]?.autocomplete).toBe('off');
      expect(authInputs[0]?.spellcheck).toBe(false);
    } finally {
      noSchemesEnv.restore();
    }
  });

  it('applies dark theme before spec fetch completes, toggles sidebar active class in-place, and validates JSON without JSON.stringify (VEC-84)', async () => {
    const jsText = resolveOpenAPIDocsJs(['./nonexistent/docs.js']) as string;
    const elements = new Map<string, FakeElement>();
    for (const id of [
      'tag-title',
      'tag-description',
      'sidebar-nav',
      'endpoint-card',
      'endpoint-method',
      'endpoint-title',
      'endpoint-path',
      'deprecated-banner',
      'params-column',
      'request-body-section',
      'body-input',
      'body-highlight',
      'expand-body-btn',
      'result',
      'curl-code',
      'request-param-inputs',
      'header-inputs',
      'auth-fields',
      'auth-toggle',
      'auth-chevron',
      'send-btn',
      'send-btn-spinner',
      'send-btn-label',
      'param-value-tooltip',
      'param-tooltip-line',
      'param-tooltip-description',
    ]) {
      elements.set(id, new FakeElement('div', id));
    }

    const docElement = new FakeElement('html');
    const bodyElement = new FakeElement('body');
    const currentScript = new FakeElement('script');
    currentScript.dataset.specUrl = '/docs/openapi.json';

    const localStorage = new FakeStorage();
    localStorage.setItem('theme', 'dark');
    const sessionStorage = new FakeStorage();

    let resolveSpecFetch!: (res: Response) => void;
    const pendingSpecFetch = new Promise<Response>((resolve) => {
      resolveSpecFetch = resolve;
    });

    const rafCallbacks: Array<() => void> = [];
    const windowListeners = new Map<string, Array<(e?: any) => void>>();

    const g = globalThis as Record<string, unknown>;
    const saved = {
      document: g.document,
      window: g.window,
      history: g.history,
      localStorage: g.localStorage,
      sessionStorage: g.sessionStorage,
      fetch: g.fetch,
    };

    g.document = {
      currentScript,
      documentElement: docElement,
      body: bodyElement,
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
      createTextNode: (text: string) => {
        const node = new FakeElement('#text');
        node.textContent = text;
        return node;
      },
      addEventListener: () => {},
      cookie: '',
    };
    g.window = {
      location: { hash: '', href: 'http://localhost/docs', origin: 'http://localhost', pathname: '/docs', search: '' },
      innerWidth: 1280,
      innerHeight: 900,
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      addEventListener: (type: string, handler: (e?: any) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(handler);
        windowListeners.set(type, list);
      },
      requestAnimationFrame: (cb: () => void) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      },
      cancelAnimationFrame: () => {},
      setTimeout: (fn: () => void) => {
        fn();
        return 1;
      },
      clearTimeout: () => {},
    };
    g.history = { pushState: () => {}, replaceState: () => {} };
    g.localStorage = localStorage;
    g.sessionStorage = sessionStorage;
    g.fetch = () => pendingSpecFetch;

    try {
      new Function(jsText)();

      // Theme must be applied synchronously BEFORE the spec fetch resolves (zero light-mode FOUC).
      expect(docElement.classList.contains('dark')).toBe(true);

      resolveSpecFetch(
        new Response(
          JSON.stringify({
            openapi: '3.1.0',
            info: { title: 'UI Perf API', version: '1.0.0' },
            paths: {
              '/first': {
                post: {
                  operationId: 'firstOp',
                  summary: 'First',
                  tags: ['demo'],
                  requestBody: {
                    content: {
                      'application/json': { schema: { type: 'object', properties: { a: { type: 'string' } } } },
                    },
                  },
                  responses: { 200: { description: 'OK' } },
                },
              },
              '/second': {
                get: {
                  operationId: 'secondOp',
                  summary: 'Second',
                  tags: ['demo'],
                  responses: { 200: { description: 'OK' } },
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Clicking a sidebar route must reuse the existing <a> DOM nodes and only toggle active classes.
      const nav = elements.get('sidebar-nav')!;
      const linksBefore = findAllLinks(nav);
      expect(linksBefore.length).toBe(2);
      const firstLink = linksBefore[0]!;
      const secondLink = linksBefore[1]!;
      expect(firstLink.className).toContain('font-medium');
      expect(secondLink.className).not.toContain('font-medium');

      await secondLink.trigger('click');

      const linksAfter = findAllLinks(nav);
      expect(linksAfter[0]).toBe(firstLink);
      expect(linksAfter[1]).toBe(secondLink);
      expect(firstLink.className).not.toContain('font-medium');
      expect(secondLink.className).toContain('font-medium');

      // Typing in body-input validates JSON without calling JSON.stringify.
      await firstLink.trigger('click');
      const bodyInput = elements.get('body-input')!;
      bodyInput.value = '{"a":"hello"}';
      const origStringify = JSON.stringify;
      let stringifyCalls = 0;
      JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
        stringifyCalls += 1;
        return origStringify(...args);
      }) as typeof JSON.stringify;
      try {
        await bodyInput.trigger('input');
        expect(stringifyCalls).toBe(0);
      } finally {
        JSON.stringify = origStringify;
      }

      // Scroll listener uses rAF throttling (verify listener is registered and rAF-aware in bundle).
      expect((windowListeners.get('scroll') ?? []).length).toBe(1);
      expect(jsText).toContain('requestAnimationFrame');
    } finally {
      g.document = saved.document;
      g.window = saved.window;
      g.history = saved.history;
      g.localStorage = saved.localStorage;
      g.sessionStorage = saved.sessionStorage;
      g.fetch = saved.fetch;
    }
  });

  // Runs the real docs bundle: auth inputs follow the selected operation's security, and
  // deprecated operations are marked in the sidebar and on the endpoint panel.
  const mixedSpec = {
    openapi: '3.1.0',
    info: { title: 'Mixed API', version: '1.0.0' },
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer' },
        basic: { type: 'http', scheme: 'basic' },
        key: { type: 'apiKey', in: 'header', name: 'x-api-key' },
      },
    },
    paths: {
      '/a': {
        get: {
          operationId: 'a',
          summary: 'Op A',
          tags: ['t'],
          security: [{ bearer: [] }],
          responses: { 200: { description: 'OK' } },
        },
      },
      '/b': {
        get: {
          operationId: 'b',
          summary: 'Op B',
          tags: ['t'],
          deprecated: true,
          security: [{ basic: [] }, { key: [] }],
          responses: { 200: { description: 'OK' } },
        },
      },
    },
  };
  const linkFor = (env: Awaited<ReturnType<typeof runDocsBundle>>, summary: string) =>
    findAllLinks(env.elements.get('sidebar-nav')!).find((link) =>
      link.querySelectorAll('span').some((span) => span.textContent === summary)
    );
  const authInputs = (env: Awaited<ReturnType<typeof runDocsBundle>>) =>
    findAllInputs(env.elements.get('auth-fields')!)
      .filter((input) => input.type !== 'checkbox')
      .map((input) => `${input.type}:${input.placeholder}`);

  // @behaviour OAS-058
  it("shows the auth inputs of the selected operation's security schemes", async () => {
    const env = await runDocsBundle({ spec: mixedSpec });
    try {
      expect(env.elements.get('endpoint-path')?.textContent).toBe('/a');
      expect(authInputs(env)).toEqual(['password:Bearer token…']);
      await linkFor(env, 'Op B')!.trigger('click');
      expect(env.elements.get('endpoint-path')?.textContent).toBe('/b');
      expect(authInputs(env)).toEqual(['text:Username', 'password:Password', 'password:x-api-key (header)']);
      await linkFor(env, 'Op A')!.trigger('click');
      expect(authInputs(env)).toEqual(['password:Bearer token…']);
    } finally {
      env.restore();
    }
  });

  // @behaviour OAS-059
  it('marks deprecated operations in the sidebar and with the endpoint banner', async () => {
    const env = await runDocsBundle({ spec: mixedSpec });
    try {
      const badges = (summary: string) =>
        linkFor(env, summary)!
          .querySelectorAll('span')
          .filter((span) => span.textContent === 'deprecated');
      expect(badges('Op A')).toHaveLength(0);
      expect(badges('Op B')).toHaveLength(1);
      expect(env.elements.get('deprecated-banner')?.classList.contains('hidden')).toBe(true);
      await linkFor(env, 'Op B')!.trigger('click');
      expect(env.elements.get('deprecated-banner')?.classList.contains('hidden')).toBe(false);
      await linkFor(env, 'Op A')!.trigger('click');
      expect(env.elements.get('deprecated-banner')?.classList.contains('hidden')).toBe(true);
    } finally {
      env.restore();
    }
  });
});
