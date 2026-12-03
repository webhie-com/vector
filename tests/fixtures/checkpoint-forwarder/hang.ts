import { route } from '../../../src';

export const hang = route({ method: 'POST', path: '/hang', expose: true }, async () => {
  await new Promise(() => {});
});
