// Run as a standalone process by tests/harness/app.test.ts ("parallel test files"): starts and
// stops ten apps in a row, checks each one answered with its own marker, and prints what it used.
import { route } from '../../../src/index';
import { startApp } from '../../harness/app';

const dirs: string[] = [];
const urls: string[] = [];

for (let i = 0; i < 10; i++) {
  const marker = `${process.pid}-${i}`;
  const app = await startApp({
    routes: [route({ method: 'GET', path: '/marker', expose: true }, () => ({ marker }))],
  });
  try {
    const body = (await (await app.fetch('/marker')).json()) as { marker: string };
    if (body.marker !== marker) {
      throw new Error(`${app.url} answered ${JSON.stringify(body)}, expected marker ${marker}`);
    }
  } finally {
    await app.stop();
  }
  dirs.push(app.dir);
  urls.push(app.url);
}

console.log(JSON.stringify({ pid: process.pid, dirs, urls }));
