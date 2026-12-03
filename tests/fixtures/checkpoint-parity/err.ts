import { route } from '../../../src';

export const err = route({ method: 'GET', path: '/err', expose: true }, async () => {
  throw new Error('boom');
});
