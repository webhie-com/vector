import { expectTypeOf } from 'expect-type';
import { route } from '../../src/http';
import type { DefaultVectorTypes, VectorContext, VectorRequest, VectorTypes } from '../../src/types';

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

// VectorTypes augmentation flows through VectorContext
{
  type Ctx = VectorContext<AppTypes>;

  expectTypeOf<Ctx['authUser']>().toEqualTypeOf<MyUser | undefined>();
  expectTypeOf<Ctx['metadata']>().toEqualTypeOf<MyMetadata>();
}

// route<AppTypes>() types the handler context with the augmented types
{
  const definition = route<AppTypes>({ method: 'GET', path: '/me' }, (ctx) => {
    expectTypeOf(ctx.authUser?.roles).toEqualTypeOf<string[] | undefined>();
    expectTypeOf(ctx.metadata.requestId).toEqualTypeOf<string>();
    return { ok: true };
  });

  expectTypeOf(definition.handler).parameter(0).toEqualTypeOf<VectorContext<AppTypes, undefined>>();
}

// DefaultVectorTypes stays separate from the augmented types
{
  expectTypeOf<DefaultVectorTypes>().toMatchTypeOf<VectorTypes>();
  expectTypeOf<AppTypes>().toMatchTypeOf<VectorTypes>();
}

// @ts-expect-error — VectorRequest<AppTypes> is not assignable to VectorRequest<DefaultVectorTypes>
const shared: VectorRequest<DefaultVectorTypes> = {} as VectorContext<AppTypes>['request'];

void shared;
