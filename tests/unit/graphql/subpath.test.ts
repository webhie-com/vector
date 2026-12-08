import { describe, expect, it } from 'bun:test';
import { ConfigurationError, isVectorError } from '../../../src/errors';
import {
  GRAPHQL_SUPPORT_VERSION,
  importGraphqlPeer,
  isMissingGraphqlPeerError,
  MISSING_GRAPHQL_PEER_MESSAGE,
  requireGraphqlPeer,
} from '../../../src/graphql';
import { createMissingGraphqlPeerError } from '../../../src/graphql/require-peer';

describe('vector-framework/graphql subpath unit tests', () => {
  // @behaviour GQL-PEER-004
  it('exports GRAPHQL_SUPPORT_VERSION = 1 and the exact missing-peer guidance message', () => {
    expect(GRAPHQL_SUPPORT_VERSION).toBe(1);
    expect(MISSING_GRAPHQL_PEER_MESSAGE).toBe(
      'vector-framework/graphql requires the "graphql" package: bun add graphql'
    );
  });

  // @behaviour GQL-PEER-001 GQL-PEER-002
  it('loads the installed graphql peer synchronously and asynchronously with single-realm identity', async () => {
    const syncModule = requireGraphqlPeer();
    const cachedSyncModule = requireGraphqlPeer();
    const asyncModule = await importGraphqlPeer();

    expect(cachedSyncModule).toBe(syncModule);
    expect(typeof syncModule.version).toBe('string');
    expect(typeof syncModule.graphql).toBe('function');
    expect(asyncModule.GraphQLSchema).toBe(syncModule.GraphQLSchema);
  });

  it('creates a branded ConfigurationError for missing graphql peer', () => {
    const error = createMissingGraphqlPeerError();

    expect(error).toBeInstanceOf(ConfigurationError);
    expect(error.name).toBe('ConfigurationError');
    expect(error.code).toBe('CONFIG_ERROR');
    expect(error.message).toBe('vector-framework/graphql requires the "graphql" package: bun add graphql');
    expect(isVectorError(error)).toBe(true);
  });

  // @behaviour GQL-PEER-001 GQL-PEER-002
  it('a custom load bypasses the memoized module, sync and async, without replacing it', async () => {
    const real = requireGraphqlPeer();
    const fake = { version: 'custom' } as unknown as ReturnType<typeof requireGraphqlPeer>;
    let loads = 0;
    const load = () => {
      loads += 1;
      return fake;
    };
    expect(requireGraphqlPeer(load)).toBe(fake);
    expect(requireGraphqlPeer(load)).toBe(fake);
    expect(await importGraphqlPeer(async () => load())).toBe(fake);
    expect(loads).toBe(3);
    expect(requireGraphqlPeer()).toBe(real);
    // graphql@16 ships CJS and ESM builds, so import() and require() give different namespace
    // objects for the same realm; the classes are the same.
    expect((await importGraphqlPeer()).GraphQLSchema).toBe(real.GraphQLSchema);
  });

  // @behaviour GQL-PEER-003
  it('identifies missing graphql resolution errors across Bun and Node error shapes', () => {
    expect(isMissingGraphqlPeerError({ code: 'MODULE_NOT_FOUND', specifier: 'graphql' })).toBe(true);
    expect(isMissingGraphqlPeerError({ code: 'ERR_MODULE_NOT_FOUND', message: "Cannot find package 'graphql'" })).toBe(
      true
    );
    expect(isMissingGraphqlPeerError({ name: 'ResolveMessage', message: 'Cannot find module "graphql"' })).toBe(true);

    expect(isMissingGraphqlPeerError(null)).toBe(false);
    expect(isMissingGraphqlPeerError('graphql')).toBe(false);
    expect(isMissingGraphqlPeerError(new Error("Cannot find module 'graphql'"))).toBe(false);
    expect(isMissingGraphqlPeerError({ code: 'MODULE_NOT_FOUND', specifier: 'other-package' })).toBe(false);
    expect(isMissingGraphqlPeerError({ code: 'MODULE_NOT_FOUND', message: "Cannot find module 'other-package'" })).toBe(
      false
    );
    expect(isMissingGraphqlPeerError({ code: 'MODULE_NOT_FOUND' })).toBe(false);
  });

  // @behaviour GQL-PEER-001
  it('converts missing graphql errors in requireGraphqlPeer to ConfigurationError and rethrows others', () => {
    let caughtMissing: unknown;
    try {
      requireGraphqlPeer(() => {
        const err = new Error("Cannot find module 'graphql'") as Error & { code?: string; specifier?: string };
        err.code = 'MODULE_NOT_FOUND';
        err.specifier = 'graphql';
        throw err;
      });
    } catch (error) {
      caughtMissing = error;
    }

    expect(caughtMissing).toBeInstanceOf(ConfigurationError);
    expect((caughtMissing as ConfigurationError).message).toBe(MISSING_GRAPHQL_PEER_MESSAGE);
    expect(isVectorError(caughtMissing)).toBe(true);

    const unexpected = new TypeError('unexpected failure');
    expect(() =>
      requireGraphqlPeer(() => {
        throw unexpected;
      })
    ).toThrow(unexpected);
  });

  // @behaviour GQL-PEER-002
  it('converts missing graphql errors in importGraphqlPeer to ConfigurationError and rethrows others', async () => {
    let caughtMissing: unknown;
    try {
      await importGraphqlPeer(async () => {
        const err = new Error("Cannot find package 'graphql'") as Error & { code?: string };
        err.code = 'ERR_MODULE_NOT_FOUND';
        throw err;
      });
    } catch (error) {
      caughtMissing = error;
    }

    expect(caughtMissing).toBeInstanceOf(ConfigurationError);
    expect((caughtMissing as ConfigurationError).message).toBe(MISSING_GRAPHQL_PEER_MESSAGE);
    expect(isVectorError(caughtMissing)).toBe(true);

    const unexpected = new RangeError('boom');
    let caughtUnexpected: unknown;
    try {
      await importGraphqlPeer(async () => {
        throw unexpected;
      });
    } catch (error) {
      caughtUnexpected = error;
    }

    expect(caughtUnexpected).toBe(unexpected);
  });
});
