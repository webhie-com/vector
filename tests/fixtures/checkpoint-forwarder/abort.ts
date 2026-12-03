import { route } from '../../../src';

export const abort = route({ method: 'POST', path: '/abort', expose: true }, async (ctx) => {
  ctx.request.signal.addEventListener('abort', () => {
    process.stdout.write('CLIENT_ABORTED\n');
  });
  await new Promise(() => {});
});
