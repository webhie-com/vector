import { route } from '../../../src';

export const obj = route({ method: 'POST', path: '/obj', expose: true }, async (ctx) => {
  return { echo: ctx.content, ok: true };
});
