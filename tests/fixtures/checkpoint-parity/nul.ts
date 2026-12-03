import { route } from '../../../src';

export const nul = route({ method: 'GET', path: '/nul', expose: true }, async () => {
  return undefined;
});
