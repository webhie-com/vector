import {
  type DefaultVectorTypes,
  type GetAuthType,
  type GetMetadataType,
  type GetStateType,
  type InferValidatedInputValue,
  type VectorRequest,
  type VectorTypes,
} from '../types';

export interface VectorRequestContextOptions<TTypes extends VectorTypes = DefaultVectorTypes> {
  metadata?: GetMetadataType<TTypes>;
  params?: Record<string, string>;
  query?: Record<string, string | string[]>;
  cookies?: Record<string, string>;
}

function cloneMetadata<T>(value: T): T {
  if (Array.isArray(value)) {
    return [...value] as unknown as T;
  }

  if (value && typeof value === 'object') {
    return { ...(value as Record<string, unknown>) } as unknown as T;
  }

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
  authUser: GetAuthType<TTypes> | undefined;
  content: unknown;
  validatedInput: InferValidatedInputValue<TValidatedInput>;
  [key: string]: any;

  #hasContent = false;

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
}
