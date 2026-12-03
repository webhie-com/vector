/**
 * Vector OpenAPI docs client (VEC-29).
 *
 * Extracted from the old `renderOpenAPIDocsHtml` template string so it is
 * type-checked by `tsc`, covered by lint, and testable. The page shell lives
 * in `docs.html`; pure helpers (`renderMarkdown`, `escapeHtml`, `buildCurl`,
 * `resolvePath`) live in `lib.ts` so unit tests can import them directly.
 *
 * The spec is NOT inlined in the HTML: the client `fetch`es the docs-filtered
 * document from the internal `${docs.path}/openapi.json` endpoint advertised
 * via `data-spec-url` on the boot `<script>` tag.
 */
import { buildCurl, escapeHtml, escapeHtmlAttribute, renderMarkdown, resolvePath } from './lib';

type Spec = Record<string, any>;

const scriptElement = document.currentScript as HTMLScriptElement | null;
const SPEC_URL =
  scriptElement && typeof scriptElement.dataset.specUrl === 'string' && scriptElement.dataset.specUrl
    ? scriptElement.dataset.specUrl
    : '/docs/openapi.json';

const AUTH_STATE_KEY = 'vector-docs-auth-v1';
const AUTH_SELECTION_KEY = 'vector-docs-auth-selection-v1';
const HEADERS_STATE_KEY = 'vector-docs-headers-v1';
const REMEMBER_KEY = 'vector-docs-remember-v1';
const LEGACY_STORAGE_KEYS = [AUTH_STATE_KEY, HEADERS_STATE_KEY, AUTH_SELECTION_KEY];

function getElement<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function readStoredFlag(): boolean {
  try {
    return localStorage.getItem(REMEMBER_KEY) === 'true';
  } catch {
    return false;
  }
}

function applyThemeFromStorage() {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem('theme');
  } catch {
    /* ignore */
  }
  if (stored === 'dark' || (stored === null && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
    document.documentElement.classList.add('dark');
  } else {
    document.documentElement.classList.remove('dark');
  }
}

async function main() {
  let spec: Spec;
  try {
    const response = await fetch(SPEC_URL, { credentials: 'same-origin' });
    if (!response.ok) {
      throw new Error(`HTTP ${String(response.status)}`);
    }
    spec = (await response.json()) as Spec;
  } catch (error) {
    const title = getElement('tag-title');
    const description = getElement('tag-description');
    if (title) title.textContent = 'Failed to load API spec';
    if (description) description.textContent = String(error);
    return;
  }
  boot(spec);
}

