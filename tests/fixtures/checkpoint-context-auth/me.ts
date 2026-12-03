import { route } from '../../../src';

export const me = route({ method: 'GET', path: '/me', expose: true }, async (ctx) => {
  return {
    authUser: ctx.authUser ?? null,
    envSecret: process.env.VECTOR_CHECKPOINT_SECRET ?? null,
    authHeader: ctx.request.headers.get('x-vector-checkpoint-auth'),
  };
});
