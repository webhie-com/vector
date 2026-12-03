import { route } from '../../../src';

export const thrown = route({ method: 'GET', path: '/resp', expose: true }, async () => {
  throw new Response('thrown body', {
    status: 418,
    headers: { 'content-type': 'text/plain;charset=utf-8', 'x-thrown': '1' },
  });
});
