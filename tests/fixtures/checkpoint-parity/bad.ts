import { APIError, route } from '../../../src';

export const bad = route({ method: 'GET', path: '/bad', expose: true }, async () => {
  throw APIError.badRequest('bad input');
});
