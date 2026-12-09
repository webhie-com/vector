import {
  type DefaultVectorTypes,
  type GetAuthType,
  type GetMetadataType,
  type GetStateType,
  type InferValidatedInputValue,
  type VectorContextCacheFn,
  type VectorRequest,
  type VectorTypes,
} from '../types';
import { VECTOR_DEVELOPMENT_SYMBOL } from '../utils/environment';

export interface VectorContextCacheRuntime {
  get<T>(request: Request, key: string, factory: () => Promise<T>, ttl: number): Promise<T>;
}

/** The Bun server a request arrived on, as far as `ctx.clientIp` needs it (`Server#requestIP`). */
export interface RequestIPSource {
  requestIP(request: Request): { address: string } | null;
}

export interface VectorRequestContextOptions<TTypes extends VectorTypes = DefaultVectorTypes> {
  metadata?: GetMetadataType<TTypes>;
  params?: Record<string, string>;
  query?: Record<string, string | string[]>;
  cookies?: Record<string, string>;
  cacheRuntime?: VectorContextCacheRuntime;
  /** The server the request arrived on; `ctx.clientIp` is `null` without one. */
  server?: RequestIPSource;
  development?: boolean;
}

function cloneMetadata<T>(value: T, seen?: WeakMap<object, unknown>): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  const obj = value as object;
  if (seen?.has(obj)) {
    return seen.get(obj) as T;
  }

  if (Array.isArray(value)) {
    const map = seen ?? new WeakMap<object, unknown>();
    const copy: unknown[] = [];
    map.set(obj, copy);
    for (let i = 0; i < value.length; i += 1) {
      copy.push(cloneMetadata(value[i], map));
    }
    return copy as unknown as T;
  }

  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }

  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags) as unknown as T;
  }

  if (value instanceof Map) {
    const map = seen ?? new WeakMap<object, unknown>();
    const copy = new Map<unknown, unknown>();
    map.set(obj, copy);
    for (const [k, v] of value.entries()) {
      copy.set(cloneMetadata(k, map), cloneMetadata(v, map));
    }
    return copy as unknown as T;
  }

  if (value instanceof Set) {
    const map = seen ?? new WeakMap<object, unknown>();
    const copy = new Set<unknown>();
    map.set(obj, copy);
    for (const item of value.values()) {
      copy.add(cloneMetadata(item, map));
    }
    return copy as unknown as T;
  }

  const proto = Object.getPrototypeOf(obj);
  if (proto === Object.prototype || proto === null) {
    const map = seen ?? new WeakMap<object, unknown>();
    const copy = (proto === null ? Object.create(null) : {}) as Record<string, unknown>;
    map.set(obj, copy);
    for (const key of Object.keys(obj)) {
      const cloned = cloneMetadata((obj as Record<string, unknown>)[key], map);
      if (key === '__proto__') {
        Object.defineProperty(copy, key, {
          value: cloned,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        copy[key] = cloned;
      }
    }
    return copy as unknown as T;
  }

  // Preserve non-plain objects (class instances, AbortSignal, etc.) as references.
  return value;
}

/**
 * Fixed-layout request context (VEC-64): the constructor initializes every framework
 * field exactly once in one declared order (`request`, `metadata`, `state`, `params`,
 * `query`, `cookies`, `authUser`, `content`, `validatedInput`), so every request — GET,
 * POST, authenticated or schema-validated — shares a single hidden class. No lifecycle
 * stage adds properties dynamically; `#hasContent` (a private slot, never an own key)
 * distinguishes a parsed `undefined` body from an unparsed one via `setContent()` /
 * `hasContent`. `params`/`query`/`cookies`/`content` are the raw runtime values;
 * `validatedInput` is the sole schema-typed boundary.
 */
export class VectorRequestContext<TTypes extends VectorTypes = DefaultVectorTypes, TValidatedInput = undefined> {
  request: VectorRequest<TTypes, TValidatedInput>;
  metadata: GetMetadataType<TTypes>;
  state: GetStateType<TTypes>;
  params: Record<string, string>;
  query: Record<string, string | string[]>;
  cookies: Record<string, string>;
  authUser: GetAuthType<TTypes> | true | undefined;
  content: unknown;
  validatedInput: InferValidatedInputValue<TValidatedInput>;
  [key: string]: any;

  #hasContent = false;
  readonly #cacheRuntime: VectorContextCacheRuntime | undefined;
  #boundCache: VectorContextCacheFn | undefined;
  readonly #development: boolean | undefined;
  readonly #server: RequestIPSource | undefined;
  /** The request as received: a bounded body may replace `request` later, but the server only knows this one. */
  readonly #receivedRequest: Request;
  #clientIp: string | null | undefined;

  constructor(request: VectorRequest<TTypes, TValidatedInput>, options?: VectorRequestContextOptions<TTypes>) {
    this.request = request;
    this.metadata =
      options?.metadata !== undefined ? cloneMetadata(options.metadata) : ({} as unknown as GetMetadataType<TTypes>);
    this.state = {} as GetStateType<TTypes>;
    this.params = options?.params ?? {};
    this.query = options?.query ?? {};
    this.cookies = options?.cookies ?? {};
    this.authUser = undefined;
    this.content = undefined;
    this.validatedInput = undefined as InferValidatedInputValue<TValidatedInput>;
    this.#cacheRuntime = options?.cacheRuntime;
    this.#development = options?.development;
    this.#server = options?.server;
    this.#receivedRequest = request;
    this.#clientIp = undefined;
  }

  /** `true` once `setContent()` parsed a body, so a parsed `undefined` ≠ "unparsed". */
  get hasContent(): boolean {
    return this.#hasContent;
  }

  /** Records the parsed raw body and flips `hasContent` in one fixed-shape write. */
  setContent(value: unknown): void {
    this.content = value;
    this.#hasContent = true;
  }

  /**
   * Non-enumerable prototype getter for request-scoped cache access. Allocates zero
   * closures when untouched and caches the bound wrapper lazily on first read.
   */
  get cache(): VectorContextCacheFn | undefined {
    const runtime = this.#cacheRuntime;
    if (!runtime) {
      return undefined;
    }
    let bound = this.#boundCache;
    if (bound === undefined) {
      bound = <T>(key: string, factory: () => Promise<T>, ttl: number): Promise<T> =>
        runtime.get(this.request as unknown as Request, key, factory, ttl);
      this.#boundCache = bound;
    }
    return bound;
  }

  /**
   * Non-enumerable prototype accessor for the client's IP address: read from the server the request
   * arrived on (`server.requestIP()`) on first access, `null` when there is none (a checkpoint child).
   * Assigning it (say, from a header a trusted proxy sets) overrides it for the rest of the request.
   */
  get clientIp(): string | null {
    if (this.#clientIp === undefined) {
      this.#clientIp = this.#server?.requestIP(this.#receivedRequest)?.address ?? null;
    }
    return this.#clientIp;
  }

  set clientIp(value: string | null) {
    this.#clientIp = value;
  }

  /** Non-enumerable cross-bundle symbol exposing explicit router `development` mode. */
  get [VECTOR_DEVELOPMENT_SYMBOL](): boolean | undefined {
    return this.#development;
  }
}
