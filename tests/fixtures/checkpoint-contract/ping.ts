import { route } from 'vector-framework';

export const ping = route({ method: 'POST', path: '/ping', expose: true }, async (ctx) => {
  return { pong: ctx.content };
});
