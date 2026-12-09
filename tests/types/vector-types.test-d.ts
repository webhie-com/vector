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
// @behaviour TYPES-013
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

// Get*Type helpers also fall back when a slot is declared `unknown`, `any` or `undefined`
// @behaviour TYPES-013
{
  type UnknownSlots = { auth: unknown; cache: unknown; metadata: unknown; state: unknown };
  type AnySlots = { auth: any; cache: any; metadata: any; state: any };
  type UndefinedSlots = { auth: undefined; cache: undefined; metadata: undefined; state: undefined };

  expectTypeOf<GetAuthType<UnknownSlots>>().toEqualTypeOf<DefaultAuthUser>();
  expectTypeOf<GetAuthType<AnySlots>>().toEqualTypeOf<DefaultAuthUser>();
  expectTypeOf<GetAuthType<UndefinedSlots>>().toEqualTypeOf<DefaultAuthUser>();
  expectTypeOf<GetStateType<UnknownSlots>>().toEqualTypeOf<Record<string, unknown>>();
  expectTypeOf<GetStateType<AnySlots>>().toEqualTypeOf<Record<string, unknown>>();
  expectTypeOf<GetStateType<UndefinedSlots>>().toEqualTypeOf<Record<string, unknown>>();
  expectTypeOf<GetMetadataType<UnknownSlots>>().toEqualTypeOf<Record<string, any>>();
  expectTypeOf<GetMetadataType<AnySlots>>().toEqualTypeOf<Record<string, any>>();
  expectTypeOf<GetMetadataType<UndefinedSlots>>().toEqualTypeOf<Record<string, any>>();
  expectTypeOf<GetCacheType<UnknownSlots>>().toEqualTypeOf<any>();
  expectTypeOf<GetCacheType<UndefinedSlots>>().toEqualTypeOf<any>();

  // An optional slot drops its `undefined`.
  expectTypeOf<GetAuthType<{ auth?: MyUser }>>().toEqualTypeOf<MyUser>();
}

// ctx.metadata defaults to Record<string, any>
// @behaviour TYPES-004
{
  expectTypeOf<VectorContext['metadata']>().toEqualTypeOf<Record<string, any>>();
  expectTypeOf<VectorContext<PartialAuthTypes>['metadata']>().toEqualTypeOf<Record<string, any>>();
}

// VectorTypes augmentation flows through VectorContext
{
  type Ctx = VectorContext<AppTypes>;

  expectTypeOf<Ctx['authUser']>().toEqualTypeOf<MyUser | true | undefined>();
  expectTypeOf<Ctx['metadata']>().toEqualTypeOf<MyMetadata>();
  expectTypeOf<Ctx['state']>().toEqualTypeOf<Record<string, unknown>>();
}

// route<AppTypes>() types metadata, cache.key context, and handler context with AppTypes
// @behaviour TYPES-002 TYPES-004
{
  const definition = route<AppTypes>(
    {
      method: 'GET',
      path: '/me',
      metadata: { requestId: 'req-1' },
      cache: {
        ttl: 60,
        key: (ctx) => {
          expectTypeOf(ctx.authUser).toEqualTypeOf<MyUser | true | undefined>();
          expectTypeOf(ctx.metadata).toEqualTypeOf<MyMetadata>();
          expectTypeOf(ctx.state).toEqualTypeOf<Record<string, unknown>>();
          return `${typeof ctx.authUser === 'object' ? ctx.authUser.roles.join(',') : 'anon'}:${ctx.metadata.requestId}`;
        },
      },
    },
    (ctx) => {
      expectTypeOf(ctx.authUser).toEqualTypeOf<MyUser | true | undefined>();
      if (typeof ctx.authUser === 'object') {
        expectTypeOf(ctx.authUser.roles).toEqualTypeOf<string[]>();
      }
      expectTypeOf(ctx.metadata).toEqualTypeOf<MyMetadata>();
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
          expectTypeOf(ctx.authUser).toEqualTypeOf<MyUser | true | undefined>();
          return ctx.metadata.requestId;
        },
      },
    },
    (ctx) => (ctx.authUser === true ? 'token' : ctx.authUser?.id)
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
        const user = typeof ctx.authUser === 'object' ? ctx.authUser : undefined;
        // @ts-expect-error — `nonexistent` is not on MyUser
        const invalid = user?.nonexistent;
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

// @behaviour TYPES-005
// @ts-expect-error — VectorRequest<AppTypes> is not assignable to VectorRequest<DefaultVectorTypes>
const shared: VectorRequest<DefaultVectorTypes> = {} as VectorContext<AppTypes>['request'];
// @ts-expect-error — VectorContext<AppTypes> is not assignable to VectorContext<DefaultVectorTypes>
const sharedContext: VectorContext<DefaultVectorTypes> = {} as VectorContext<AppTypes>;

void shared;
void sharedContext;

// A helper generic over the app types accepts requests of any of them
// @behaviour TYPES-006
{
  const requestId = <TTypes extends VectorTypes>(request: VectorRequest<TTypes>) => request.headers.get('x-request-id');
  const defaultRequest = new Request('http://localhost/') as VectorRequest;
  const appRequest = new Request('http://localhost/') as VectorRequest<AppTypes>;

  expectTypeOf(requestId(defaultRequest)).toEqualTypeOf<string | null>();
  expectTypeOf(requestId(appRequest)).toEqualTypeOf<string | null>();
  expectTypeOf(requestId<PlainStateTypes>)
    .parameter(0)
    .toEqualTypeOf<VectorRequest<PlainStateTypes>>();
}
