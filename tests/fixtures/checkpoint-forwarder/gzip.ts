import { route } from '../../../src';

export const gzip = route({ method: 'GET', path: '/gzip', expose: true }, async () => {
  const gzipped = Bun.gzipSync(new TextEncoder().encode('hello gzip'));
  return new Response(gzipped, {
    status: 200,
    headers: {
      'content-type': 'text/plain',
      'content-encoding': 'gzip',
      'content-length': String(gzipped.byteLength),
    },
  });
});
