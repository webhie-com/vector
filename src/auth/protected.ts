import { isVectorError } from '../errors';
import type {
  AuthRouteInfo,
  DefaultVectorTypes,
  GetAuthType,
  ProtectedHandler,
  VectorContext,
  VectorTypes,
} from '../types';
import { formatThrownMessage, isResponse } from '../utils/thrown-value';

export class AuthManager<TTypes extends VectorTypes = DefaultVectorTypes> {
  private protectedHandler: ProtectedHandler<TTypes> | null = null;

  setProtectedHandler(handler: ProtectedHandler<TTypes>) {
    this.protectedHandler = handler;
  }

  clearProtectedHandler() {
    this.protectedHandler = null;
  }

  hasProtectedHandler(): boolean {
    return this.protectedHandler !== null;
  }

  async authenticate(context: VectorContext<TTypes>, route?: AuthRouteInfo): Promise<GetAuthType<TTypes> | true> {
    if (!this.protectedHandler) {
      throw new Error('Protected handler not configured. Set the "auth" option in vector.config.ts.');
    }
    if (!context || typeof context !== 'object' || !(context as { request?: unknown }).request) {
      throw new Error('Authentication context is invalid: missing request');
    }

    let authUser: GetAuthType<TTypes> | boolean | null | undefined;
    try {
      authUser = await this.protectedHandler(context, route);
    } catch (error) {
      if (isResponse(error) || isVectorError(error)) {
        throw error;
      }
      throw new Error(`Authentication failed: ${formatThrownMessage(error)}`);
    }

    // VEC-91: any falsy result (`false`, `0`, `''`, `NaN`, nullish, ...) denies; truthy values, `true` included, pass.
    if (!authUser) {
      throw new Error('Authentication failed: no user returned');
    }

    context.authUser = authUser;
    return authUser;
  }
}
