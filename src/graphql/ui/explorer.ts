/**
 * Vector first-party zero-CDN GraphQL Query Explorer browser client (VEC-54).
 *
 * Pure vanilla TypeScript with zero runtime dependencies. All pure logic
 * (lexer, formatter, introspection indexer, operation builder, autocomplete,
 * SDL printer, cURL builder, escaping) lives in `./lib.ts`.
 */
import {
  buildBasicAuthHeader,
  buildGraphQLCurl,
  buildOperationFromField,
  buildVariablesForDocument,
  type ExplorerGraphQLError,
  escapeAttr,
  escapeHtml,
  explorerStorageKey,
  extractOperationNames,
  formatByteSize,
  formatGraphQL,
  formatTypeRef,
  type GraphQLCompletion,
  getGraphQLCompletions,
  highlightGraphQL,
  highlightJson,
  INTROSPECTION_QUERY,
  type IndexedField,
  type IndexedSchema,
  type IndexedType,
  type IntrospectionField,
  type IntrospectionType,
  indexIntrospectionSchema,
  isSensitiveHeader,
  type ParsedExplorerResponse,
  parseGraphQLHttpResponse,
  renderIntrospectionToSDL,
  renderJsonTreeHtml,
  resolveEndpointUrl,
  type SchemaTab,
  searchSchema,
  unwrapTypeRef,
} from './lib';

type AuthMode = 'none' | 'bearer' | 'apikey' | 'basic';
type DrawerTab = 'variables' | 'headers' | 'auth' | 'history';
type ResponseView = 'tree' | 'raw' | 'headers';

interface HeaderRow {
  key: string;
  value: string;
  enabled: boolean;
}

interface AuthState {
  mode: AuthMode;
  token: string;
  apiKeyHeader: string;
  apiKeyValue: string;
  username: string;
  password: string;
}

interface ExplorerTabState {
  id: string;
  title: string;
  query: string;
  variables: string;
  operationName: string;
}

interface HistoryItem {
  id: string;
  timestamp: number;
  operationName: string;
  query: string;
  variables: string;
  status: number;
  latencyMs: number;
}

// Persisted settings, each stored per endpoint under `explorerStorageKey(name, endpointPath)` (VEC-104).
const PERSIST_CREDS_KEY = 'persist-creds';
const STORED_AUTH_KEY = 'auth';
const STORED_HEADERS_KEY = 'headers';
const HISTORY_ENABLED_KEY = 'history-enabled';
const STORED_HISTORY_KEY = 'history';
const SCHEMA_PAGE_SIZE = 100;
const MAX_HISTORY_ITEMS = 50;
const AUTO_CLOSE_PAIRS: Record<string, string> = {
  '{': '}',
  '(': ')',
  '[': ']',
  '"': '"',
};

function getEl<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function applyThemeFromStorage(): void {
  const stored = readStorage('theme');
  const prefersDark =
    stored === null &&
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  if (stored === 'dark' || prefersDark) {
    document.documentElement?.classList?.add('dark');
  } else {
    document.documentElement?.classList?.remove('dark');
  }
}

/**
 * Removes the keys earlier versions stored these settings under, shared by every Explorer on the
 * origin, so one endpoint's history and saved credentials never show up on another.
 */
function removeOriginWideStorage(): void {
  for (const name of [
    PERSIST_CREDS_KEY,
    STORED_AUTH_KEY,
    STORED_HEADERS_KEY,
    HISTORY_ENABLED_KEY,
    STORED_HISTORY_KEY,
  ]) {
    try {
      localStorage.removeItem(`vector-gql-${name}-v1`);
    } catch {
      // Ignore storage restrictions.
    }
  }
}

function main(): void {
  applyThemeFromStorage();
  removeOriginWideStorage();
  const queryInput = getEl<HTMLTextAreaElement>('query-input');
  const queryHighlight = getEl<HTMLPreElement>('query-highlight');
  const editorGutter = getEl<HTMLPreElement>('editor-gutter');
  if (!queryInput || !queryHighlight || !editorGutter) {
    return;
  }
  bootExplorer(queryInput, queryHighlight, editorGutter);
}

