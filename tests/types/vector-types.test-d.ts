import { expectTypeOf } from 'expect-type';
import { depRoute, route } from '../../src/http';
import type {
  DefaultAuthUser,
  DefaultVectorTypes,
  GetAuthType,
  GetCacheType,
  GetMetadataType,
  GetStateType,
  VectorContext,
  VectorRequest,
  VectorTypes,
} from '../../src/types';

interface MyUser {
  id: string;
  roles: string[];
}

interface MyMetadata {
  requestId: string;
}

// Docs pattern (docs/typescript.md): `interface AppTypes extends VectorTypes`.
interface AppTypes extends VectorTypes {
  auth: MyUser;
  metadata: MyMetadata;
}

// Partial override extending VectorTypes: unoverridden slots fall back to defaults (never `any` for state/metadata).
interface PartialAuthTypes extends VectorTypes {
  auth: MyUser;
}

// Plain object type without `extends VectorTypes`: omitted slots fall back to defaults (never `unknown`).
type PlainStateTypes = {
  state: { reqId: string };
};

interface CustomCacheTypes extends VectorTypes {
  cache: { cachedValue: number };
}

// Get*Type helpers preserve defaults when slots are omitted or inherited from VectorTypes
{
  expectTypeOf<GetAuthType<DefaultVectorTypes>>().toEqualTypeOf<DefaultAuthUser>();
  expectTypeOf<GetStateType<DefaultVectorTypes>>().toEqualTypeOf<Record<string, unknown>>();
  expectTypeOf<GetMetadataType<DefaultVectorTypes>>().toEqualTypeOf<Record<string, any>>();
  expectTypeOf<GetCacheType<DefaultVectorTypes>>().toEqualTypeOf<any>();

  expectTypeOf<GetAuthType<PartialAuthTypes>>().toEqualTypeOf<MyUser>();
  expectTypeOf<GetStateType<PartialAuthTypes>>().toEqualTypeOf<Record<string, unknown>>();
  expectTypeOf<GetMetadataType<PartialAuthTypes>>().toEqualTypeOf<Record<string, any>>();
  expectTypeOf<GetCacheType<PartialAuthTypes>>().toEqualTypeOf<any>();

  expectTypeOf<GetStateType<PlainStateTypes>>().toEqualTypeOf<{ reqId: string }>();
  expectTypeOf<GetAuthType<PlainStateTypes>>().toEqualTypeOf<DefaultAuthUser>();
  expectTypeOf<GetMetadataType<PlainStateTypes>>().toEqualTypeOf<Record<string, any>>();
  expectTypeOf<GetCacheType<PlainStateTypes>>().toEqualTypeOf<any>();

  expectTypeOf<GetCacheType<CustomCacheTypes>>().toEqualTypeOf<{ cachedValue: number }>();
}

// VectorTypes augmentation flows through VectorContext
{
  type Ctx = VectorContext<AppTypes>;

  expectTypeOf<Ctx['authUser']>().toEqualTypeOf<MyUser | undefined>();
  expectTypeOf<Ctx['metadata']>().toEqualTypeOf<MyMetadata>();
  expectTypeOf<Ctx['state']>().toEqualTypeOf<Record<string, unknown>>();
}

// route<AppTypes>() types metadata, cache.key context, and handler context with AppTypes
{
  const definition = route<AppTypes>(
    {
      method: 'GET',
      path: '/me',
      metadata: { requestId: 'req-1' },
      cache: {
        ttl: 60,
        key: (ctx) => {
          expectTypeOf(ctx.authUser).toEqualTypeOf<MyUser | undefined>();
          expectTypeOf(ctx.metadata).toEqualTypeOf<MyMetadata>();
          expectTypeOf(ctx.state).toEqualTypeOf<Record<string, unknown>>();
          return `${ctx.authUser?.roles.join(',') ?? 'anon'}:${ctx.metadata.requestId}`;
        },
      },
    },
    (ctx) => {
      expectTypeOf(ctx.authUser?.roles).toEqualTypeOf<string[] | undefined>();
      expectTypeOf(ctx.metadata.requestId).toEqualTypeOf<string>();
      expectTypeOf(ctx.state).toEqualTypeOf<Record<string, unknown>>();
      return { ok: true };
    }
  );

  expectTypeOf(definition.handler).parameter(0).toEqualTypeOf<VectorContext<AppTypes, undefined>>();
  expectTypeOf(definition.options.metadata).toEqualTypeOf<MyMetadata | undefined>();
}

// depRoute<AppTypes>() also threads AppTypes into metadata and cache.key
{
  const legacy = depRoute<AppTypes>(
    {
      method: 'GET',
      path: '/me/legacy',
      metadata: { requestId: 'req-legacy' },
      cache: {
        ttl: 30,
        key: (ctx) => {
          expectTypeOf(ctx.authUser).toEqualTypeOf<MyUser | undefined>();
          return ctx.metadata.requestId;
        },
      },
    },
    (ctx) => ctx.authUser?.id
  );

  expectTypeOf(legacy.options.metadata).toEqualTypeOf<MyMetadata | undefined>();
}

// @ts-expect-error — metadata must satisfy AppTypes['metadata']
route<AppTypes>({ method: 'GET', path: '/bad-meta', metadata: { wrong: 123 } }, () => ({}));

route<AppTypes>(
  {
    method: 'GET',
    path: '/bad-cache-key',
    cache: {
      ttl: 60,
      key: (ctx) => {
        // @ts-expect-error — `nonexistent` is not on MyUser
        const invalid = ctx.authUser?.nonexistent;
        return String(invalid);
      },
    },
  },
  () => ({})
);

// DefaultVectorTypes stays separate from the augmented types
{
  expectTypeOf<DefaultVectorTypes>().toMatchTypeOf<VectorTypes>();
  expectTypeOf<AppTypes>().toMatchTypeOf<VectorTypes>();
}

// @ts-expect-error — VectorRequest<AppTypes> is not assignable to VectorRequest<DefaultVectorTypes>
const shared: VectorRequest<DefaultVectorTypes> = {} as VectorContext<AppTypes>['request'];

void shared;
