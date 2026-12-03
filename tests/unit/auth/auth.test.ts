import { beforeEach, describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import type { VectorContext } from '../../../src/types';

function makeContext(url = 'http://localhost/test'): VectorContext {
  return {
    request: new Request(url),
  } as VectorContext;
}

describe('AuthManager', () => {
  let auth: AuthManager;

  beforeEach(() => {
    auth = new AuthManager();
  });

  describe('setProtectedHandler / authenticate', () => {
    it('throws when no handler is configured', async () => {
      await expect(auth.authenticate(makeContext())).rejects.toThrow('Protected handler not configured');
    });

    it('points the missing-handler message at the auth config option, not vector.protected()', async () => {
      expect.hasAssertions();
      const error = await auth.authenticate(makeContext()).catch((thrown: unknown) => thrown as Error);

      expect((error as Error).message).toContain('Protected handler not configured');
      expect((error as Error).message).toContain('auth');
      expect((error as Error).message).not.toContain('vector.protected()');
    });

    it('throws when context.request is missing', async () => {
      auth.setProtectedHandler(async () => ({ id: 'u-1' }) as any);
      await expect(auth.authenticate({} as any)).rejects.toThrow('Authentication context is invalid: missing request');
    });

    it('calls the handler and returns the user', async () => {
      const user = { id: '1', role: 'admin' };
      auth.setProtectedHandler(async () => user);

      const result = await auth.authenticate(makeContext());
      expect(result).toEqual(user);
    });

    it('sets authUser on the context (not request)', async () => {
      const user = { id: '42' };
      auth.setProtectedHandler(async () => user);

      const ctx = makeContext();
      await auth.authenticate(ctx);

      expect(ctx.authUser).toEqual(user);
      expect((ctx.request as any).authUser).toBeUndefined();
    });

    it('wraps handler errors with "Authentication failed:" prefix', async () => {
      expect.hasAssertions();
      auth.setProtectedHandler(async () => {
        throw new Error('invalid token');
      });

      await expect(auth.authenticate(makeContext())).rejects.toThrow('Authentication failed: invalid token');
    });

    it('wraps non-Error throws', async () => {
      expect.hasAssertions();
      auth.setProtectedHandler(async () => {
        // Intentionally throws a non-Error to verify the wrapper stringifies it.
        // oxlint-disable-next-line no-throw-literal -- asserting non-Error throw wrapping
        throw 'bad';
      });

      await expect(auth.authenticate(makeContext())).rejects.toThrow('Authentication failed: bad');
    });

    it('passes the context to the handler', async () => {
      expect.hasAssertions();
      let receivedContext: VectorContext | null = null;
      auth.setProtectedHandler(async (ctx) => {
        receivedContext = ctx;
        return { id: '1' };
      });

      const ctx = makeContext('http://localhost/protected');
      await auth.authenticate(ctx);

      expect(receivedContext as VectorContext | null).toBe(ctx);
      expect((receivedContext as VectorContext | null)?.request.url).toBe('http://localhost/protected');
    });

    it('replacing the handler uses the new one', async () => {
      auth.setProtectedHandler(async () => ({ id: 'old' }));
      auth.setProtectedHandler(async () => ({ id: 'new' }));

      const result = await auth.authenticate(makeContext());
      expect((result as any).id).toBe('new');
    });
  });
});