function bootExplorer(
  queryInput: HTMLTextAreaElement,
  queryHighlight: HTMLPreElement,
  editorGutter: HTMLPreElement
): void {
  function writeStorage(key: string, value: string): void {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Ignore storage quota or private-mode restrictions.
    }
  }

  function removeStorage(key: string): void {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage restrictions.
    }
  }

  function parseDefaultHeadersAttr(raw: string | undefined): HeaderRow[] {
    if (!raw || raw.trim().length === 0) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
      const rows: HeaderRow[] = [];
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string') {
          rows.push({ key, value, enabled: true });
        }
      }
      return rows;
    } catch {
      return [];
    }
  }

  function fallbackCopy(text: string, onDone: () => void): void {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.className = 'fixed opacity-0 pointer-events-none';
    document.body?.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      onDone();
    } catch {
      // Ignore clipboard fallback failures.
    }
    ta.remove();
  }

  function copyText(text: string, button: HTMLButtonElement | null, label = 'Copy'): void {
    const markCopied = (): void => {
      if (!button) return;
      const prev = button.textContent ?? label;
      button.textContent = 'Copied';
      window.setTimeout(() => {
        button.textContent = prev;
      }, 1400);
    };
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      void navigator.clipboard.writeText(text).then(markCopied, () => fallbackCopy(text, markCopied));
    } else {
      fallbackCopy(text, markCopied);
    }
  }

  function isIndexedField(item: IndexedField | IndexedType): item is IndexedField {
    return 'field' in item;
  }

  const scriptEl = document.currentScript as HTMLScriptElement | null;
  const configuredEndpoint = scriptEl?.dataset.endpoint || '/graphql';
  const configuredExplorerPath = scriptEl?.dataset.explorerPath || '';
  const defaultHeaders = parseDefaultHeadersAttr(scriptEl?.dataset.headers);
  const endpointPath = resolveEndpointUrl(
    configuredEndpoint,
    typeof window !== 'undefined' ? window.location.pathname : '/',
    configuredExplorerPath || undefined
  );

  // History and saved credentials belong to this endpoint: two Explorers on one origin must not share them.
  const scoped = (name: string): string => explorerStorageKey(name, endpointPath);

  const endpointBadge = getEl('endpoint-badge');
  if (endpointBadge) {
    endpointBadge.textContent = `POST ${endpointPath}`;
    endpointBadge.title = endpointPath;
  }

  // Persistent opt-in flags (both strictly OFF by default).
  let persistCreds = readStorage(scoped(PERSIST_CREDS_KEY)) === 'true';
  let historyEnabled = readStorage(scoped(HISTORY_ENABLED_KEY)) === 'true';

  let authState: AuthState = {
    mode: 'none',
    token: '',
    apiKeyHeader: 'X-API-Key',
    apiKeyValue: '',
    username: '',
    password: '',
  };

  let headerRows: HeaderRow[] = defaultHeaders.length > 0 ? [...defaultHeaders] : [];
  let historyItems: HistoryItem[] = [];

  if (persistCreds) {
    const savedAuth = readStorage(scoped(STORED_AUTH_KEY));
    if (savedAuth) {
      try {
        const parsed = JSON.parse(savedAuth) as Partial<AuthState>;
        authState = { ...authState, ...parsed };
      } catch {
        // Ignore corrupt stored state.
      }
    }
    const savedHeaders = readStorage(scoped(STORED_HEADERS_KEY));
    if (savedHeaders) {
      try {
        const parsed = JSON.parse(savedHeaders) as unknown;
        if (Array.isArray(parsed)) {
          headerRows = parsed.filter(
            (r): r is HeaderRow =>
              typeof r === 'object' &&
              r !== null &&
              typeof (r as HeaderRow).key === 'string' &&
              typeof (r as HeaderRow).value === 'string'
          );
        }
      } catch {
        // Ignore corrupt stored state.
      }
    }
  }

  if (historyEnabled) {
    const savedHist = readStorage(scoped(STORED_HISTORY_KEY));
    if (savedHist) {
      try {
        const parsed = JSON.parse(savedHist) as unknown;
        if (Array.isArray(parsed)) {
          const valid: HistoryItem[] = [];
          for (const entry of parsed) {
            if (
              typeof entry === 'object' &&
              entry !== null &&
              typeof (entry as HistoryItem).id === 'string' &&
              typeof (entry as HistoryItem).query === 'string' &&
              typeof (entry as HistoryItem).variables === 'string' &&
              typeof (entry as HistoryItem).operationName === 'string' &&
              typeof (entry as HistoryItem).status === 'number' &&
              Number.isFinite((entry as HistoryItem).status) &&
              typeof (entry as HistoryItem).latencyMs === 'number' &&
              Number.isFinite((entry as HistoryItem).latencyMs) &&
              typeof (entry as HistoryItem).timestamp === 'number' &&
              Number.isFinite((entry as HistoryItem).timestamp)
            ) {
              valid.push(entry as HistoryItem);
              if (valid.length >= MAX_HISTORY_ITEMS) break;
            }
          }
          historyItems = valid;
        }
      } catch {
        // Ignore corrupt history.
      }
    }
  }

  let tabCounter = 1;
  const tabs: ExplorerTabState[] = [
    {
      id: 'tab-1',
      title: 'Query 1',
      query: 'query {\n  __typename\n}',
      variables: '{}',
      operationName: '',
    },
  ];
  let activeTabId = 'tab-1';

  let indexedSchema: IndexedSchema | null = null;
  let activeSchemaTab: SchemaTab = 'queries';
  let schemaSearchText = '';
  let schemaVisibleLimit = SCHEMA_PAGE_SIZE;
  let drilldownStack: string[] = [];

  let activeResponseView: ResponseView = 'tree';
  let lastParsedResponse: ParsedExplorerResponse | null = null;
  let lastResponseHeaders: Array<[string, string]> = [];
  let isRunning = false;

  let autocompleteItems: GraphQLCompletion[] = [];
  let autocompleteIndex = 0;
  let autocompleteStartOffset = 0;

  const variablesInput = getEl<HTMLTextAreaElement>('variables-input');
  const variablesStatus = getEl('variables-status');
  const operationSelect = getEl<HTMLSelectElement>('operation-select');
  const autocompletePopup = getEl('autocomplete-popup');
  const schemaContent = getEl('schema-content');
  const schemaBreadcrumbs = getEl('schema-breadcrumbs');
  const schemaBanner = getEl('schema-banner');
  const schemaSearchInput = getEl<HTMLInputElement>('schema-search');
  const respErrors = getEl('resp-errors');
  const respTree = getEl('resp-tree');
  const respRaw = getEl('resp-raw');
  const respHeaders = getEl('resp-headers');
  const respEmpty = getEl('resp-empty');
  const respStatus = getEl('resp-status');
  const respLatency = getEl('resp-latency');
  const respSize = getEl('resp-size');

  function getActiveTab(): ExplorerTabState {
    return tabs.find((t) => t.id === activeTabId) ?? (tabs[0] as ExplorerTabState);
  }

  function saveCredsIfOptedIn(): void {
    if (persistCreds) {
      writeStorage(scoped(PERSIST_CREDS_KEY), 'true');
      writeStorage(scoped(STORED_AUTH_KEY), JSON.stringify(authState));
      writeStorage(scoped(STORED_HEADERS_KEY), JSON.stringify(headerRows));
    } else {
      removeStorage(scoped(PERSIST_CREDS_KEY));
      removeStorage(scoped(STORED_AUTH_KEY));
      removeStorage(scoped(STORED_HEADERS_KEY));
    }
  }

  function saveHistoryIfOptedIn(): void {
    if (historyEnabled) {
      writeStorage(scoped(HISTORY_ENABLED_KEY), 'true');
      writeStorage(scoped(STORED_HISTORY_KEY), JSON.stringify(historyItems.slice(0, MAX_HISTORY_ITEMS)));
    } else {
      removeStorage(scoped(HISTORY_ENABLED_KEY));
      removeStorage(scoped(STORED_HISTORY_KEY));
    }
  }

  function collectRequestHeaders(includeAuth = true): Record<string, string> {
    const out: Record<string, string> = {};
    for (const row of headerRows) {
      const key = row.key.trim();
      if (row.enabled && key.length > 0) {
        out[key] = row.value;
      }
    }
    if (includeAuth) {
      if (authState.mode === 'bearer' && authState.token.trim().length > 0) {
        out.Authorization = `Bearer ${authState.token.trim()}`;
      } else if (
        authState.mode === 'apikey' &&
        authState.apiKeyHeader.trim().length > 0 &&
        authState.apiKeyValue.length > 0
      ) {
        out[authState.apiKeyHeader.trim()] = authState.apiKeyValue;
      } else if (authState.mode === 'basic' && (authState.username.length > 0 || authState.password.length > 0)) {
        out.Authorization = buildBasicAuthHeader(authState.username, authState.password);
      }
    }
    return out;
  }

  function parseVariables(): { ok: true; value: Record<string, unknown> | undefined } | { ok: false; error: string } {
    const raw = (variablesInput?.value ?? '').trim();
    if (raw.length === 0) {
      return { ok: true, value: undefined };
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ok: false, error: 'Variables must be a JSON object' };
      }
      return { ok: true, value: parsed as Record<string, unknown> };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
    }
  }

  function updateVariablesStatus(): void {
    if (!variablesStatus) return;
    const res = parseVariables();
    if (res.ok) {
      variablesStatus.textContent = 'Valid JSON';
      variablesStatus.className = 'font-mono text-emerald-600 dark:text-emerald-400';
    } else {
      variablesStatus.textContent = res.error;
      variablesStatus.className = 'font-mono text-red-600 dark:text-red-400';
    }
  }

  function syncEditorOverlay(): void {
    if (!queryInput || !queryHighlight || !editorGutter) return;
    const text = queryInput.value;
    queryHighlight.innerHTML = `${highlightGraphQL(text)}\n`;

    const lineCount = text.split('\n').length;
    const nums: string[] = [];
    for (let i = 1; i <= lineCount; i += 1) {
      nums.push(String(i));
    }
    editorGutter.textContent = nums.join('\n');

    queryHighlight.scrollTop = queryInput.scrollTop;
    queryHighlight.scrollLeft = queryInput.scrollLeft;
    editorGutter.scrollTop = queryInput.scrollTop;

    const tab = getActiveTab();
    tab.query = text;
    updateOperationSelector(text);
  }

  function updateOperationSelector(text: string): void {
    if (!operationSelect) return;
    const names = extractOperationNames(text);
    const tab = getActiveTab();
    if (names.length <= 1) {
      operationSelect.classList.add('hidden');
      tab.operationName = names[0] ?? '';
      return;
    }
    operationSelect.classList.remove('hidden');
    if (!names.includes(tab.operationName)) {
      tab.operationName = names[0] ?? '';
    }
    operationSelect.innerHTML = names
      .map(
        (name) =>
          `<option value="${escapeAttr(name)}"${name === tab.operationName ? ' selected' : ''}>${escapeHtml(name)}</option>`
      )
      .join('');
  }

  function renderQueryTabs(): void {
    const container = getEl('query-tabs');
    if (!container) return;
    const items = tabs
      .map((tab) => {
        const active = tab.id === activeTabId;
        const cls = active
          ? 'bg-light-bg dark:bg-dark-bg border-brand text-brand font-semibold'
          : 'border-light-border dark:border-dark-border opacity-75 hover:opacity-100';
        const closeBtn =
          tabs.length > 1
            ? `<button data-close-tab="${escapeAttr(tab.id)}" class="ml-1 opacity-55 hover:opacity-100" aria-label="Close Tab">&times;</button>`
            : '';
        return `<div data-select-tab="${escapeAttr(tab.id)}" class="flex items-center gap-1 px-2.5 py-1 text-xs rounded border cursor-pointer flex-shrink-0 ${cls}"><span>${escapeHtml(tab.title)}</span>${closeBtn}</div>`;
      })
      .join('');
    container.innerHTML = `${items}<button id="add-tab-btn" class="px-2 py-1 text-xs rounded border border-light-border dark:border-dark-border hover:border-brand/60 flex-shrink-0" title="New Query Tab">+</button>`;

    container.querySelectorAll<HTMLElement>('[data-select-tab]').forEach((el) => {
      el.addEventListener('click', (evt) => {
        const target = evt.target as HTMLElement | null;
        if (target?.dataset.closeTab) return;
        const id = el.dataset.selectTab;
        if (id) selectTab(id);
      });
    });
    container.querySelectorAll<HTMLElement>('[data-close-tab]').forEach((btn) => {
      btn.addEventListener('click', (evt) => {
        evt.stopPropagation();
        const id = btn.dataset.closeTab;
        if (id) closeTab(id);
      });
    });
    getEl('add-tab-btn')?.addEventListener('click', () => {
      tabCounter += 1;
      const newTab: ExplorerTabState = {
        id: `tab-${String(tabCounter)}`,
        title: `Query ${String(tabCounter)}`,
        query: 'query {\n  __typename\n}',
        variables: '{}',
        operationName: '',
      };
      tabs.push(newTab);
      selectTab(newTab.id);
    });
  }

  function selectTab(id: string): void {
    activeTabId = id;
    const tab = getActiveTab();
    if (queryInput) queryInput.value = tab.query;
    if (variablesInput) variablesInput.value = tab.variables;
    renderQueryTabs();
    syncEditorOverlay();
    updateVariablesStatus();
  }

  function closeTab(id: string): void {
    if (tabs.length <= 1) return;
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    tabs.splice(idx, 1);
    if (activeTabId === id) {
      const next = tabs[Math.max(0, idx - 1)] ?? tabs[0];
      if (next) activeTabId = next.id;
    }
    selectTab(activeTabId);
  }

  function hideAutocomplete(): void {
    autocompleteItems = [];
    autocompletePopup?.classList.add('hidden');
  }

  function computeWordStart(text: string, offset: number): number {
    let pos = offset;
    while (pos > 0) {
      const ch = text.charAt(pos - 1);
      if (/[A-Za-z0-9_@]/.test(ch)) {
        pos -= 1;
      } else {
        break;
      }
    }
    return pos;
  }

  function renderAutocomplete(): void {
    if (!autocompletePopup || autocompleteItems.length === 0) {
      hideAutocomplete();
      return;
    }
    autocompletePopup.innerHTML = autocompleteItems
      .map((item, idx) => {
        const activeCls =
          idx === autocompleteIndex ? 'bg-brand/15 text-brand' : 'hover:bg-black/5 dark:hover:bg-white/5';
        const detail = item.detail
          ? `<span class="font-mono text-[10px] opacity-60">${escapeHtml(item.detail)}</span>`
          : '';
        return `<button type="button" data-ac-idx="${String(idx)}" class="w-full px-2.5 py-1.5 text-left flex items-center justify-between gap-2 ${activeCls}"><span class="font-mono truncate">${escapeHtml(item.label)}</span>${detail}</button>`;
      })
      .join('');

    autocompletePopup.classList.remove('hidden');

    autocompletePopup.querySelectorAll<HTMLButtonElement>('[data-ac-idx]').forEach((btn) => {
      btn.addEventListener('mousedown', (evt) => {
        evt.preventDefault();
        const idx = Number(btn.dataset.acIdx);
        applyAutocomplete(idx);
      });
    });
  }

  function triggerAutocomplete(explicit = false): void {
    if (!queryInput) return;
    const pos = queryInput.selectionStart;
    if (pos !== queryInput.selectionEnd) {
      hideAutocomplete();
      return;
    }
    const items = getGraphQLCompletions(indexedSchema, queryInput.value, pos, 24);
    if (items.length === 0) {
      hideAutocomplete();
      return;
    }
    const wordStart = computeWordStart(queryInput.value, pos);
    const typed = queryInput.value.slice(wordStart, pos);
    if (!explicit && typed.length === 0) {
      hideAutocomplete();
      return;
    }
    autocompleteItems = items;
    autocompleteIndex = 0;
    autocompleteStartOffset = wordStart;
    renderAutocomplete();
  }

  function applyAutocomplete(index: number): void {
    if (!queryInput) return;
    const item = autocompleteItems[index];
    if (!item) return;
    const endPos = queryInput.selectionStart;
    const before = queryInput.value.slice(0, autocompleteStartOffset);
    const after = queryInput.value.slice(endPos);
    queryInput.value = `${before}${item.insertText}${after}`;
    const nextCursor = before.length + item.insertText.length;
    queryInput.setSelectionRange(nextCursor, nextCursor);
    hideAutocomplete();
    syncEditorOverlay();
    queryInput.focus();
  }

  function jumpToLocation(line: number, column: number): void {
    if (!queryInput) return;
    const lines = queryInput.value.split('\n');
    const targetLine = Math.max(1, Math.min(line, lines.length));
    let offset = 0;
    for (let i = 0; i < targetLine - 1; i += 1) {
      offset += (lines[i]?.length ?? 0) + 1;
    }
    const lineText = lines[targetLine - 1] ?? '';
    offset += Math.max(0, Math.min(column - 1, lineText.length));
    queryInput.focus();
    queryInput.setSelectionRange(offset, Math.min(offset + 1, queryInput.value.length));
    queryInput.scrollTop = Math.max(0, (targetLine - 3) * 20);
    syncEditorOverlay();
  }

  function renderSchemaTabsState(): void {
    const container = getEl('schema-tabs');
    if (!container) return;
    const hasSubs = (indexedSchema?.subscriptions.length ?? 0) > 0;
    const tabsSpec: Array<{ id: SchemaTab; label: string; count: number }> = [
      { id: 'queries', label: 'Queries', count: indexedSchema?.queries.length ?? 0 },
      { id: 'mutations', label: 'Mutations', count: indexedSchema?.mutations.length ?? 0 },
      ...(hasSubs
        ? [{ id: 'subscriptions' as const, label: 'Subs', count: indexedSchema?.subscriptions.length ?? 0 }]
        : []),
      { id: 'types', label: 'Types', count: indexedSchema?.types.length ?? 0 },
    ];
    container.innerHTML = tabsSpec
      .map((t) => {
        const active = t.id === activeSchemaTab && drilldownStack.length === 0;
        const cls = active
          ? 'bg-brand text-white'
          : 'bg-light-bg dark:bg-dark-bg border border-light-border dark:border-dark-border opacity-80 hover:opacity-100';
        return `<button type="button" data-schema-tab="${t.id}" class="px-2 py-1 rounded text-[11px] font-medium transition-colors ${cls}">${escapeHtml(t.label)} <span class="opacity-70">(${String(t.count)})</span></button>`;
      })
      .join('');
    container.querySelectorAll<HTMLButtonElement>('[data-schema-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.schemaTab as SchemaTab | undefined;
        if (!next) return;
        activeSchemaTab = next;
        drilldownStack = [];
        schemaVisibleLimit = SCHEMA_PAGE_SIZE;
        renderSchemaExplorer();
      });
    });
  }

  function openTypeDrilldown(typeName: string): void {
    if (!indexedSchema || !indexedSchema.typesByName.has(typeName)) return;
    if (drilldownStack[drilldownStack.length - 1] !== typeName) {
      drilldownStack.push(typeName);
    }
    renderSchemaExplorer();
  }

  function insertFieldOperation(opType: 'query' | 'mutation' | 'subscription', field: IntrospectionField): void {
    if (!indexedSchema || !queryInput) return;
    const built = buildOperationFromField(indexedSchema, opType, field);
    const tab = getActiveTab();
    tab.query = built.query;
    tab.variables = built.variablesJson;
    tab.operationName = built.operationName;
    tab.title = field.name;
    queryInput.value = built.query;
    if (variablesInput) variablesInput.value = built.variablesJson;
    renderQueryTabs();
    syncEditorOverlay();
    updateVariablesStatus();
  }

  function renderTypeDetail(typeObj: IntrospectionType): void {
    if (!schemaContent || !schemaBreadcrumbs) return;
    schemaBreadcrumbs.classList.remove('hidden');
    const crumbs = [
      `<button type="button" data-crumb="-1" class="text-brand hover:underline">Schema</button>`,
      ...drilldownStack.map(
        (name, idx) =>
          `<span class="opacity-45">/</span><button type="button" data-crumb="${String(idx)}" class="${idx === drilldownStack.length - 1 ? 'font-semibold' : 'text-brand hover:underline'}">${escapeHtml(name)}</button>`
      ),
    ];
    schemaBreadcrumbs.innerHTML = crumbs.join('');
    schemaBreadcrumbs.querySelectorAll<HTMLButtonElement>('[data-crumb]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.crumb);
        drilldownStack = idx < 0 ? [] : drilldownStack.slice(0, idx + 1);
        renderSchemaExplorer();
      });
    });

    const parts: string[] = [
      `<div class="p-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg space-y-1">`,
      `<div class="flex items-center gap-2"><span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-brand-soft text-brand-deep dark:bg-brand/20 dark:text-brand">${escapeHtml(typeObj.kind)}</span><span class="font-mono font-semibold text-sm">${escapeHtml(typeObj.name)}</span></div>`,
      typeObj.description
        ? `<p class="text-[11px] opacity-75 leading-relaxed">${escapeHtml(typeObj.description)}</p>`
        : '',
      `</div>`,
    ];

    const isQueryRoot = typeObj.name === indexedSchema?.queryTypeName;
    const isMutationRoot = typeObj.name === indexedSchema?.mutationTypeName;
    const isSubRoot = typeObj.name === indexedSchema?.subscriptionTypeName;

    if (typeObj.fields && typeObj.fields.length > 0) {
      parts.push(`<div class="pt-2 text-[10px] font-semibold uppercase tracking-wider opacity-55">Fields</div>`);
      for (const f of typeObj.fields) {
        const retText = formatTypeRef(f.type);
        const retNamed = unwrapTypeRef(f.type)?.name ?? '';
        const depBadge = f.isDeprecated
          ? `<span class="px-1 py-0.5 rounded text-[10px] bg-amber-500/15 text-amber-600 dark:text-amber-400" title="${escapeAttr(f.deprecationReason ?? 'Deprecated')}">deprecated</span>`
          : '';
        const argsHtml =
          f.args.length > 0
            ? `<div class="pl-2 mt-1 space-y-0.5 text-[11px] opacity-80">${f.args
                .map((a) => {
                  const argTarget = unwrapTypeRef(a.type)?.name ?? '';
                  return `<div class="font-mono">${escapeHtml(a.name)}: <button type="button" data-goto-type="${escapeAttr(argTarget)}" class="text-brand hover:underline">${escapeHtml(formatTypeRef(a.type))}</button></div>`;
                })
                .join('')}</div>`
            : '';
        const opKind = isQueryRoot ? 'query' : isMutationRoot ? 'mutation' : isSubRoot ? 'subscription' : '';
        const insertBtn = opKind
          ? `<button type="button" data-insert-op="${opKind}" data-insert-field="${escapeAttr(f.name)}" class="px-1.5 py-0.5 text-[10px] rounded bg-brand/15 text-brand hover:bg-brand hover:text-white transition-colors">+ Query</button>`
          : '';
        parts.push(
          `<div class="p-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg space-y-1">
            <div class="flex items-center justify-between gap-1">
              <div class="font-mono min-w-0 truncate"><span class="font-semibold">${escapeHtml(f.name)}</span>: <button type="button" data-goto-type="${escapeAttr(retNamed)}" class="text-brand hover:underline">${escapeHtml(retText)}</button></div>
              <div class="flex items-center gap-1 flex-shrink-0">${depBadge}${insertBtn}</div>
            </div>
            ${f.description ? `<p class="text-[11px] opacity-70">${escapeHtml(f.description)}</p>` : ''}
            ${argsHtml}
          </div>`
        );
      }
    }

    if (typeObj.inputFields && typeObj.inputFields.length > 0) {
      parts.push(`<div class="pt-2 text-[10px] font-semibold uppercase tracking-wider opacity-55">Input Fields</div>`);
      for (const f of typeObj.inputFields) {
        const retNamed = unwrapTypeRef(f.type)?.name ?? '';
        parts.push(
          `<div class="p-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg">
            <div class="font-mono"><span class="font-semibold">${escapeHtml(f.name)}</span>: <button type="button" data-goto-type="${escapeAttr(retNamed)}" class="text-brand hover:underline">${escapeHtml(formatTypeRef(f.type))}</button></div>
            ${f.description ? `<p class="text-[11px] opacity-70 mt-0.5">${escapeHtml(f.description)}</p>` : ''}
          </div>`
        );
      }
    }

    if (typeObj.enumValues && typeObj.enumValues.length > 0) {
      parts.push(`<div class="pt-2 text-[10px] font-semibold uppercase tracking-wider opacity-55">Enum Values</div>`);
      for (const ev of typeObj.enumValues) {
        parts.push(
          `<div class="p-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg font-mono">${escapeHtml(ev.name)}${ev.isDeprecated ? ' <span class="text-amber-500 text-[10px]">(deprecated)</span>' : ''}</div>`
        );
      }
    }

    if (typeObj.possibleTypes && typeObj.possibleTypes.length > 0) {
      parts.push(
        `<div class="pt-2 text-[10px] font-semibold uppercase tracking-wider opacity-55">Possible Types</div>`
      );
      for (const pt of typeObj.possibleTypes) {
        if (!pt.name) continue;
        parts.push(
          `<button type="button" data-goto-type="${escapeAttr(pt.name)}" class="w-full text-left p-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg font-mono text-brand hover:underline">${escapeHtml(pt.name)}</button>`
        );
      }
    }

    schemaContent.innerHTML = parts.join('');
    bindSchemaContentClicks();
  }

  function bindSchemaContentClicks(): void {
    if (!schemaContent) return;
    schemaContent.querySelectorAll<HTMLButtonElement>('[data-goto-type]').forEach((btn) => {
      btn.addEventListener('click', (evt) => {
        evt.stopPropagation();
        const name = btn.dataset.gotoType;
        if (name) openTypeDrilldown(name);
      });
    });
    schemaContent.querySelectorAll<HTMLButtonElement>('[data-insert-field]').forEach((btn) => {
      btn.addEventListener('click', (evt) => {
        evt.stopPropagation();
        if (!indexedSchema) return;
        const fieldName = btn.dataset.insertField;
        const opKind = (btn.dataset.insertOp || 'query') as 'query' | 'mutation' | 'subscription';
        const list =
          opKind === 'mutation'
            ? indexedSchema.mutations
            : opKind === 'subscription'
              ? indexedSchema.subscriptions
              : indexedSchema.queries;
        const found = list.find((item) => item.name === fieldName);
        if (found) insertFieldOperation(opKind, found.field);
      });
    });
  }

  function renderSchemaExplorer(): void {
    renderSchemaTabsState();
    if (!schemaContent || !schemaBreadcrumbs) return;

    if (!indexedSchema) {
      schemaBreadcrumbs.classList.add('hidden');
      schemaContent.innerHTML = `<div class="p-3 text-center opacity-55">Schema unavailable.</div>`;
      return;
    }

    if (drilldownStack.length > 0) {
      const currentName = drilldownStack[drilldownStack.length - 1];
      const typeObj = currentName ? indexedSchema.typesByName.get(currentName) : undefined;
      if (typeObj) {
        renderTypeDetail(typeObj);
        return;
      }
      drilldownStack = [];
    }

    schemaBreadcrumbs.classList.add('hidden');
    const result = searchSchema(indexedSchema, {
      tab: activeSchemaTab,
      query: schemaSearchText,
      offset: 0,
      limit: schemaVisibleLimit,
    });

    if (result.items.length === 0) {
      schemaContent.innerHTML = `<div class="p-3 text-center opacity-55">No matching ${escapeHtml(activeSchemaTab)}.</div>`;
      return;
    }

    const opKind: 'query' | 'mutation' | 'subscription' =
      activeSchemaTab === 'mutations' ? 'mutation' : activeSchemaTab === 'subscriptions' ? 'subscription' : 'query';

    const rows = result.items.map((item) => {
      if (isIndexedField(item)) {
        const dep = item.isDeprecated
          ? `<span class="px-1 py-0.5 rounded text-[10px] bg-amber-500/15 text-amber-600 dark:text-amber-400">deprecated</span>`
          : '';
        return `<div class="p-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg hover:border-brand/50 transition-colors space-y-1">
          <div class="flex items-center justify-between gap-1">
            <button type="button" data-insert-op="${opKind}" data-insert-field="${escapeAttr(item.name)}" class="font-mono font-semibold text-left truncate hover:text-brand" title="Click to generate operation">${escapeHtml(item.name)}</button>
            <div class="flex items-center gap-1 flex-shrink-0">
              ${dep}
              <button type="button" data-insert-op="${opKind}" data-insert-field="${escapeAttr(item.name)}" class="px-1.5 py-0.5 text-[10px] rounded bg-brand/15 text-brand hover:bg-brand hover:text-white transition-colors">+</button>
            </div>
          </div>
          <div class="font-mono text-[11px] opacity-75 truncate">→ <button type="button" data-goto-type="${escapeAttr(item.namedReturnType)}" class="text-brand hover:underline">${escapeHtml(item.returnType)}</button></div>
          ${item.description ? `<p class="text-[11px] opacity-65 line-clamp-2">${escapeHtml(item.description)}</p>` : ''}
        </div>`;
      }
      return `<button type="button" data-goto-type="${escapeAttr(item.name)}" class="w-full text-left p-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg hover:border-brand/50 transition-colors flex items-center justify-between gap-2">
        <span class="font-mono font-medium truncate">${escapeHtml(item.name)}</span>
        <span class="px-1.5 py-0.5 rounded text-[10px] font-mono opacity-65 bg-black/5 dark:bg-white/5 flex-shrink-0">${escapeHtml(item.kind)}</span>
      </button>`;
    });

    if (result.hasMore) {
      const remaining = result.total - result.items.length;
      rows.push(
        `<button id="schema-load-more" type="button" class="w-full py-1.5 text-center rounded border border-light-border dark:border-dark-border hover:border-brand text-brand font-medium">Load more (${String(remaining)} remaining)</button>`
      );
    }

    schemaContent.innerHTML = rows.join('');
    bindSchemaContentClicks();
    getEl('schema-load-more')?.addEventListener('click', () => {
      schemaVisibleLimit += SCHEMA_PAGE_SIZE;
      renderSchemaExplorer();
    });
  }

  function showSchemaBanner(message: string): void {
    if (!schemaBanner) return;
    schemaBanner.classList.remove('hidden');
    schemaBanner.innerHTML = `<div class="font-medium text-amber-700 dark:text-amber-300">${escapeHtml(message)}</div><p class="opacity-75">You can still write and execute GraphQL operations manually.</p>`;
  }

  function hideSchemaBanner(): void {
    schemaBanner?.classList.add('hidden');
  }

  async function loadIntrospectionSchema(): Promise<void> {
    hideSchemaBanner();
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/graphql-response+json, application/json',
        ...collectRequestHeaders(),
      };
      const response = await fetch(endpointPath, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ query: INTROSPECTION_QUERY, operationName: 'IntrospectionQuery' }),
      });
      const text = await response.text();
      const parsed = parseGraphQLHttpResponse(text, response.headers.get('content-type'), response.status);
      if (parsed.kind === 'graphql') {
        const idx = indexIntrospectionSchema(parsed.parsed);
        if (idx) {
          indexedSchema = idx;
          renderSchemaExplorer();
          return;
        }
        const firstErr = parsed.errors[0]?.message ?? `Introspection returned HTTP ${String(response.status)}`;
        indexedSchema = null;
        showSchemaBanner(firstErr);
        renderSchemaExplorer();
        return;
      }
      indexedSchema = null;
      showSchemaBanner(`Introspection failed (HTTP ${String(response.status)}).`);
      renderSchemaExplorer();
    } catch (err) {
      indexedSchema = null;
      showSchemaBanner(`Introspection request failed: ${err instanceof Error ? err.message : String(err)}`);
      renderSchemaExplorer();
    }
  }

  function renderHeadersEditor(): void {
    const list = getEl('headers-list');
    if (!list) return;
    if (headerRows.length === 0) {
      list.innerHTML = `<div class="opacity-55 text-[11px]">No custom headers. Click "+ Add Header" above.</div>`;
      return;
    }
    list.innerHTML = headerRows
      .map(
        (row, idx) => `<div class="flex items-center gap-1.5" data-header-idx="${String(idx)}">
          <input type="checkbox" data-h-enabled="${String(idx)}"${row.enabled ? ' checked' : ''} class="rounded" aria-label="Enable header" />
          <input type="text" data-h-key="${String(idx)}" value="${escapeAttr(row.key)}" placeholder="Header name" class="w-40 px-2 py-1 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg font-mono text-xs focus:outline-none focus:border-brand" />
          <input type="text" data-h-val="${String(idx)}" value="${escapeAttr(row.value)}" placeholder="Value" class="flex-1 min-w-0 px-2 py-1 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg font-mono text-xs focus:outline-none focus:border-brand" />
          <button type="button" data-h-del="${String(idx)}" class="px-1.5 py-1 rounded border border-light-border dark:border-dark-border hover:border-red-500 text-xs" aria-label="Remove Header">&times;</button>
        </div>`
      )
      .join('');

    list.querySelectorAll<HTMLInputElement>('[data-h-enabled]').forEach((el) => {
      el.addEventListener('change', () => {
        const row = headerRows[Number(el.dataset.hEnabled)];
        if (row) {
          row.enabled = el.checked;
          saveCredsIfOptedIn();
        }
      });
    });
    list.querySelectorAll<HTMLInputElement>('[data-h-key]').forEach((el) => {
      el.addEventListener('input', () => {
        const row = headerRows[Number(el.dataset.hKey)];
        if (row) {
          row.key = el.value;
          saveCredsIfOptedIn();
        }
      });
    });
    list.querySelectorAll<HTMLInputElement>('[data-h-val]').forEach((el) => {
      el.addEventListener('input', () => {
        const row = headerRows[Number(el.dataset.hVal)];
        if (row) {
          row.value = el.value;
          saveCredsIfOptedIn();
        }
      });
    });
    list.querySelectorAll<HTMLButtonElement>('[data-h-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        headerRows.splice(Number(btn.dataset.hDel), 1);
        saveCredsIfOptedIn();
        renderHeadersEditor();
      });
    });
  }

  function renderAuthFields(): void {
    const fields = getEl('auth-fields');
    const authSelect = getEl<HTMLSelectElement>('auth-type');
    if (authSelect) authSelect.value = authState.mode;
    if (!fields) return;

    if (authState.mode === 'none') {
      fields.innerHTML = `<div class="opacity-60 text-[11px]">No extra authorization header will be attached.</div>`;
      return;
    }
    if (authState.mode === 'bearer') {
      fields.innerHTML = `<input id="auth-bearer-token" type="password" value="${escapeAttr(authState.token)}" placeholder="Bearer token" class="w-full px-2 py-1.5 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg font-mono text-xs focus:outline-none focus:border-brand" />`;
      getEl<HTMLInputElement>('auth-bearer-token')?.addEventListener('input', (e) => {
        authState.token = (e.target as HTMLInputElement).value;
        saveCredsIfOptedIn();
      });
      return;
    }
    if (authState.mode === 'apikey') {
      fields.innerHTML = `<div class="flex gap-2">
        <input id="auth-apikey-header" type="text" value="${escapeAttr(authState.apiKeyHeader)}" placeholder="X-API-Key" class="w-40 px-2 py-1.5 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg font-mono text-xs focus:outline-none focus:border-brand" />
        <input id="auth-apikey-value" type="password" value="${escapeAttr(authState.apiKeyValue)}" placeholder="API Key value" class="flex-1 px-2 py-1.5 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg font-mono text-xs focus:outline-none focus:border-brand" />
      </div>`;
      getEl<HTMLInputElement>('auth-apikey-header')?.addEventListener('input', (e) => {
        authState.apiKeyHeader = (e.target as HTMLInputElement).value;
        saveCredsIfOptedIn();
      });
      getEl<HTMLInputElement>('auth-apikey-value')?.addEventListener('input', (e) => {
        authState.apiKeyValue = (e.target as HTMLInputElement).value;
        saveCredsIfOptedIn();
      });
      return;
    }
    fields.innerHTML = `<div class="flex gap-2">
      <input id="auth-basic-user" type="text" value="${escapeAttr(authState.username)}" placeholder="Username" class="flex-1 px-2 py-1.5 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg font-mono text-xs focus:outline-none focus:border-brand" />
      <input id="auth-basic-pass" type="password" value="${escapeAttr(authState.password)}" placeholder="Password" class="flex-1 px-2 py-1.5 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg font-mono text-xs focus:outline-none focus:border-brand" />
    </div>`;
    getEl<HTMLInputElement>('auth-basic-user')?.addEventListener('input', (e) => {
      authState.username = (e.target as HTMLInputElement).value;
      saveCredsIfOptedIn();
    });
    getEl<HTMLInputElement>('auth-basic-pass')?.addEventListener('input', (e) => {
      authState.password = (e.target as HTMLInputElement).value;
      saveCredsIfOptedIn();
    });
  }

  function renderHistoryList(): void {
    const list = getEl('history-list');
    if (!list) return;
    if (!historyEnabled) {
      list.innerHTML = `<div class="opacity-55 text-[11px]">Local history is disabled. Enable the checkbox above to record queries.</div>`;
      return;
    }
    if (historyItems.length === 0) {
      list.innerHTML = `<div class="opacity-55 text-[11px]">No recorded queries yet.</div>`;
      return;
    }
    list.innerHTML = historyItems
      .map(
        (
          item,
          idx
        ) => `<button type="button" data-hist-idx="${String(idx)}" class="w-full text-left p-2 rounded border border-light-border dark:border-dark-border bg-light-bg dark:bg-dark-bg hover:border-brand/50 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="font-mono font-semibold truncate">${escapeHtml(item.operationName || 'Anonymous Operation')}</div>
            <div class="font-mono text-[10px] opacity-60 truncate">${escapeHtml(item.query.replace(/\s+/g, ' ').slice(0, 80))}</div>
          </div>
          <div class="text-[10px] font-mono opacity-65 flex-shrink-0">${escapeHtml(String(item.status))} · ${escapeHtml(String(item.latencyMs))}ms</div>
        </button>`
      )
      .join('');
    list.querySelectorAll<HTMLButtonElement>('[data-hist-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = historyItems[Number(btn.dataset.histIdx)];
        if (!item || !queryInput) return;
        const tab = getActiveTab();
        tab.query = item.query;
        tab.variables = item.variables;
        tab.operationName = item.operationName;
        queryInput.value = item.query;
        if (variablesInput) variablesInput.value = item.variables;
        syncEditorOverlay();
        updateVariablesStatus();
      });
    });
  }

  function setDrawerTab(tab: DrawerTab): void {
    const panels: Record<DrawerTab, string> = {
      variables: 'drawer-variables',
      headers: 'drawer-headers',
      auth: 'drawer-auth',
      history: 'drawer-history',
    };
    for (const [name, id] of Object.entries(panels) as Array<[DrawerTab, string]>) {
      const el = getEl(id);
      if (!el) continue;
      if (name === tab) {
        el.classList.remove('hidden');
        el.classList.add('flex');
      } else {
        el.classList.add('hidden');
        el.classList.remove('flex');
      }
    }
    const varsToolbar = getEl('variables-toolbar');
    if (varsToolbar) {
      varsToolbar.classList.toggle('hidden', tab !== 'variables');
    }
    document.querySelectorAll<HTMLButtonElement>('.drawer-tab-btn').forEach((btn) => {
      const active = btn.dataset.drawerTab === tab;
      btn.className = `drawer-tab-btn px-2 py-1 rounded transition-colors ${active ? 'bg-brand text-white' : 'opacity-75 hover:opacity-100'}`;
    });
  }

  function renderErrorsPanel(errors: readonly ExplorerGraphQLError[]): void {
    if (!respErrors) return;
    if (errors.length === 0) {
      respErrors.classList.add('hidden');
      respErrors.innerHTML = '';
      return;
    }
    respErrors.classList.remove('hidden');
    respErrors.innerHTML = errors
      .map((err) => {
        const codeBadge = err.code
          ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-red-500/15 text-red-600 dark:text-red-400">${escapeHtml(err.code)}</span>`
          : '';
        const pathHtml =
          err.path.length > 0
            ? `<span class="text-[11px] font-mono opacity-70">path: ${escapeHtml(err.path.join('.'))}</span>`
            : '';
        const locsHtml = err.locations
          .map(
            (loc) =>
              `<button type="button" data-jump-line="${String(loc.line)}" data-jump-col="${String(loc.column)}" class="px-1.5 py-0.5 rounded text-[10px] font-mono border border-red-500/40 text-red-600 dark:text-red-400 hover:bg-red-500/10">Line ${String(loc.line)}:${String(loc.column)}</button>`
          )
          .join('');
        const issuesHtml =
          err.issues.length > 0
            ? `<ul class="mt-1.5 pl-4 list-disc space-y-0.5 text-[11px] opacity-85">${err.issues
                .map((iss) => {
                  const p =
                    iss.path && iss.path.length > 0
                      ? `<span class="font-mono font-semibold">${escapeHtml(iss.path.join('.'))}: </span>`
                      : '';
                  return `<li>${p}${escapeHtml(iss.message)}</li>`;
                })
                .join('')}</ul>`
            : '';
        return `<div class="p-2 rounded border border-red-500/30 bg-light-bg dark:bg-dark-bg space-y-1">
          <div class="flex flex-wrap items-center gap-1.5">
            ${codeBadge}
            <span class="font-medium text-red-700 dark:text-red-300">${escapeHtml(err.message)}</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">${pathHtml}${locsHtml}</div>
          ${issuesHtml}
        </div>`;
      })
      .join('');

    respErrors.querySelectorAll<HTMLButtonElement>('[data-jump-line]').forEach((btn) => {
      btn.addEventListener('click', () => {
        jumpToLocation(Number(btn.dataset.jumpLine), Number(btn.dataset.jumpCol));
      });
    });
  }

  function renderResponseView(): void {
    document.querySelectorAll<HTMLButtonElement>('.resp-view-btn').forEach((btn) => {
      const active = btn.dataset.respView === activeResponseView;
      btn.className = `resp-view-btn px-2 py-0.5 rounded transition-colors ${active ? 'bg-brand text-white' : 'border border-light-border dark:border-dark-border opacity-75 hover:opacity-100'}`;
    });

    if (!lastParsedResponse || !respTree || !respRaw || !respHeaders || !respEmpty) return;
    respEmpty.classList.add('hidden');
    respTree.classList.add('hidden');
    respRaw.classList.add('hidden');
    respHeaders.classList.add('hidden');

    if (activeResponseView === 'headers') {
      respHeaders.classList.remove('hidden');
      respHeaders.innerHTML =
        lastResponseHeaders.length > 0
          ? lastResponseHeaders
              .map(
                ([k, v]) =>
                  `<div class="flex gap-2 py-0.5 border-b border-light-border/50 dark:border-dark-border/50"><span class="font-semibold text-brand-deep dark:text-brand flex-shrink-0">${escapeHtml(k)}:</span><span class="break-all opacity-85">${escapeHtml(v)}</span></div>`
              )
              .join('')
          : `<div class="opacity-55">No response headers.</div>`;
      return;
    }

    if (lastParsedResponse.kind === 'text') {
      respRaw.classList.remove('hidden');
      respRaw.innerHTML = `<div class="mb-2 px-2.5 py-1.5 rounded border border-amber-500/40 bg-amber-500/10 text-xs font-sans">Non-JSON response (<code>${escapeHtml(lastParsedResponse.contentType)}</code>, HTTP ${String(lastParsedResponse.status)})</div>${escapeHtml(lastParsedResponse.raw)}`;
      return;
    }

    if (activeResponseView === 'raw') {
      respRaw.classList.remove('hidden');
      respRaw.innerHTML = highlightJson(lastParsedResponse.formatted);
      return;
    }

    respTree.classList.remove('hidden');
    respTree.className = 'json-tree space-y-0.5';
    respTree.innerHTML = renderJsonTreeHtml(lastParsedResponse.parsed);
  }

  async function executeOperation(): Promise<void> {
    if (isRunning || !queryInput) return;
    const vars = parseVariables();
    if (!vars.ok) {
      setDrawerTab('variables');
      updateVariablesStatus();
      return;
    }

    const tab = getActiveTab();
    const queryText = queryInput.value;
    const payload: Record<string, unknown> = { query: queryText };
    if (tab.operationName && extractOperationNames(queryText).length > 1) {
      payload.operationName = tab.operationName;
    }
    if (vars.value && Object.keys(vars.value).length > 0) {
      payload.variables = vars.value;
    }

    isRunning = true;
    getEl('run-spinner')?.classList.remove('hidden');
    const runLabel = getEl('run-label');
    if (runLabel) runLabel.textContent = 'Running';

    const startedAt = performance.now();
    try {
      const reqHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/graphql-response+json, application/json',
        ...collectRequestHeaders(),
      };
      const res = await fetch(endpointPath, {
        method: 'POST',
        credentials: 'same-origin',
        headers: reqHeaders,
        body: JSON.stringify(payload),
      });
      const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
      const rawText = await res.text();
      const byteSize = new TextEncoder().encode(rawText).byteLength;

      lastResponseHeaders = [];
      res.headers.forEach((value, key) => {
        lastResponseHeaders.push([key, value]);
      });

      const parsed = parseGraphQLHttpResponse(rawText, res.headers.get('content-type'), res.status);
      lastParsedResponse = parsed;

      if (respStatus) {
        respStatus.classList.remove('hidden');
        respStatus.textContent = `${String(res.status)} ${res.statusText || ''}`.trim();
        const statusCls =
          res.status >= 200 && res.status < 300
            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
            : res.status >= 400 && res.status < 500
              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
              : 'bg-red-500/15 text-red-700 dark:text-red-400';
        respStatus.className = `px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold ${statusCls}`;
      }
      if (respLatency) respLatency.textContent = `${String(elapsedMs)} ms`;
      if (respSize) respSize.textContent = formatByteSize(byteSize);

      renderErrorsPanel(parsed.kind === 'graphql' ? parsed.errors : []);
      renderResponseView();

      if (historyEnabled) {
        historyItems.unshift({
          id: `${String(Date.now())}-${String(Math.random()).slice(2, 6)}`,
          timestamp: Date.now(),
          operationName: tab.operationName || extractOperationNames(queryText)[0] || '',
          query: queryText,
          variables: variablesInput?.value ?? '{}',
          status: res.status,
          latencyMs: elapsedMs,
        });
        if (historyItems.length > MAX_HISTORY_ITEMS) {
          historyItems.length = MAX_HISTORY_ITEMS;
        }
        saveHistoryIfOptedIn();
        renderHistoryList();
      }
    } catch (err) {
      const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
      const message = err instanceof Error ? err.message : String(err);
      lastResponseHeaders = [];
      lastParsedResponse = { kind: 'text', status: 0, contentType: 'text/plain', raw: `Network error: ${message}` };
      if (respStatus) {
        respStatus.classList.remove('hidden');
        respStatus.textContent = 'NETWORK ERROR';
        respStatus.className =
          'px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-red-500/15 text-red-600';
      }
      if (respLatency) respLatency.textContent = `${String(elapsedMs)} ms`;
      if (respSize) respSize.textContent = '0 B';
      renderErrorsPanel([]);
      renderResponseView();
    } finally {
      isRunning = false;
      getEl('run-spinner')?.classList.add('hidden');
      if (runLabel) runLabel.textContent = 'Run';
    }
  }

  // Event wiring
  queryInput.addEventListener('input', () => {
    syncEditorOverlay();
    triggerAutocomplete(false);
  });

  queryInput.addEventListener('scroll', () => {
    queryHighlight.scrollTop = queryInput.scrollTop;
    queryHighlight.scrollLeft = queryInput.scrollLeft;
    editorGutter.scrollTop = queryInput.scrollTop;
  });

  queryInput.addEventListener('blur', () => {
    window.setTimeout(hideAutocomplete, 120);
  });

  queryInput.addEventListener('keydown', (evt) => {
    if ((evt.metaKey || evt.ctrlKey) && evt.key === 'Enter') {
      evt.preventDefault();
      hideAutocomplete();
      void executeOperation();
      return;
    }

    if (evt.ctrlKey && evt.code === 'Space') {
      evt.preventDefault();
      triggerAutocomplete(true);
      return;
    }

    if (autocompleteItems.length > 0 && autocompletePopup && !autocompletePopup.classList.contains('hidden')) {
      if (evt.key === 'ArrowDown') {
        evt.preventDefault();
        autocompleteIndex = (autocompleteIndex + 1) % autocompleteItems.length;
        renderAutocomplete();
        return;
      }
      if (evt.key === 'ArrowUp') {
        evt.preventDefault();
        autocompleteIndex = (autocompleteIndex - 1 + autocompleteItems.length) % autocompleteItems.length;
        renderAutocomplete();
        return;
      }
      if (evt.key === 'Enter' || evt.key === 'Tab') {
        evt.preventDefault();
        applyAutocomplete(autocompleteIndex);
        return;
      }
      if (evt.key === 'Escape') {
        evt.preventDefault();
        hideAutocomplete();
        return;
      }
    }

    if (evt.key === 'Tab') {
      evt.preventDefault();
      const start = queryInput.selectionStart;
      const end = queryInput.selectionEnd;
      const val = queryInput.value;

      if (start === end && !evt.shiftKey) {
        queryInput.value = `${val.slice(0, start)}  ${val.slice(end)}`;
        queryInput.setSelectionRange(start + 2, start + 2);
      } else {
        const lineStart = val.lastIndexOf('\n', start - 1) + 1;
        const selected = val.slice(lineStart, end);
        const updated = evt.shiftKey ? selected.replace(/^ {1,2}/gm, '') : selected.replace(/^/gm, '  ');
        queryInput.value = `${val.slice(0, lineStart)}${updated}${val.slice(end)}`;
        queryInput.setSelectionRange(lineStart, lineStart + updated.length);
      }
      syncEditorOverlay();
      return;
    }

    const closer = AUTO_CLOSE_PAIRS[evt.key];
    if (closer && !evt.metaKey && !evt.ctrlKey && !evt.altKey) {
      const start = queryInput.selectionStart;
      const end = queryInput.selectionEnd;
      const val = queryInput.value;
      if (evt.key === '"' && start === end && val.charAt(start) === '"') {
        evt.preventDefault();
        queryInput.setSelectionRange(start + 1, start + 1);
        return;
      }
      evt.preventDefault();
      const middle = val.slice(start, end);
      queryInput.value = `${val.slice(0, start)}${evt.key}${middle}${closer}${val.slice(end)}`;
      queryInput.setSelectionRange(start + 1, start + 1 + middle.length);
      syncEditorOverlay();
    }
  });

  variablesInput?.addEventListener('input', () => {
    getActiveTab().variables = variablesInput.value;
    updateVariablesStatus();
  });

  operationSelect?.addEventListener('change', () => {
    getActiveTab().operationName = operationSelect.value;
  });

  getEl('run-btn')?.addEventListener('click', () => {
    void executeOperation();
  });

  getEl('prettify-btn')?.addEventListener('click', () => {
    queryInput.value = formatGraphQL(queryInput.value);
    syncEditorOverlay();
  });

  getEl('autofill-vars-btn')?.addEventListener('click', () => {
    if (!indexedSchema || !variablesInput) return;
    const skeleton = buildVariablesForDocument(indexedSchema, queryInput.value);
    const formatted = JSON.stringify(skeleton, null, 2);
    variablesInput.value = formatted;
    getActiveTab().variables = formatted;
    updateVariablesStatus();
  });

  getEl('add-header-btn')?.addEventListener('click', () => {
    headerRows.push({ key: '', value: '', enabled: true });
    renderHeadersEditor();
  });

  getEl('add-checkpoint-header-btn')?.addEventListener('click', () => {
    const existing = headerRows.find((r) => r.key.toLowerCase() === 'x-vector-checkpoint-version');
    if (!existing) {
      headerRows.push({ key: 'x-vector-checkpoint-version', value: '', enabled: true });
    }
    renderHeadersEditor();
  });

  getEl<HTMLSelectElement>('auth-type')?.addEventListener('change', (e) => {
    authState.mode = (e.target as HTMLSelectElement).value as AuthMode;
    saveCredsIfOptedIn();
    renderAuthFields();
  });

  const persistCredsToggle = getEl<HTMLInputElement>('persist-creds-toggle');
  if (persistCredsToggle) {
    persistCredsToggle.checked = persistCreds;
    persistCredsToggle.addEventListener('change', () => {
      persistCreds = persistCredsToggle.checked;
      saveCredsIfOptedIn();
    });
  }

  const historyToggle = getEl<HTMLInputElement>('history-enabled-toggle');
  if (historyToggle) {
    historyToggle.checked = historyEnabled;
    historyToggle.addEventListener('change', () => {
      historyEnabled = historyToggle.checked;
      if (!historyEnabled) historyItems = [];
      saveHistoryIfOptedIn();
      renderHistoryList();
    });
  }

  getEl('clear-history-btn')?.addEventListener('click', () => {
    historyItems = [];
    saveHistoryIfOptedIn();
    renderHistoryList();
  });

  document.querySelectorAll<HTMLButtonElement>('.drawer-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.drawerTab as DrawerTab | undefined;
      if (tab) setDrawerTab(tab);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.resp-view-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.respView as ResponseView | undefined;
      if (view) {
        activeResponseView = view;
        renderResponseView();
      }
    });
  });

  getEl<HTMLButtonElement>('copy-sdl-btn')?.addEventListener('click', (evt) => {
    if (!indexedSchema) return;
    const sdl = renderIntrospectionToSDL(indexedSchema);
    copyText(sdl, evt.currentTarget as HTMLButtonElement, 'Copy SDL');
  });

  getEl('reload-schema-btn')?.addEventListener('click', () => {
    void loadIntrospectionSchema();
  });

  getEl<HTMLButtonElement>('copy-response-btn')?.addEventListener('click', (evt) => {
    if (!lastParsedResponse) return;
    const text = lastParsedResponse.kind === 'text' ? lastParsedResponse.raw : lastParsedResponse.formatted;
    copyText(text, evt.currentTarget as HTMLButtonElement, 'Copy');
  });

  getEl<HTMLButtonElement>('copy-curl-btn')?.addEventListener('click', (evt) => {
    const vars = parseVariables();
    const includeSensitive = getEl<HTMLInputElement>('curl-include-auth')?.checked === true;
    const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
    const fullUrl = `${origin}${endpointPath}`;
    const allHeaders = collectRequestHeaders(includeSensitive);
    const safeHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(allHeaders)) {
      if (includeSensitive || !isSensitiveHeader(k)) {
        safeHeaders[k] = v;
      }
    }
    const curl = buildGraphQLCurl({
      url: fullUrl,
      query: queryInput.value,
      variables: vars.ok ? vars.value : undefined,
      operationName: getActiveTab().operationName || undefined,
      headers: safeHeaders,
      includeSensitiveHeaders: includeSensitive,
    });
    copyText(curl, evt.currentTarget as HTMLButtonElement, 'Copy cURL');
  });

  let searchTimer: number | undefined;
  schemaSearchInput?.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      schemaSearchText = schemaSearchInput.value;
      drilldownStack = [];
      schemaVisibleLimit = SCHEMA_PAGE_SIZE;
      renderSchemaExplorer();
    }, 150);
  });

  const sidebarEl = getEl('schema-sidebar');
  const sidebarBackdrop = getEl('sidebar-backdrop');
  const toggleSidebar = (open?: boolean): void => {
    if (!sidebarEl || !sidebarBackdrop) return;
    const shouldOpen = open ?? sidebarEl.classList.contains('-translate-x-full');
    sidebarEl.classList.toggle('-translate-x-full', !shouldOpen);
    sidebarBackdrop.classList.toggle('hidden', !shouldOpen);
  };
  getEl('sidebar-toggle')?.addEventListener('click', () => toggleSidebar());
  sidebarBackdrop?.addEventListener('click', () => toggleSidebar(false));

  getEl('theme-toggle')?.addEventListener('click', () => {
    const isDark = document.documentElement.classList.toggle('dark');
    writeStorage('theme', isDark ? 'dark' : 'light');
  });

  // Initial render
  selectTab(activeTabId);
  setDrawerTab('variables');
  renderHeadersEditor();
  renderAuthFields();
  renderHistoryList();
  renderSchemaExplorer();
  renderResponseView();
  void loadIntrospectionSchema();
}

main();
