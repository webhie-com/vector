import { route } from '../../../src';

export const txt = route({ method: 'GET', path: '/txt', expose: true, rawResponse: true }, async () => {
  return 'plain text';
});
