import { route } from '../../../src';

export const ct = route(
  { method: 'GET', path: '/ct', expose: true, responseContentType: 'application/xml' },
  async () => {
    return '<root>ok</root>';
  }
);
