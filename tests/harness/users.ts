import type { ProtectedHandler } from '../../src/index';

export interface TestUser {
  /** The `authUser.id` that `authenticate` resolves for this user. */
  readonly id: string;
  /** Request headers that authenticate as this user: `fetch(url, { headers: user.headers })`. */
  readonly headers: { readonly authorization: string };
}

const TOKEN_PREFIX = 'Bearer test-user:';

/** A distinct identity: `authenticate` resolves its `headers` to `{ id }`. */
export function user(id: string): TestUser {
  return { id, headers: { authorization: `${TOKEN_PREFIX}${id}` } };
}

/** Two ready-made identities for cross-user isolation assertions. */
export const users = { alice: user('alice'), bob: user('bob') } as const;

/**
 * An `auth` handler for `config.auth`: resolves any `user(id)`'s headers to `{ id }` and throws
 * (so Vector answers `401`) for a missing or foreign `Authorization` header.
 */
export const authenticate: ProtectedHandler = (ctx) => {
  const header = ctx.request.headers.get('authorization') ?? '';
  if (!header.startsWith(TOKEN_PREFIX) || header.length === TOKEN_PREFIX.length) {
    throw new Error('authenticate: missing or unknown test-user token');
  }
  return { id: header.slice(TOKEN_PREFIX.length) };
};
