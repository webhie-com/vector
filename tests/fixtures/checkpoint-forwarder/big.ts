import { route } from '../../../src';

export const big = route({ method: 'POST', path: '/big', expose: true }, async (ctx) => {
  return { received: ctx.content };
});