function boot(spec: Spec) {
  const methodBadgeDefault = 'bg-black/5 text-light-text/80 dark:bg-white/10 dark:text-dark-text/80';
  const methodBadge: Record<string, string> = {
    GET: 'bg-brand-soft text-brand-deep dark:bg-brand/20 dark:text-brand',
    POST: 'bg-brand-soft text-brand-deep dark:bg-brand/20 dark:text-brand',
    PUT: 'bg-brand-soft text-brand-deep dark:bg-brand/20 dark:text-brand',
    PATCH: 'bg-brand-soft text-brand-deep dark:bg-brand/20 dark:text-brand',
    DELETE: 'bg-brand-soft text-brand-deep dark:bg-brand/20 dark:text-brand',
  };

  function getOperations() {
    const httpMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

    const humanizePath = (path: string) =>
      path.replace(/^\/+/, '').replace(/[{}]/g, '').replace(/[/_]+/g, ' ').trim() || 'root';

    const toTitleCase = (value: string) =>
      value.replace(/\w\S*/g, (word) => word.charAt(0).toUpperCase() + word.slice(1));

    const getDisplayName = (op: Spec, method: string, path: string) => {
      if (typeof op.summary === 'string' && op.summary.trim()) {
        return op.summary.trim();
      }

      if (typeof op.operationId === 'string' && op.operationId.trim()) {
        const withoutPrefix = op.operationId.replace(new RegExp(`^${method}_+`, 'i'), '');
        const readable = withoutPrefix.replace(/_+/g, ' ').trim();
        if (readable) return toTitleCase(readable);
      }

      return toTitleCase(humanizePath(path));
    };

    const ops: Array<{ path: string; method: string; operation: Spec; tag: string; name: string }> = [];
    const paths: Record<string, Spec> = spec.paths || {};
    for (const path of Object.keys(paths)) {
      const methods = paths[path] || {};
      for (const method of Object.keys(methods)) {
        if (!httpMethods.has(method)) continue;
        const op = methods[method] as Spec;
        ops.push({
          path,
          method: method.toUpperCase(),
          operation: op,
          tag: (op.tags && op.tags[0]) || 'default',
          name: getDisplayName(op, method, path),
        });
      }
    }
    return ops;
  }

  // Credentials default to session storage and are only promoted to
  // localStorage when the operator opts in via "Remember on this device".
  // Pre-VEC-29 localStorage copies are cleared on load (OAPI-12).
  let rememberOnThisDevice = readStoredFlag();
  if (!rememberOnThisDevice) {
    for (const key of LEGACY_STORAGE_KEYS) {
      try {
        localStorage.removeItem(key);
      } catch {
        /* ignore */
      }
    }
  }

  function stateStorage(): Storage {
    return rememberOnThisDevice ? localStorage : sessionStorage;
  }

  function loadSavedHeaders(): Array<{ key: string; value: string }> {
    try {
      const raw = stateStorage().getItem(HEADERS_STATE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      /* ignore */
    }
    return [{ key: '', value: '' }];
  }

  function saveHeaders() {
    try {
      stateStorage().setItem(HEADERS_STATE_KEY, JSON.stringify(requestHeaders));
    } catch {
      /* ignore */
    }
  }

  function loadAuthState(): Spec {
    try {
      const raw = stateStorage().getItem(AUTH_STATE_KEY);
      if (raw) return JSON.parse(raw);
    } catch {
      /* ignore */
    }
    return {};
  }

  function saveAuthState() {
    try {
      stateStorage().setItem(AUTH_STATE_KEY, JSON.stringify(authState));
    } catch {
      /* ignore */
    }
  }

  function loadAuthSelectionState(): Spec {
    try {
      const raw = stateStorage().getItem(AUTH_SELECTION_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch {
      /* ignore */
    }
    return {};
  }

  function saveAuthSelectionState() {
    try {
      stateStorage().setItem(AUTH_SELECTION_KEY, JSON.stringify(authSelectionState));
    } catch {
      /* ignore */
    }
  }

  function setRememberOnThisDevice(next: boolean) {
    if (rememberOnThisDevice === next) return;
    const previousStorage = stateStorage();
    rememberOnThisDevice = next;
    try {
      localStorage.setItem(REMEMBER_KEY, next ? 'true' : 'false');
    } catch {
      /* ignore */
    }
    // Move the session-scoped state across stores exactly once and clear the
    // other store so credentials never linger in both places.
    const nextStorage = stateStorage();
    for (const key of LEGACY_STORAGE_KEYS) {
      const raw = previousStorage.getItem(key);
      try {
        previousStorage.removeItem(key);
      } catch {
        /* ignore */
      }
      if (raw !== null) {
        try {
          nextStorage.setItem(key, raw);
        } catch {
          /* ignore */
        }
      }
    }
  }

  const authSchemes: Record<string, Spec> = (spec.components && spec.components.securitySchemes) || {};
  const authState: Spec = loadAuthState();
  const authSelectionState: Spec = loadAuthSelectionState();

  const operations = getOperations();
  let selected: ReturnType<typeof getOperations>[number] | null = operations[0] || null;
  const operationParamValues = new Map<string, Record<string, string>>();
  const operationBodyDrafts = new Map<string, string>();
  const authAutoPreferenceByOperation: Record<string, string> = {};
  const requestHeaders = loadSavedHeaders();
  let expandModalMode: 'body' | 'response' | null = null;
  let isMobileSidebarOpen = false;
  let sidebarSearchQuery = '';
  const paramTooltipRoot = getElement('param-value-tooltip');
  const paramTooltipLine = getElement('param-tooltip-line');
  const paramTooltipDescription = getElement('param-tooltip-description');
  let activeParamTooltipTrigger: HTMLElement | null = null;
  let paramTooltipHideTimer: number | null = null;

  function setMobileSidebarOpen(open: boolean) {
    const sidebar = getElement('docs-sidebar');
    const backdrop = getElement('mobile-backdrop');
    const openBtn = getElement('sidebar-open');
    if (!sidebar || !backdrop || !openBtn) return;

    isMobileSidebarOpen = open;
    sidebar.classList.toggle('-translate-x-full', !open);
    backdrop.classList.toggle('opacity-0', !open);
    backdrop.classList.toggle('pointer-events-none', !open);
    openBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    document.body.classList.toggle('overflow-hidden', open);
  }

  function getOperationKey(op: NonNullable<typeof selected>) {
    return `${op.method} ${op.path}`;
  }

  function getOpHash(op: NonNullable<typeof selected>) {
    const tag = op.tag || 'default';
    const id =
      op.operation && op.operation.operationId
        ? op.operation.operationId
        : `${op.method.toLowerCase()}_${op.path.split('/').filter(Boolean).join('_').replace(/[{}]/g, '')}`;
    return `#/${encodeURIComponent(tag)}/${encodeURIComponent(id)}`;
  }

  function findOpByHash(hash: string) {
    if (!hash || hash.length <= 1) return null;
    const parts = hash.slice(1).split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const hashTag = decodeURIComponent(parts[0] as string);
    const hashId = decodeURIComponent(parts[1] as string);
    return (
      operations.find(function (op) {
        if (op.tag !== hashTag) return false;
        const id =
          op.operation && op.operation.operationId
            ? op.operation.operationId
            : `${op.method.toLowerCase()}_${op.path.split('/').filter(Boolean).join('_').replace(/[{}]/g, '')}`;
        return id === hashId;
      }) || null
    );
  }

  function getOperationParameterGroups(op: NonNullable<typeof selected>) {
    const params =
      op && op.operation && Array.isArray(op.operation.parameters) ? (op.operation.parameters as Spec[]) : [];

    return {
      all: params,
      path: params.filter((p) => p.in === 'path'),
      query: params.filter((p) => p.in === 'query'),
      headers: params.filter((p) => p.in === 'header'),
    };
  }

  function getParameterValues(op: NonNullable<typeof selected>) {
    const key = getOperationKey(op);
    if (!operationParamValues.has(key)) {
      operationParamValues.set(key, {});
    }
    return operationParamValues.get(key) as Record<string, string>;
  }

  function getBodyDraft(op: NonNullable<typeof selected>) {
    const key = getOperationKey(op);
    return operationBodyDrafts.get(key);
  }

  function setBodyDraft(op: NonNullable<typeof selected>, bodyValue: string) {
    const key = getOperationKey(op);
    operationBodyDrafts.set(key, bodyValue);
  }

  function buildRequestPath(
    op: NonNullable<typeof selected>,
    pathParams: Spec[],
    queryParams: Spec[],
    values: Record<string, string>,
    extraQuery: Record<string, string>
  ) {
    const resolvedPath = resolvePath(op.path, pathParams, values);
    const query = new URLSearchParams();

    for (const param of queryParams) {
      const rawValue = values[param.name];
      if (rawValue === undefined || rawValue === null || rawValue === '') {
        continue;
      }
      query.append(param.name, String(rawValue));
    }

    if (extraQuery) {
      for (const key of Object.keys(extraQuery)) {
        const val = extraQuery[key];
        if (val) query.set(key, String(val));
      }
    }

    const queryString = query.toString();
    return queryString ? `${resolvedPath}?${queryString}` : resolvedPath;
  }

  function schemaDefaultValue(schema: Spec | undefined | null): any {
    if (!schema || typeof schema !== 'object') return null;
    if (schema.default !== undefined) return schema.default;
    if (schema.example !== undefined) return schema.example;
    if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      return schemaDefaultValue(schema.oneOf[0]);
    }
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      return schemaDefaultValue(schema.anyOf[0]);
    }
    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      return schemaDefaultValue(schema.allOf[0]);
    }

    switch (schema.type) {
      case 'string':
        return '';
      case 'number':
      case 'integer':
        return 0;
      case 'boolean':
        return false;
      case 'array':
        return [];
      case 'object': {
        const required = Array.isArray(schema.required) ? schema.required : [];
        const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
        const obj: Record<string, unknown> = {};
        for (const fieldName of required) {
          obj[fieldName] = schemaDefaultValue(properties[fieldName]);
        }
        return obj;
      }
      default:
        return null;
    }
  }

  function buildRequiredBodyPrefill(schema: Spec | undefined | null): string {
    if (!schema || typeof schema !== 'object') return '';
    const prefillValue = schemaDefaultValue(schema);
    if (
      prefillValue &&
      typeof prefillValue === 'object' &&
      !Array.isArray(prefillValue) &&
      Object.keys(prefillValue).length === 0
    ) {
      return '';
    }
    try {
      return JSON.stringify(prefillValue, null, 2);
    } catch {
      return '';
    }
  }

  function hasMeaningfulRequestBodySchema(schema: Spec | undefined | null): boolean {
    if (!schema || typeof schema !== 'object') return false;
    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) return true;
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) return true;
    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) return true;
    if (schema.type && schema.type !== 'object') return true;
    if (schema.additionalProperties !== undefined) return true;
    if (Array.isArray(schema.required) && schema.required.length > 0) return true;
    if (schema.properties && typeof schema.properties === 'object') {
      return Object.keys(schema.properties).length > 0;
    }
    return false;
  }

  function renderSidebar() {
    const nav = getElement('sidebar-nav');
    if (!nav) return;
    const groups = new Map<
      string,
      Array<{ path: string; method: string; operation: Spec; tag: string; name: string }>
    >();
    const query = sidebarSearchQuery.trim().toLowerCase();
    const visibleOps = query
      ? operations.filter((op) => {
          const haystack = [op.name, op.path, op.method, op.tag].join(' ').toLowerCase();
          return haystack.includes(query);
        })
      : operations;

    for (const op of visibleOps) {
      const existing = groups.get(op.tag);
      if (existing) {
        existing.push(op);
      } else {
        groups.set(op.tag, [op]);
      }
    }
    nav.innerHTML = '';
    if (visibleOps.length === 0) {
      nav.innerHTML = '<p class="px-2 text-xs opacity-60">No routes match your search.</p>';
      return;
    }
    for (const [tag, ops] of groups.entries()) {
      ops.sort((a, b) => {
        const byName = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
        if (byName !== 0) return byName;

        const byPath = a.path.localeCompare(b.path, undefined, { sensitivity: 'base' });
        if (byPath !== 0) return byPath;

        return a.method.localeCompare(b.method, undefined, { sensitivity: 'base' });
      });

      const block = document.createElement('div');
      block.innerHTML =
        '<h3 class="px-2 mb-2 font-semibold text-xs uppercase tracking-wider opacity-50"></h3><ul class="space-y-0.5"></ul>';
      const heading = block.querySelector('h3');
      if (heading) heading.textContent = tag;
      const list = block.querySelector('ul');
      if (!list) continue;
      for (const op of ops) {
        const li = document.createElement('li');
        li.className = 'enter-stagger';
        li.style.setProperty('--stagger-delay', `${String(Math.min(list.children.length * 22, 180))}ms`);
        const a = document.createElement('a');
        a.href = '#';
        a.className =
          op === selected
            ? 'block px-2 py-1.5 rounded-md bg-brand-soft/70 dark:bg-brand/20 text-brand-deep dark:text-brand font-medium transition-colors'
            : 'block px-2 py-1.5 rounded-md hover:bg-black/5 dark:hover:bg-white/5 transition-colors';

        const row = document.createElement('span');
        row.className = 'flex items-center gap-2';

        const method = document.createElement('span');
        method.className = `px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold ${methodBadge[op.method] || methodBadgeDefault}`;
        method.textContent = op.method;

        const name = document.createElement('span');
        name.textContent = op.name;
        if (op.operation && op.operation.deprecated) {
          name.style.textDecoration = 'line-through';
          name.style.opacity = '0.5';
        }

        row.appendChild(method);
        row.appendChild(name);
        if (op.operation && op.operation.deprecated) {
          const badge = document.createElement('span');
          badge.className =
            'text-[9px] px-1 py-0.5 rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-500 font-semibold shrink-0';
          badge.textContent = 'deprecated';
          row.appendChild(badge);
        }
        a.appendChild(row);

        a.onclick = (e) => {
          e.preventDefault();
          selected = op;
          history.pushState(null, '', getOpHash(op));
          renderSidebar();
          renderEndpoint();
          if (window.innerWidth < 768) {
            setMobileSidebarOpen(false);
          }
        };
        li.appendChild(a);
        list.appendChild(li);
      }
      nav.appendChild(block);
    }
  }

  function hideParamTooltip() {
    if (!paramTooltipRoot) return;
    if (paramTooltipHideTimer) {
      window.clearTimeout(paramTooltipHideTimer);
      paramTooltipHideTimer = null;
    }
    paramTooltipRoot.classList.remove('is-visible');
    paramTooltipRoot.setAttribute('aria-hidden', 'true');
    if (activeParamTooltipTrigger) {
      activeParamTooltipTrigger.setAttribute('aria-expanded', 'false');
    }
    activeParamTooltipTrigger = null;
  }

  function scheduleParamTooltipHide() {
    if (paramTooltipHideTimer) {
      window.clearTimeout(paramTooltipHideTimer);
    }
    paramTooltipHideTimer = window.setTimeout(() => {
      hideParamTooltip();
    }, 95);
  }

  function positionParamTooltip(trigger: HTMLElement) {
    if (!paramTooltipRoot || !trigger) return;
    const viewportPadding = 8;
    const spacing = 10;
    const triggerRect = trigger.getBoundingClientRect();
    const tooltipRect = paramTooltipRoot.getBoundingClientRect();
    let left = triggerRect.left + triggerRect.width / 2 - tooltipRect.width / 2;
    left = Math.max(viewportPadding, Math.min(left, window.innerWidth - tooltipRect.width - viewportPadding));
    let top = triggerRect.top - tooltipRect.height - spacing;
    if (top < viewportPadding) {
      top = triggerRect.bottom + spacing;
    }
    if (top + tooltipRect.height > window.innerHeight - viewportPadding) {
      top = window.innerHeight - tooltipRect.height - viewportPadding;
    }
    paramTooltipRoot.style.left = `${String(Math.round(left))}px`;
    paramTooltipRoot.style.top = `${String(Math.round(top))}px`;
  }

  function showParamTooltip(trigger: HTMLElement) {
    if (!paramTooltipRoot || !paramTooltipLine || !paramTooltipDescription || !trigger) {
      return;
    }
    if (paramTooltipHideTimer) {
      window.clearTimeout(paramTooltipHideTimer);
      paramTooltipHideTimer = null;
    }
    const label = trigger.getAttribute('data-param-tooltip-label') || 'Value';
    const value = trigger.getAttribute('data-param-tooltip-value') || '';
    const related = trigger.getAttribute('data-param-tooltip-related') || '';
    const description = trigger.getAttribute('data-param-tooltip-description') || '';
    if (activeParamTooltipTrigger && activeParamTooltipTrigger !== trigger) {
      activeParamTooltipTrigger.setAttribute('aria-expanded', 'false');
    }
    activeParamTooltipTrigger = trigger;
    activeParamTooltipTrigger.setAttribute('aria-expanded', 'true');
    const pathLabel = related ? ` | path: ${related}` : '';
    paramTooltipLine.textContent = `${label}: ${value}${pathLabel}`;
    if (description.trim()) {
      paramTooltipDescription.textContent = description;
      paramTooltipDescription.classList.remove('hidden');
    } else {
      paramTooltipDescription.textContent = '';
      paramTooltipDescription.classList.add('hidden');
    }
    paramTooltipRoot.classList.add('is-visible');
    paramTooltipRoot.setAttribute('aria-hidden', 'false');
    positionParamTooltip(trigger);
  }

  function registerParamTooltipTargets(scope: HTMLElement) {
    const targets = scope.querySelectorAll('[data-param-tooltip-value]');
    for (const target of targets) {
      const element = target as HTMLElement;
      element.addEventListener('click', (event) => {
        event.preventDefault();
        if (
          activeParamTooltipTrigger === element &&
          paramTooltipRoot &&
          paramTooltipRoot.classList.contains('is-visible')
        ) {
          hideParamTooltip();
          return;
        }
        showParamTooltip(element);
      });
      element.addEventListener('mouseenter', () => {
        showParamTooltip(element);
      });
      element.addEventListener('mouseleave', (event) => {
        const related = event.relatedTarget as Node | null;
        if (paramTooltipRoot && related && paramTooltipRoot.contains(related)) return;
        scheduleParamTooltipHide();
      });
      element.addEventListener('focus', () => {
        showParamTooltip(element);
      });
      element.addEventListener('blur', (event) => {
        const related = event.relatedTarget as Node | null;
        if (paramTooltipRoot && related && paramTooltipRoot.contains(related)) return;
        scheduleParamTooltipHide();
      });
    }
  }

  function renderParamSection(title: string, params: Spec[]) {
    if (!params.length) return '';
    let rows = '';
    for (const p of params) {
      const schema = resolveSchemaRef(p.schema || {});
      const typeRaw = getSchemaTypeLabel(schema);
      const type = escapeHtml(typeRaw);
      const nameRaw = p.name || '';
      const name = escapeHtml(nameRaw);
      const tooltipName = escapeHtmlAttribute(nameRaw);
      const tooltipType = escapeHtmlAttribute(typeRaw);
      const tooltipDescription =
        typeof p.description === 'string' && p.description.trim()
          ? escapeHtmlAttribute(p.description.trim())
          : typeof schema.description === 'string' && schema.description.trim()
            ? escapeHtmlAttribute(schema.description.trim())
            : '';
      const desc =
        typeof p.description === 'string' && p.description.trim()
          ? `<p class="text-xs opacity-60 mt-0.5 leading-snug">${renderMarkdown(p.description.trim(), window.location.href)}</p>`
          : '';
      const extra = buildSchemaExtra(schema);
      rows += `<div class="param-row py-2 border-b border-light-border/50 dark:border-dark-border/50">
        <div class="param-row-head">
          <div class="param-row-main">
            <button type="button" class="param-tooltip-trigger param-name-trigger" data-param-tooltip-label="Parameter" data-param-tooltip-value="${tooltipName}" data-param-tooltip-description="${tooltipDescription}" aria-expanded="false">
              <code class="text-sm font-mono param-name-text">${name}</code>
            </button>
            <span class="text-xs text-brand shrink-0">${p.required ? 'required' : 'optional'}</span>
          </div>
          <button type="button" class="param-tooltip-trigger param-type-fade text-xs font-mono opacity-60" data-param-tooltip-label="Type" data-param-tooltip-value="${tooltipType}" data-param-tooltip-description="${tooltipDescription}" aria-expanded="false">
            ${type}
          </button>
        </div>
        ${desc}
        ${extra}
      </div>`;
    }
    return `<div><h3 class="text-sm font-semibold mb-3 flex items-center border-b border-light-border dark:border-dark-border pb-2">${escapeHtml(title)}</h3>${rows}</div>`;
  }

  function getSchemaTypeLabel(schema: Spec | undefined | null): string {
    const resolved = resolveSchemaRef(schema);
    if (!resolved || typeof resolved !== 'object') return 'unknown';
    if (Array.isArray(resolved.type)) return resolved.type.join(' | ');
    if (resolved.type) return String(resolved.type);
    if (resolved.properties) return 'object';
    if (resolved.items) return 'array';
    if (Array.isArray(resolved.oneOf)) return 'oneOf';
    if (Array.isArray(resolved.anyOf)) return 'anyOf';
    if (Array.isArray(resolved.allOf)) return 'allOf';
    return 'unknown';
  }

  function buildSchemaExtra(schema: Spec | undefined | null) {
    const resolved = resolveSchemaRef(schema);
    if (!resolved || typeof resolved !== 'object') return '';
    const chips: string[] = [];
    if (resolved.format) chips.push(escapeHtml(String(resolved.format)));
    if (Array.isArray(resolved.enum) && resolved.enum.length > 0) {
      const shown = resolved.enum.slice(0, 5).map(function (v: unknown) {
        return escapeHtml(JSON.stringify(v));
      });
      chips.push(`${shown.join(' | ')}${resolved.enum.length > 5 ? ' …' : ''}`);
    }
    if (resolved.minimum !== undefined) chips.push(`min: ${String(resolved.minimum)}`);
    if (resolved.maximum !== undefined) chips.push(`max: ${String(resolved.maximum)}`);
    if (typeof resolved.exclusiveMinimum === 'number') chips.push(`&gt;${String(resolved.exclusiveMinimum)}`);
    if (typeof resolved.exclusiveMaximum === 'number') chips.push(`&lt;${String(resolved.exclusiveMaximum)}`);
    if (resolved.minLength !== undefined) chips.push(`minLen: ${String(resolved.minLength)}`);
    if (resolved.maxLength !== undefined) chips.push(`maxLen: ${String(resolved.maxLength)}`);
    if (resolved.minItems !== undefined) chips.push(`minItems: ${String(resolved.minItems)}`);
    if (resolved.maxItems !== undefined) chips.push(`maxItems: ${String(resolved.maxItems)}`);
    if (resolved.uniqueItems) chips.push('unique');
    if (resolved.pattern) chips.push(`/${escapeHtml(String(resolved.pattern))}/`);
    if (!chips.length) return '';
    return `<div class="flex flex-wrap gap-1 mt-1.5">${chips
      .map(function (c) {
        return `<span class="text-[10px] px-1.5 py-0.5 rounded bg-black/5 dark:bg-white/5 font-mono opacity-80">${c}</span>`;
      })
      .join('')}</div>`;
  }

  function resolveSchemaRef(schema: Spec | undefined | null, visitedRefs?: Set<string>): Spec {
    if (!schema || typeof schema !== 'object') return (schema ?? {}) as Spec;
    const ref = typeof schema.$ref === 'string' ? schema.$ref : '';
    if (!ref || !ref.startsWith('#/components/schemas/')) {
      return schema;
    }

    const seen = visitedRefs || new Set<string>();
    if (seen.has(ref)) return schema;
    seen.add(ref);

    const parts = ref.split('/');
    const schemaName = parts[parts.length - 1] as string;
    const referenced = spec && spec.components && spec.components.schemas && spec.components.schemas[schemaName];
    if (!referenced || typeof referenced !== 'object') return schema;

    const merged = Object.assign({}, referenced, schema);
    delete merged.$ref;
    return resolveSchemaRef(merged, seen);
  }

  function buildSchemaChildren(schema: Spec | undefined | null) {
    const resolved = resolveSchemaRef(schema);
    if (!resolved || typeof resolved !== 'object') return [];

    const children: Array<{ name: string; schema: Spec; required: boolean }> = [];

    if (resolved.properties && typeof resolved.properties === 'object') {
      const requiredSet = new Set<string>(Array.isArray(resolved.required) ? resolved.required : []);
      for (const [name, childSchema] of Object.entries(resolved.properties)) {
        const childDef = (childSchema || {}) as Spec;
        const isArrayType = Array.isArray(childDef.type) ? childDef.type.includes('array') : childDef.type === 'array';
        const isArrayLike = isArrayType || childDef.items !== undefined;
        children.push({
          name: isArrayLike ? `${name}[]` : name,
          schema: childDef,
          required: requiredSet.has(name),
        });
      }
    }

    if (resolved.items) {
      children.push({
        name: getArrayItemNodeName(resolved.items),
        schema: resolved.items,
        required: true,
      });
    }

    return children;
  }

  function getArrayItemNodeName(itemSchema: Spec | undefined | null) {
    if (!itemSchema || typeof itemSchema !== 'object') return 'item';
    const title = typeof itemSchema.title === 'string' && itemSchema.title.trim() ? itemSchema.title.trim() : '';
    if (title) return title;

    const ref = typeof itemSchema.$ref === 'string' && itemSchema.$ref.trim() ? itemSchema.$ref.trim() : '';
    if (ref) {
      const parts = ref.split('/').filter(Boolean);
      const last = parts[parts.length - 1];
      if (last) return last;
    }

    const typeLabel = getSchemaTypeLabel(itemSchema);
    if (typeLabel && typeLabel !== 'unknown') return typeLabel;
    return 'type';
  }

  function renderSchemaFieldNode(
    field: { name: string; schema: Spec; required: boolean },
    depth: number,
    parentPath: string
  ): string {
    const schema = resolveSchemaRef(field.schema || {});
    const nameRaw = field.name || 'field';
    const name = escapeHtml(nameRaw);
    const requiredLabel = field.required ? 'required' : 'optional';
    const typeRaw = getSchemaTypeLabel(schema);
    const type = escapeHtml(typeRaw);
    const tooltipName = escapeHtmlAttribute(nameRaw);
    const tooltipType = escapeHtmlAttribute(typeRaw);
    const fieldPath = parentPath ? `${parentPath}.${nameRaw}` : nameRaw;
    const tooltipPath = escapeHtmlAttribute(fieldPath);
    const tooltipDescription =
      typeof schema.description === 'string' && schema.description.trim()
        ? escapeHtmlAttribute(schema.description.trim())
        : '';
    const children = buildSchemaChildren(schema);
    const padding = depth * 14;
    const extra = buildSchemaExtra(schema);

    if (!children.length) {
      return `<div class="param-row py-2 border-b border-light-border/50 dark:border-dark-border/50" style="padding-left:${String(padding)}px">
        <div class="param-row-head">
          <div class="param-row-main">
            <button type="button" class="param-tooltip-trigger param-name-trigger" data-param-tooltip-label="Field" data-param-tooltip-value="${tooltipName}" data-param-tooltip-related="${tooltipPath}" data-param-tooltip-description="${tooltipDescription}" aria-expanded="false">
              <code class="text-sm font-mono param-name-text">${name}</code>
            </button>
            <span class="text-xs text-brand shrink-0">${requiredLabel}</span>
          </div>
          <button type="button" class="param-tooltip-trigger param-type-fade text-xs font-mono opacity-60" data-param-tooltip-label="Type" data-param-tooltip-value="${tooltipType}" data-param-tooltip-description="${tooltipDescription}" aria-expanded="false">
            ${type}
          </button>
        </div>
        ${extra}
      </div>`;
    }

    let nested = '';
    for (const child of children) {
      nested += renderSchemaFieldNode(child, depth + 1, fieldPath);
    }

    return `<details open>
      <summary class="list-none cursor-pointer py-2 border-b border-light-border/50 dark:border-dark-border/50" style="padding-left:${String(padding)}px">
        <div class="param-row-head">
          <div class="param-row-main">
            <span class="text-xs opacity-70 shrink-0">▾</span>
            <button type="button" class="param-tooltip-trigger param-name-trigger" data-param-tooltip-label="Field" data-param-tooltip-value="${tooltipName}" data-param-tooltip-related="${tooltipPath}" data-param-tooltip-description="${tooltipDescription}" aria-expanded="false">
              <code class="text-sm font-mono param-name-text">${name}</code>
            </button>
            <span class="text-xs text-brand shrink-0">${requiredLabel}</span>
          </div>
          <button type="button" class="param-tooltip-trigger param-type-fade text-xs font-mono opacity-60" data-param-tooltip-label="Type" data-param-tooltip-value="${tooltipType}" data-param-tooltip-description="${tooltipDescription}" aria-expanded="false">
            ${type}
          </button>
        </div>
        ${extra}
      </summary>
      <div>${nested}</div>
    </details>`;
  }

  function renderRequestBodySchemaSection(schema: Spec | undefined | null) {
    if (!schema || typeof schema !== 'object') return '';
    const rootChildren = buildSchemaChildren(schema);
    if (!rootChildren.length) return '';

    let rows = '';
    for (const child of rootChildren) {
      rows += renderSchemaFieldNode(child, 0, '');
    }

    return `<div><h3 class="text-sm font-semibold mb-3 flex items-center border-b border-light-border dark:border-dark-border pb-2">Request Body</h3>${rows}</div>`;
  }

  function renderResponseSchemasSection(responses: Spec | undefined | null) {
    if (!responses || typeof responses !== 'object') return '';

    const statusCodes = Object.keys(responses).sort((a, b) => {
      const aNum = Number(a);
      const bNum = Number(b);
      if (Number.isInteger(aNum) && Number.isInteger(bNum)) return aNum - bNum;
      if (Number.isInteger(aNum)) return -1;
      if (Number.isInteger(bNum)) return 1;
      return a.localeCompare(b);
    });

    let sections = '';
    for (const statusCode of statusCodes) {
      const responseDef = responses[statusCode];
      if (!responseDef || typeof responseDef !== 'object') continue;

      const responseDesc =
        typeof responseDef.description === 'string' && responseDef.description.trim()
          ? responseDef.description.trim()
          : '';

      const jsonSchema =
        responseDef.content &&
        responseDef.content['application/json'] &&
        responseDef.content['application/json'].schema;

      let rows = '';
      if (jsonSchema && typeof jsonSchema === 'object') {
        const rootChildren = buildSchemaChildren(jsonSchema);
        for (const child of rootChildren) {
          rows += renderSchemaFieldNode(child, 0, '');
        }
      }

      if (!responseDesc && !rows) continue;

      const descHtml = responseDesc
        ? ` <span class="normal-case font-sans opacity-70 ml-1">— ${escapeHtml(responseDesc)}</span>`
        : '';
      const contentHtml = rows || '<p class="text-xs opacity-60 mt-1">No schema fields</p>';

      sections += `<details class="mb-4">
        <summary class="list-none cursor-pointer">
          <h4 class="text-xs font-mono uppercase tracking-wider opacity-70 mb-2">Status ${escapeHtml(statusCode)}${descHtml}</h4>
        </summary>
        ${contentHtml}
      </details>`;
    }

    if (!sections) return '';

    return `<div><h3 class="text-sm font-semibold mb-3 flex items-center border-b border-light-border dark:border-dark-border pb-2">Response Schemas</h3>${sections}</div>`;
  }

  function renderTryItParameterInputs(pathParams: Spec[], queryParams: Spec[]) {
    const container = getElement('request-param-inputs');
    if (!container || !selected) return;

    const values = getParameterValues(selected);
    container.innerHTML = '';

    const sections = [
      { title: 'Path Values', params: pathParams },
      { title: 'Query Values', params: queryParams },
    ];

    for (const section of sections) {
      if (!section.params.length) continue;

      const group = document.createElement('div');
      group.className = 'space-y-2';

      const title = document.createElement('p');
      title.className = 'text-xs font-semibold uppercase tracking-wider opacity-60';
      title.textContent = section.title;
      group.appendChild(title);

      for (const param of section.params) {
        const field = document.createElement('div');
        field.className = 'space-y-1';

        const label = document.createElement('label');
        label.className = 'text-xs opacity-80 flex items-center gap-2';

        const labelName = document.createElement('span');
        labelName.className = 'font-mono';
        labelName.textContent = param.name;

        const required = document.createElement('span');
        required.className = 'text-[10px] text-brand';
        required.textContent = param.required ? 'required' : 'optional';

        label.appendChild(labelName);
        label.appendChild(required);

        const input = document.createElement('input');
        input.type = 'text';
        input.value = values[param.name] || '';
        input.placeholder = section.title === 'Path Values' ? param.name : 'optional';
        input.className =
          'w-full text-sm px-3 py-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg focus:outline-none focus:border-brand dark:focus:border-brand transition-colors font-mono';

        input.addEventListener('input', () => {
          values[param.name] = input.value;
          updateRequestPreview();
        });

        field.appendChild(label);
        field.appendChild(input);
        group.appendChild(field);
      }

      container.appendChild(group);
    }
  }

  function renderHeaderInputs() {
    const container = getElement('header-inputs');
    if (!container) return;

    container.innerHTML = '';
    requestHeaders.forEach((entry, index) => {
      const row = document.createElement('div');
      row.className = 'grid grid-cols-[1fr_1fr_auto] gap-2';

      const keyInput = document.createElement('input');
      keyInput.type = 'text';
      keyInput.value = entry.key || '';
      keyInput.placeholder = 'Header';
      keyInput.className =
        'w-full text-xs px-2.5 py-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg focus:outline-none focus:border-brand dark:focus:border-brand transition-colors font-mono';
      keyInput.addEventListener('input', () => {
        entry.key = keyInput.value;
        saveHeaders();
        updateRequestPreview();
      });

      const valueInput = document.createElement('input');
      valueInput.type = 'text';
      valueInput.value = entry.value || '';
      valueInput.placeholder = String(entry.key || '').toLowerCase() === 'authorization' ? 'Bearer token' : 'Value';
      valueInput.className =
        'w-full text-xs px-2.5 py-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg focus:outline-none focus:border-brand dark:focus:border-brand transition-colors font-mono';
      valueInput.addEventListener('input', () => {
        entry.value = valueInput.value;
        saveHeaders();
        updateRequestPreview();
      });

      const removeButton = document.createElement('button');
      removeButton.type = 'button';
      removeButton.className =
        'p-1.5 rounded-full border border-light-border dark:border-dark-border bg-light-bg/90 dark:bg-dark-bg/90 opacity-90 hover:opacity-100 hover:border-brand/60 transition-colors';
      removeButton.setAttribute('aria-label', 'Remove Header');
      removeButton.setAttribute('title', 'Remove Header');
      removeButton.innerHTML =
        '<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 12h12"></path></svg>';
      removeButton.addEventListener('click', () => {
        requestHeaders.splice(index, 1);
        saveHeaders();
        renderHeaderInputs();
        updateRequestPreview();
      });

      row.appendChild(keyInput);
      row.appendChild(valueInput);
      row.appendChild(removeButton);
      container.appendChild(row);
    });
  }

  function hasHeaderName(headers: Record<string, string>, expectedName: string) {
    const target = expectedName.toLowerCase();
    return Object.keys(headers).some((key) => key.toLowerCase() === target);
  }

  function buildCookieHeaderValue(cookieValues: Record<string, string>) {
    const entries = Object.entries(cookieValues);
    if (!entries.length) return '';
    return entries.map(([name, value]) => `${String(name)}=${encodeURIComponent(String(value))}`).join('; ');
  }

  function getRequestHeadersObject(op: NonNullable<typeof selected>) {
    const auth = getAuthHeaders(op);
    const authCookies = getAuthCookieParams(op);
    if (Object.keys(authCookies).length > 0) {
      const cookieHeader = buildCookieHeaderValue(authCookies);
      if (cookieHeader) {
        auth['Cookie'] = cookieHeader;
      }
    }
    const manual: Record<string, string> = {};
    const authHeaderNames = Object.keys(auth).map((key) => key.toLowerCase());
    for (const entry of requestHeaders) {
      const key = String(entry.key || '').trim();
      const value = String(entry.value || '').trim();
      if (!key || !value) continue;
      if (authHeaderNames.includes(key.toLowerCase())) continue;
      manual[key] = value;
    }
    // Keep auth-derived headers authoritative for matching names to ensure
    // auth panel inputs and outgoing requests stay in sync.
    return Object.assign({}, manual, auth);
  }

  function formatBodyJsonInput() {
    const bodyInput = getElement<HTMLTextAreaElement>('body-input');
    if (!bodyInput) return;
    const current = bodyInput.value.trim();
    if (!current) return;
    try {
      bodyInput.value = JSON.stringify(JSON.parse(current), null, 2);
    } catch {
      /* ignore */
    }
  }

  function toPrettyJson(value: string | null | undefined) {
    const trimmed = (value || '').trim();
    if (!trimmed) return null;
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return null;
    }
  }

  function highlightJson(jsonText: string) {
    const escaped = escapeHtml(jsonText);
    return escaped.replace(
      /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\btrue\b|\bfalse\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+\-]?\d+)?)/g,
      (match) => {
        let cls = 'json-number';
        if (match.startsWith('"')) {
          cls = match.endsWith(':') ? 'json-key' : 'json-string';
        } else if (match === 'true' || match === 'false') {
          cls = 'json-boolean';
        } else if (match === 'null') {
          cls = 'json-null';
        }
        return `<span class="${cls}">${match}</span>`;
      }
    );
  }

  function updateBodyJsonPresentation() {
    const bodyInput = getElement<HTMLTextAreaElement>('body-input');
    const highlight = getElement('body-highlight');
    const bodySection = getElement('request-body-section');

    if (!bodyInput || !highlight || !bodySection) return;
    if (bodySection.classList.contains('hidden')) {
      highlight.innerHTML = '';
      return;
    }

    const raw = bodyInput.value || '';
    if (!raw.trim()) {
      const placeholder = bodyInput.getAttribute('placeholder') || '';
      highlight.innerHTML = `<span class="opacity-40">${escapeHtml(placeholder)}</span>`;
      return;
    }

    const prettyJson = toPrettyJson(raw);
    if (!prettyJson) {
      highlight.innerHTML = escapeHtml(raw);
      return;
    }

    highlight.innerHTML = highlightJson(raw);
  }

  function syncBodyEditorScroll() {
    const bodyInput = getElement<HTMLTextAreaElement>('body-input');
    const highlight = getElement('body-highlight');
    if (!bodyInput || !highlight) return;
    highlight.scrollTop = bodyInput.scrollTop;
    highlight.scrollLeft = bodyInput.scrollLeft;
  }

  function updateExpandEditorPresentation() {
    const editor = getElement<HTMLTextAreaElement>('expand-editor');
    const highlight = getElement('expand-editor-highlight');
    if (!editor || !highlight) return;
    const raw = editor.value || '';
    if (!raw.trim()) {
      highlight.innerHTML = '';
      return;
    }
    const prettyJson = toPrettyJson(raw);
    highlight.innerHTML = prettyJson ? highlightJson(raw) : escapeHtml(raw);
  }

  function syncExpandEditorScroll() {
    const editor = getElement<HTMLTextAreaElement>('expand-editor');
    const highlight = getElement('expand-editor-highlight');
    if (!editor || !highlight) return;
    highlight.scrollTop = editor.scrollTop;
    highlight.scrollLeft = editor.scrollLeft;
  }

  function formatResponseText(responseText: string) {
    const trimmed = (responseText || '').trim();
    if (!trimmed) return { text: '(empty)', isJson: false };
    try {
      return {
        text: JSON.stringify(JSON.parse(trimmed), null, 2),
        isJson: true,
      };
    } catch {
      return {
        text: responseText,
        isJson: false,
      };
    }
  }

  function setResponseContent(headerText: string, bodyText: string, isJson: boolean) {
    const result = getElement('result');
    if (!result) return;
    const fullText = String(headerText || '') + String(bodyText || '');
    result.dataset.raw = fullText;
    result.dataset.header = String(headerText || '');
    result.dataset.body = String(bodyText || '');
    result.dataset.isJson = isJson ? 'true' : 'false';
    if (isJson) {
      result.innerHTML = `${escapeHtml(String(headerText || ''))}${highlightJson(String(bodyText || ''))}`;
    } else {
      result.textContent = fullText;
    }
  }

  function setSubmitLoading(isLoading: boolean) {
    const sendButton = getElement<HTMLButtonElement>('send-btn');
    const spinner = getElement('send-btn-spinner');
    const label = getElement('send-btn-label');
    if (!sendButton) return;

    sendButton.disabled = isLoading;
    sendButton.classList.toggle('opacity-80', isLoading);
    sendButton.classList.toggle('cursor-wait', isLoading);
    if (spinner) spinner.classList.toggle('hidden', !isLoading);
    if (label) label.textContent = isLoading ? 'Sending...' : 'Submit';
  }

  function updateRequestPreview() {
    if (!selected) return;

    const { path, query } = getOperationParameterGroups(selected);
    const values = getParameterValues(selected);
    const requestPath = buildRequestPath(selected, path, query, values, getAuthQueryParams(selected));
    const bodyInput = getElement<HTMLTextAreaElement>('body-input');
    const body = bodyInput ? bodyInput.value.trim() : '';
    const headers = getRequestHeadersObject(selected);
    if (body && !hasHeaderName(headers, 'Content-Type')) {
      headers['Content-Type'] = 'application/json';
    }

    const endpointPath = getElement('endpoint-path');
    if (endpointPath) endpointPath.textContent = requestPath;
    const curlCode = getElement('curl-code');
    if (curlCode) {
      curlCode.textContent = buildCurl(selected.method, headers, body, requestPath, window.location.origin);
    }
  }

  function renderEndpoint() {
    if (!selected) return;
    const endpointCard = getElement('endpoint-card');
    if (endpointCard) {
      endpointCard.classList.remove('enter-fade-up');
      // Restart CSS animation for each operation switch
      void endpointCard.offsetWidth;
      endpointCard.classList.add('enter-fade-up');
    }

    const op = selected.operation || {};
    const reqSchema =
      op.requestBody &&
      op.requestBody.content &&
      op.requestBody.content['application/json'] &&
      op.requestBody.content['application/json'].schema;
    const requestBodySection = getElement('request-body-section');
    const bodyInput = getElement<HTMLTextAreaElement>('body-input');
    const expandBodyBtn = getElement<HTMLButtonElement>('expand-body-btn');
    const supportsBody = hasMeaningfulRequestBodySchema(reqSchema);

    if (requestBodySection) {
      requestBodySection.classList.toggle('hidden', !supportsBody);
    }
    if (supportsBody && bodyInput) {
      const existingDraft = getBodyDraft(selected);
      if (typeof existingDraft === 'string') {
        bodyInput.value = existingDraft;
      } else {
        const prefill = buildRequiredBodyPrefill(reqSchema);
        bodyInput.value = prefill;
        setBodyDraft(selected, prefill);
      }
    } else if (!supportsBody && bodyInput) {
      bodyInput.value = '';
    }
    if (expandBodyBtn) {
      expandBodyBtn.disabled = !supportsBody;
    }
    setResponseContent('', '', false);

    const deprecatedBanner = getElement('deprecated-banner');
    if (deprecatedBanner) {
      deprecatedBanner.classList.toggle('hidden', !op.deprecated);
    }

    const tagTitle = getElement('tag-title');
    if (tagTitle) tagTitle.textContent = selected.tag;
    const tagDescription = getElement('tag-description');
    if (tagDescription) {
      tagDescription.innerHTML = op.description
        ? renderMarkdown(op.description, window.location.href)
        : 'Interactive API documentation.';
    }
    const methodNode = getElement('endpoint-method');
    if (methodNode) {
      methodNode.textContent = selected.method;
      methodNode.className = `px-2.5 py-0.5 rounded-full text-xs font-mono font-medium ${methodBadge[selected.method] || methodBadgeDefault}`;
    }
    const endpointTitle = getElement('endpoint-title');
    if (endpointTitle) endpointTitle.textContent = selected.name;
    const endpointPath = getElement('endpoint-path');
    if (endpointPath) endpointPath.textContent = selected.path;

    const { query, path, headers } = getOperationParameterGroups(selected);

    let html = '';
    html += renderParamSection('Path Parameters', path);
    html += renderParamSection('Query Parameters', query);
    html += renderParamSection('Header Parameters', headers);

    html += renderRequestBodySchemaSection(reqSchema);
    html += renderResponseSchemasSection(op.responses);
    const paramsColumn = getElement('params-column');
    if (paramsColumn) {
      hideParamTooltip();
      paramsColumn.innerHTML = html || '<div class="text-sm opacity-70">No parameters</div>';
      registerParamTooltipTargets(paramsColumn);
    }
    renderAuthPanel();
    renderTryItParameterInputs(path, query);
    renderHeaderInputs();
    updateRequestPreview();
    updateBodyJsonPresentation();
    syncBodyEditorScroll();
  }

  const copyCurlBtn = getElement('copy-curl');
  if (copyCurlBtn) {
    copyCurlBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(getElement('curl-code')?.textContent || '');
      } catch {
        /* ignore */
      }
    });
  }
  if (paramTooltipRoot) {
    paramTooltipRoot.addEventListener('mouseenter', () => {
      if (paramTooltipHideTimer) {
        window.clearTimeout(paramTooltipHideTimer);
        paramTooltipHideTimer = null;
      }
    });
    paramTooltipRoot.addEventListener('mouseleave', () => {
      scheduleParamTooltipHide();
    });
  }
  document.addEventListener('pointerdown', (event) => {
    if (!paramTooltipRoot) return;
    const target = event.target as Node | null;
    if (target && paramTooltipRoot.contains(target)) return;
    if (target && target instanceof Element && target.closest('[data-param-tooltip-value]')) return;
    hideParamTooltip();
  });
  const sidebarSearch = getElement<HTMLInputElement>('sidebar-search');
  if (sidebarSearch) {
    sidebarSearch.addEventListener('input', (event) => {
      sidebarSearchQuery = (event.currentTarget as HTMLInputElement).value || '';
      renderSidebar();
    });
  }

  const sendBtn = getElement('send-btn');
  if (sendBtn) {
    sendBtn.addEventListener('click', async () => {
      if (!selected) return;
      const { path, query } = getOperationParameterGroups(selected);
      const values = getParameterValues(selected);
      const missingPathParams = path.filter((param) => {
        if (param.required === false) return false;
        const value = values[param.name];
        return value === undefined || value === null || String(value).trim() === '';
      });

      if (missingPathParams.length > 0) {
        setResponseContent(
          '',
          `Missing required path parameter(s): ${missingPathParams.map((param) => param.name).join(', ')}`,
          false
        );
        return;
      }

      const requestPath = buildRequestPath(selected, path, query, values, getAuthQueryParams(selected));
      formatBodyJsonInput();
      updateBodyJsonPresentation();
      const op = selected.operation || {};
      const reqSchema =
        op.requestBody &&
        op.requestBody.content &&
        op.requestBody.content['application/json'] &&
        op.requestBody.content['application/json'].schema;
      const supportsBody = hasMeaningfulRequestBodySchema(reqSchema);
      const bodyInput = getElement<HTMLTextAreaElement>('body-input');
      const body = supportsBody && bodyInput ? bodyInput.value.trim() : '';
      const headers = getRequestHeadersObject(selected);
      if (body && !hasHeaderName(headers, 'Content-Type')) {
        headers['Content-Type'] = 'application/json';
      }

      setSubmitLoading(true);
      try {
        const requestStart = performance.now();
        applyAuthCookies(selected);
        const fetchOptions: RequestInit = {
          method: selected.method,
          headers,
          credentials: 'same-origin',
        };
        if (body) {
          fetchOptions.body = body;
        }
        const response = await fetch(requestPath, fetchOptions);
        const text = await response.text();
        const responseTimeMs = Math.round(performance.now() - requestStart);
        const contentType = response.headers.get('content-type') || 'unknown';
        const formattedResponse = formatResponseText(text);
        const headerText = `Status: ${String(response.status)} ${response.statusText}\nContent-Type: ${contentType}\nResponse Time: ${String(responseTimeMs)} ms\n\n`;
        setResponseContent(headerText, formattedResponse.text, formattedResponse.isJson);
      } catch (error) {
        setResponseContent('', `Request failed: ${String(error)}`, false);
      } finally {
        // Cookie-based auth uses page cookies: remove the temporary cookies
        // the moment the request completes (OAPI-12).
        clearAuthCookies(selected);
        setSubmitLoading(false);
      }
    });
  }

  function openExpandModal(mode: 'body' | 'response') {
    const modal = getElement('expand-modal');
    const title = getElement('expand-modal-title');
    const editorShell = getElement('expand-editor-shell');
    const editor = getElement<HTMLTextAreaElement>('expand-editor');
    const viewer = getElement('expand-viewer');
    const apply = getElement('expand-apply');
    const bodyInput = getElement<HTMLTextAreaElement>('body-input');
    const result = getElement('result');
    if (!modal || !title || !editorShell || !editor || !viewer || !apply) return;

    expandModalMode = mode;
    modal.classList.remove('hidden');
    modal.classList.add('flex');

    if (mode === 'body') {
      title.textContent = 'Request Body';
      editorShell.classList.remove('hidden');
      viewer.classList.add('hidden');
      apply.classList.remove('hidden');
      editor.value = bodyInput ? bodyInput.value : '';
      updateExpandEditorPresentation();
      syncExpandEditorScroll();
    } else {
      title.textContent = 'Response';
      viewer.classList.remove('hidden');
      editorShell.classList.add('hidden');
      apply.classList.add('hidden');
      const hasResponse = Boolean(result && result.dataset && result.dataset.raw);
      if (!result || !hasResponse) {
        viewer.textContent = '(empty response yet)';
        return;
      }

      const header = result.dataset.header || '';
      const body = result.dataset.body || '';
      const isJson = result.dataset.isJson === 'true';
      if (isJson) {
        viewer.innerHTML = escapeHtml(header) + highlightJson(body);
      } else {
        viewer.textContent = result.dataset.raw || '(empty response yet)';
      }
    }
  }

  function closeExpandModal() {
    const modal = getElement('expand-modal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    expandModalMode = null;
  }

  const addHeaderBtn = getElement('add-header-btn');
  if (addHeaderBtn) {
    addHeaderBtn.addEventListener('click', () => {
      requestHeaders.push({ key: '', value: '' });
      saveHeaders();
      renderHeaderInputs();
      updateRequestPreview();
    });
  }
  const bodyInputEl = getElement<HTMLTextAreaElement>('body-input');
  if (bodyInputEl) {
    bodyInputEl.addEventListener('input', (event) => {
      if (selected) {
        setBodyDraft(selected, (event.currentTarget as HTMLTextAreaElement).value);
      }
      updateRequestPreview();
      updateBodyJsonPresentation();
      syncBodyEditorScroll();
    });
    bodyInputEl.addEventListener('scroll', () => {
      syncBodyEditorScroll();
    });
    bodyInputEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab') return;
      event.preventDefault();
      const input = event.currentTarget as HTMLTextAreaElement;
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const value = input.value;
      const tab = '  ';
      input.value = value.slice(0, start) + tab + value.slice(end);
      input.selectionStart = input.selectionEnd = start + tab.length;
      if (selected) {
        setBodyDraft(selected, input.value);
      }
      updateRequestPreview();
      updateBodyJsonPresentation();
      syncBodyEditorScroll();
    });
    bodyInputEl.addEventListener('blur', (event) => {
      formatBodyJsonInput();
      if (selected) {
        setBodyDraft(selected, (event.currentTarget as HTMLTextAreaElement).value);
      }
      updateRequestPreview();
      updateBodyJsonPresentation();
      syncBodyEditorScroll();
    });
  }
  const expandEditorEl = getElement<HTMLTextAreaElement>('expand-editor');
  if (expandEditorEl) {
    expandEditorEl.addEventListener('input', () => {
      updateExpandEditorPresentation();
      syncExpandEditorScroll();
    });
    expandEditorEl.addEventListener('scroll', () => {
      syncExpandEditorScroll();
    });
    expandEditorEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab') return;
      event.preventDefault();
      const editor = event.currentTarget as HTMLTextAreaElement;
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      const value = editor.value;
      const tab = '  ';
      editor.value = value.slice(0, start) + tab + value.slice(end);
      editor.selectionStart = editor.selectionEnd = start + tab.length;
      updateExpandEditorPresentation();
      syncExpandEditorScroll();
    });
    expandEditorEl.addEventListener('blur', (event) => {
      const editor = event.currentTarget as HTMLTextAreaElement;
      const current = editor.value.trim();
      if (current) {
        try {
          editor.value = JSON.stringify(JSON.parse(current), null, 2);
        } catch {
          /* ignore */
        }
      }
      updateExpandEditorPresentation();
      syncExpandEditorScroll();
    });
  }
  const expandBodyBtnEl = getElement('expand-body-btn');
  if (expandBodyBtnEl) {
    expandBodyBtnEl.addEventListener('click', () => {
      openExpandModal('body');
    });
  }
  const expandResponseBtnEl = getElement('expand-response-btn');
  if (expandResponseBtnEl) {
    expandResponseBtnEl.addEventListener('click', () => {
      openExpandModal('response');
    });
  }
  const expandCloseEl = getElement('expand-close');
  if (expandCloseEl) {
    expandCloseEl.addEventListener('click', closeExpandModal);
  }
  const expandApplyEl = getElement('expand-apply');
  if (expandApplyEl) {
    expandApplyEl.addEventListener('click', () => {
      if (expandModalMode !== 'body') {
        closeExpandModal();
        return;
      }

      const editor = getElement<HTMLTextAreaElement>('expand-editor');
      const bodyInput = getElement<HTMLTextAreaElement>('body-input');
      if (editor && bodyInput) {
        bodyInput.value = editor.value;
        formatBodyJsonInput();
        if (selected) {
          setBodyDraft(selected, bodyInput.value);
        }
        updateRequestPreview();
        updateBodyJsonPresentation();
        syncBodyEditorScroll();
      }
      closeExpandModal();
    });
  }
  const expandModalEl = getElement('expand-modal');
  if (expandModalEl) {
    expandModalEl.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeExpandModal();
      }
    });
  }
  const sidebarOpenEl = getElement('sidebar-open');
  if (sidebarOpenEl) {
    sidebarOpenEl.addEventListener('click', () => {
      setMobileSidebarOpen(true);
    });
  }
  const sidebarCloseEl = getElement('sidebar-close');
  if (sidebarCloseEl) {
    sidebarCloseEl.addEventListener('click', () => {
      setMobileSidebarOpen(false);
    });
  }
  const mobileBackdropEl = getElement('mobile-backdrop');
  if (mobileBackdropEl) {
    mobileBackdropEl.addEventListener('click', () => {
      setMobileSidebarOpen(false);
    });
  }
  window.addEventListener('resize', () => {
    if (activeParamTooltipTrigger) {
      positionParamTooltip(activeParamTooltipTrigger);
    }
    if (window.innerWidth >= 768 && isMobileSidebarOpen) {
      setMobileSidebarOpen(false);
    }
  });
  window.addEventListener(
    'scroll',
    () => {
      if (activeParamTooltipTrigger) {
        positionParamTooltip(activeParamTooltipTrigger);
      }
    },
    true
  );
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      hideParamTooltip();
      if (isMobileSidebarOpen) {
        setMobileSidebarOpen(false);
      }
      closeExpandModal();
    }
  });

  const themeToggleBtn = getElement('theme-toggle');
  const htmlElement = document.documentElement;
  if (themeToggleBtn) {
    themeToggleBtn.addEventListener('click', () => {
      htmlElement.classList.toggle('dark');
      try {
        localStorage.setItem('theme', htmlElement.classList.contains('dark') ? 'dark' : 'light');
      } catch {
        /* ignore */
      }
    });
  }
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem('theme');
    } catch {
      /* ignore */
    }
    if (stored === null) {
      if (e.matches) htmlElement.classList.add('dark');
      else htmlElement.classList.remove('dark');
    }
  });

  function getOperationSecurityRequirements(op: NonNullable<typeof selected>) {
    const operationSecurity = op && op.operation && Array.isArray(op.operation.security) ? op.operation.security : null;
    if (operationSecurity) {
      return operationSecurity;
    }
    return Array.isArray(spec.security) ? spec.security : [];
  }

  function getAuthSelectionKeyForOperation(op: NonNullable<typeof selected> | null) {
    if (!op) return '';
    return getOperationKey(op);
  }

  function getAuthSchemeOptionsForOperation(op: NonNullable<typeof selected>) {
    const requirements = getOperationSecurityRequirements(op).filter(
      (requirement: Spec) => requirement && typeof requirement === 'object' && !Array.isArray(requirement)
    );
    if (!requirements.length) return [];

    const seen = new Set<string>();
    const options: string[] = [];
    for (const requirement of requirements) {
      for (const schemeName of Object.keys(requirement)) {
        if (!Object.prototype.hasOwnProperty.call(authSchemes, schemeName)) continue;
        if (seen.has(schemeName)) continue;
        seen.add(schemeName);
        options.push(schemeName);
      }
    }
    return options;
  }

  function getSelectedAuthSchemeForOperation(op: NonNullable<typeof selected>) {
    const selectionKey = getAuthSelectionKeyForOperation(op);
    if (!selectionKey) return null;

    const selectedScheme = authSelectionState[selectionKey];
    if (!selectedScheme || typeof selectedScheme !== 'string') return null;

    const options = Object.keys(authSchemes);
    if (!options.includes(selectedScheme)) {
      delete authSelectionState[selectionKey];
      saveAuthSelectionState();
      return null;
    }

    return selectedScheme;
  }

  function getAutoPreferredAuthSchemeForOperation(op: NonNullable<typeof selected>) {
    const selectionKey = getAuthSelectionKeyForOperation(op);
    if (!selectionKey) return null;
    const hintedScheme = authAutoPreferenceByOperation[selectionKey];
    if (!hintedScheme || typeof hintedScheme !== 'string') return null;
    if (!Object.prototype.hasOwnProperty.call(authSchemes, hintedScheme)) {
      delete authAutoPreferenceByOperation[selectionKey];
      return null;
    }
    return hintedScheme;
  }

  function rememberAutoAuthPreference(op: NonNullable<typeof selected> | null, schemeName: string) {
    if (!op || !schemeName) return;
    const selectionKey = getAuthSelectionKeyForOperation(op);
    if (!selectionKey) return;
    if (authSelectionState[selectionKey]) return;
    authAutoPreferenceByOperation[selectionKey] = schemeName;
  }

  function setSelectedAuthSchemeForOperation(op: NonNullable<typeof selected>, schemeName: string) {
    const selectionKey = getAuthSelectionKeyForOperation(op);
    if (!selectionKey) return;

    if (!schemeName) {
      delete authSelectionState[selectionKey];
    } else {
      authSelectionState[selectionKey] = schemeName;
      delete authAutoPreferenceByOperation[selectionKey];
    }
    saveAuthSelectionState();
  }

  function hasAuthStateForScheme(schemeName: string) {
    const scheme = authSchemes[schemeName];
    if (!scheme) return false;

    const state = authState[schemeName] || {};
    const type = (scheme.type || '').toLowerCase();
    const httpScheme = (scheme.scheme || '').toLowerCase();

    if (type === 'http' && httpScheme === 'basic') {
      return Boolean(state.username && state.password);
    }
    if (type === 'http') {
      return Boolean(state.token);
    }
    if (type === 'apikey') {
      return Boolean(state.value);
    }
    if (type === 'oauth2' || type === 'openidconnect') {
      return Boolean(state.token);
    }

    return false;
  }

  function chooseOperationSecurityRequirement(op: NonNullable<typeof selected>) {
    const requirements = getOperationSecurityRequirements(op).filter(
      (requirement: Spec) => requirement && typeof requirement === 'object' && !Array.isArray(requirement)
    );
    if (!requirements.length) return null;

    const selectedScheme = getSelectedAuthSchemeForOperation(op);
    if (selectedScheme) {
      const selectedRequirement = requirements.find((requirement: Spec) =>
        Object.prototype.hasOwnProperty.call(requirement, selectedScheme)
      );
      if (selectedRequirement) return selectedRequirement;
    }

    let bestRequirement: Spec | null = null;
    let bestScore = -1;
    const autoPreferredScheme = getAutoPreferredAuthSchemeForOperation(op);
    const hasPreferredState = autoPreferredScheme ? hasAuthStateForScheme(autoPreferredScheme) : false;
    let bestMatchesAutoPreferred = false;

    for (const requirement of requirements) {
      const schemeNames = Object.keys(requirement).filter((schemeName) =>
        Object.prototype.hasOwnProperty.call(authSchemes, schemeName)
      );
      if (!schemeNames.length) continue;

      const providedCount = schemeNames.filter((schemeName) => hasAuthStateForScheme(schemeName)).length;
      const isComplete = providedCount === schemeNames.length;
      const score = isComplete ? 1000 + providedCount : providedCount;
      const matchesAutoPreferred =
        hasPreferredState &&
        autoPreferredScheme &&
        Object.prototype.hasOwnProperty.call(requirement, autoPreferredScheme);

      if (score > bestScore || (score === bestScore && matchesAutoPreferred && !bestMatchesAutoPreferred)) {
        bestScore = score;
        bestRequirement = requirement;
        bestMatchesAutoPreferred = Boolean(matchesAutoPreferred);
      }
    }

    return bestRequirement || requirements[0];
  }

  function getAuthSchemeNamesForOperation(op: NonNullable<typeof selected>) {
    const schemeNames = Object.keys(authSchemes);
    if (!schemeNames.length) return [];

    const selectedScheme = getSelectedAuthSchemeForOperation(op);
    if (selectedScheme) {
      const requirement = chooseOperationSecurityRequirement(op);
      if (requirement && Object.prototype.hasOwnProperty.call(requirement, selectedScheme)) {
        return Object.keys(requirement).filter((schemeName) =>
          Object.prototype.hasOwnProperty.call(authSchemes, schemeName)
        );
      }
      return [selectedScheme];
    }

    const requirement = chooseOperationSecurityRequirement(op);
    if (!requirement) return [];

    return Object.keys(requirement).filter((schemeName) =>
      Object.prototype.hasOwnProperty.call(authSchemes, schemeName)
    );
  }

  function getAuthHeaders(op: NonNullable<typeof selected>): Record<string, string> {
    const headers: Record<string, string> = {};
    const schemeNames = getAuthSchemeNamesForOperation(op);
    const allSchemeNames = Object.keys(authSchemes);

    if (!allSchemeNames.length) {
      const state = authState['__default__'] || {};
      if (state.token) headers['Authorization'] = `Bearer ${String(state.token)}`;
      return headers;
    }
    if (!schemeNames.length) return headers;

    for (const schemeName of schemeNames) {
      const scheme = authSchemes[schemeName] || {};
      const state = authState[schemeName] || {};
      const type = (scheme.type || '').toLowerCase();
      const httpScheme = (scheme.scheme || '').toLowerCase();

      if (type === 'http' && httpScheme === 'basic') {
        if (state.username && state.password) {
          try {
            headers['Authorization'] = `Basic ${btoa(`${String(state.username)}:${String(state.password)}`)}`;
          } catch {
            /* ignore */
          }
        }
      } else if (type === 'http') {
        if (state.token) headers['Authorization'] = `Bearer ${String(state.token)}`;
      } else if (type === 'apikey' && (scheme.in || '').toLowerCase() === 'header') {
        if (state.value && scheme.name) headers[scheme.name] = state.value;
      } else if (type === 'oauth2' || type === 'openidconnect') {
        if (state.token) headers['Authorization'] = `Bearer ${String(state.token)}`;
      }
    }
    return headers;
  }

  function getAuthQueryParams(op: NonNullable<typeof selected>) {
    const params: Record<string, string> = {};
    for (const schemeName of getAuthSchemeNamesForOperation(op)) {
      const scheme = authSchemes[schemeName] || {};
      if ((scheme.type || '').toLowerCase() === 'apikey' && (scheme.in || '').toLowerCase() === 'query') {
        const state = authState[schemeName] || {};
        if (state.value && scheme.name) params[scheme.name] = state.value;
      }
    }
    return params;
  }

  function getAuthCookieParams(op: NonNullable<typeof selected>) {
    const cookies: Record<string, string> = {};
    for (const schemeName of getAuthSchemeNamesForOperation(op)) {
      const scheme = authSchemes[schemeName] || {};
      if ((scheme.type || '').toLowerCase() !== 'apikey') continue;
      if ((scheme.in || '').toLowerCase() !== 'cookie') continue;
      const state = authState[schemeName] || {};
      if (state.value && scheme.name) {
        cookies[scheme.name] = state.value;
      }
    }
    return cookies;
  }

  // Cookie-based auth is applied to the live page cookies only for the
  // duration of the "try it" request and removed right after (OAPI-12).
  function applyAuthCookies(op: NonNullable<typeof selected>) {
    const cookies = getAuthCookieParams(op);
    for (const [name, value] of Object.entries(cookies)) {
      try {
        document.cookie = `${encodeURIComponent(String(name))}=${encodeURIComponent(String(value))}; path=/; SameSite=Lax`;
      } catch {
        /* ignore */
      }
    }
  }

  function clearAuthCookies(op: NonNullable<typeof selected>) {
    const cookies = getAuthCookieParams(op);
    for (const name of Object.keys(cookies)) {
      try {
        document.cookie = `${encodeURIComponent(String(name))}=; path=/; Max-Age=0; SameSite=Lax`;
      } catch {
        /* ignore */
      }
    }
  }

  function renderAuthPanel() {
    const fields = getElement('auth-fields');
    if (!fields) return;
    fields.innerHTML = '';

    const schemeNames = Object.keys(authSchemes);
    const op = selected;
    const operationSchemeOptions = op ? getAuthSchemeOptionsForOperation(op) : [];
    const availableSchemeOptions = Object.keys(authSchemes);
    const selectedScheme = op ? getSelectedAuthSchemeForOperation(op) : null;

    function getAuthSchemeDisplayLabel(schemeName: string) {
      const scheme = authSchemes[schemeName] || {};
      const type = (scheme.type || '').toLowerCase();
      const httpScheme = (scheme.scheme || '').toLowerCase();
      const location = (scheme.in || '').toLowerCase();

      if (type === 'http' && httpScheme === 'basic') return 'HTTP Basic';
      if (type === 'http' && httpScheme === 'bearer') return 'HTTP Bearer';
      if (type === 'http' && httpScheme === 'digest') return 'HTTP Digest';
      if (type === 'http') return `HTTP ${httpScheme || 'Token'}`;
      if (type === 'apikey') return `API Key${location ? ` (${location})` : ''}`;
      if (type === 'oauth2') return 'OAuth 2.0';
      if (type === 'openidconnect') return 'OpenID Connect';
      if (type === 'mutualtls') return 'Mutual TLS';
      return schemeName;
    }

    function makeInput(placeholder: string, value: string | undefined, onInput: (e: Event) => void, type?: string) {
      const inp = document.createElement('input');
      inp.type = type || 'text';
      inp.value = value || '';
      inp.placeholder = placeholder;
      inp.className =
        'w-full text-xs px-2.5 py-2 rounded-md border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg focus:outline-none focus:border-brand dark:focus:border-brand transition-colors font-mono';
      inp.addEventListener('input', onInput);
      return inp;
    }

    function makeLabel(text: string, small?: boolean) {
      const el = document.createElement('p');
      el.className = small
        ? 'text-[10px] font-medium uppercase tracking-wider opacity-55'
        : 'text-[10px] font-semibold uppercase tracking-wider opacity-55';
      el.textContent = text;
      return el;
    }

    function makeField(label: string, input: HTMLElement) {
      const wrapper = document.createElement('div');
      wrapper.className = 'space-y-1';
      wrapper.appendChild(makeLabel(label, true));
      wrapper.appendChild(input);
      return wrapper;
    }

    function makeSchemeCard(title: string, subtitle?: string) {
      const card = document.createElement('div');
      card.className =
        'space-y-2 rounded-md border border-light-border dark:border-dark-border bg-light-bg/40 dark:bg-dark-bg/40 p-2.5';

      const titleRow = document.createElement('div');
      titleRow.className = 'flex items-center justify-between gap-2';

      const heading = document.createElement('p');
      heading.className = 'text-[11px] font-semibold tracking-wide';
      heading.textContent = title;
      titleRow.appendChild(heading);

      if (subtitle) {
        const note = document.createElement('span');
        note.className = 'text-[10px] opacity-60 font-mono';
        note.textContent = subtitle;
        titleRow.appendChild(note);
      }

      card.appendChild(titleRow);
      return card;
    }

    const rememberWrap = document.createElement('label');
    rememberWrap.className =
      'flex items-center gap-2 text-[10px] font-medium uppercase tracking-wider opacity-70 cursor-pointer';
    const rememberCheckbox = document.createElement('input');
    rememberCheckbox.type = 'checkbox';
    rememberCheckbox.id = 'auth-remember';
    rememberCheckbox.checked = rememberOnThisDevice;
    rememberCheckbox.className = 'rounded border-light-border dark:border-dark-border';
    rememberCheckbox.addEventListener('change', (e) => {
      setRememberOnThisDevice((e.target as HTMLInputElement).checked);
      saveAuthState();
      saveAuthSelectionState();
      saveHeaders();
    });
    rememberWrap.appendChild(rememberCheckbox);
    rememberWrap.appendChild(document.createTextNode('Remember on this device'));
    fields.appendChild(rememberWrap);

    if (!schemeNames.length) {
      if (!authState['__default__']) authState['__default__'] = {};
      const defaultCard = makeSchemeCard('Default Auth', 'bearer');
      defaultCard.appendChild(
        makeField(
          'Token',
          makeInput('Enter token…', authState['__default__'].token, function (e) {
            authState['__default__'].token = (e.target as HTMLInputElement).value;
            saveAuthState();
            updateRequestPreview();
          })
        )
      );
      fields.appendChild(defaultCard);
      return;
    }

    if (op && availableSchemeOptions.length > 0) {
      const selectorWrap = document.createElement('div');
      selectorWrap.className = 'space-y-1';
      selectorWrap.appendChild(makeLabel('Auth Type'));
      const select = document.createElement('select');
      select.className =
        'w-full text-xs px-2.5 py-2 rounded-md border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg focus:outline-none focus:border-brand dark:focus:border-brand transition-colors font-mono';

      const autoOption = document.createElement('option');
      autoOption.value = '';
      autoOption.textContent = 'Auto';
      select.appendChild(autoOption);

      for (const schemeName of availableSchemeOptions) {
        const option = document.createElement('option');
        option.value = schemeName;
        const isOperationScheme = operationSchemeOptions.includes(schemeName);
        const label = getAuthSchemeDisplayLabel(schemeName);
        option.textContent = isOperationScheme ? label : `${label} • override`;
        select.appendChild(option);
      }

      select.value = selectedScheme || '';
      select.addEventListener('change', function (e) {
        setSelectedAuthSchemeForOperation(op, (e.target as HTMLSelectElement).value || '');
        renderAuthPanel();
        updateRequestPreview();
      });
      selectorWrap.appendChild(select);
      fields.appendChild(selectorWrap);
    }

    const schemesToRender = selectedScheme
      ? [selectedScheme]
      : operationSchemeOptions.length
        ? operationSchemeOptions
        : schemeNames;

    for (const schemeName of schemesToRender) {
      const scheme = authSchemes[schemeName] || {};
      if (!authState[schemeName]) authState[schemeName] = {};
      const state = authState[schemeName];
      const type = (scheme.type || '').toLowerCase();
      const httpScheme = (scheme.scheme || '').toLowerCase();
      const card = makeSchemeCard(getAuthSchemeDisplayLabel(schemeName), schemeName);
      const persistAuthChange = function (nextValue: string) {
        rememberAutoAuthPreference(op, schemeName);
        return nextValue;
      };

      if (type === 'http' && httpScheme === 'basic') {
        card.appendChild(
          makeField(
            'Username',
            makeInput('Username', state.username, function (e) {
              authState[schemeName].username = persistAuthChange((e.target as HTMLInputElement).value);
              saveAuthState();
              updateRequestPreview();
            })
          )
        );
        card.appendChild(
          makeField(
            'Password',
            makeInput(
              'Password',
              state.password,
              function (e) {
                authState[schemeName].password = persistAuthChange((e.target as HTMLInputElement).value);
                saveAuthState();
                updateRequestPreview();
              },
              'password'
            )
          )
        );
      } else if (type === 'apikey') {
        const paramName = scheme.name || 'key';
        const location = (scheme.in || 'header').toLowerCase();
        card.appendChild(
          makeField(
            'API Key',
            makeInput(`${paramName} (${location})`, state.value, function (e) {
              authState[schemeName].value = persistAuthChange((e.target as HTMLInputElement).value);
              saveAuthState();
              updateRequestPreview();
            })
          )
        );
      } else if (type === 'oauth2') {
        card.appendChild(
          makeField(
            'Access Token',
            makeInput('OAuth2 access token…', state.token, function (e) {
              authState[schemeName].token = persistAuthChange((e.target as HTMLInputElement).value);
              saveAuthState();
              updateRequestPreview();
            })
          )
        );
      } else if (type === 'openidconnect') {
        card.appendChild(
          makeField(
            'ID Token / Access Token',
            makeInput('OpenID Connect token…', state.token, function (e) {
              authState[schemeName].token = persistAuthChange((e.target as HTMLInputElement).value);
              saveAuthState();
              updateRequestPreview();
            })
          )
        );
      } else if (type === 'http' && httpScheme === 'digest') {
        card.appendChild(
          makeField(
            'Digest Credential',
            makeInput('Digest token…', state.token, function (e) {
              authState[schemeName].token = persistAuthChange((e.target as HTMLInputElement).value);
              saveAuthState();
              updateRequestPreview();
            })
          )
        );
      } else if (type === 'http' && httpScheme === 'bearer') {
        card.appendChild(
          makeField(
            'Bearer Token',
            makeInput('Bearer token…', state.token, function (e) {
              authState[schemeName].token = persistAuthChange((e.target as HTMLInputElement).value);
              saveAuthState();
              updateRequestPreview();
            })
          )
        );
      } else if (type === 'mutualtls') {
        const hint = document.createElement('p');
        hint.className = 'text-xs opacity-70 leading-relaxed';
        hint.textContent = 'Configured by your client certificate. No token input required.';
        card.appendChild(hint);
      } else {
        card.appendChild(
          makeField(
            'Token',
            makeInput('Token…', state.token, function (e) {
              authState[schemeName].token = persistAuthChange((e.target as HTMLInputElement).value);
              saveAuthState();
              updateRequestPreview();
            })
          )
        );
      }
      fields.appendChild(card);
    }
  }

  let authPanelOpen = true;
  const authToggle = getElement('auth-toggle');
  if (authToggle) {
    authToggle.addEventListener('click', function () {
      authPanelOpen = !authPanelOpen;
      const fieldsEl = getElement('auth-fields');
      const chevron = getElement('auth-chevron');
      if (fieldsEl) fieldsEl.classList.toggle('hidden', !authPanelOpen);
      if (chevron) chevron.style.transform = authPanelOpen ? '' : 'rotate(-90deg)';
    });
  }

  // Restore selected operation from URL hash, or set hash for the default selection
  const initMatch = findOpByHash(window.location.hash);
  if (initMatch) {
    selected = initMatch;
  } else if (selected) {
    history.replaceState(null, '', getOpHash(selected));
  }

  window.addEventListener('popstate', function () {
    const match = findOpByHash(window.location.hash);
    if (match) {
      selected = match;
      renderSidebar();
      renderEndpoint();
    }
  });

  applyThemeFromStorage();
  setMobileSidebarOpen(false);
  renderAuthPanel();
  renderSidebar();
  renderEndpoint();
}

main();
