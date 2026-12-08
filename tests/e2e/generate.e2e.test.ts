// VEC-119: `vector generate` writes a deterministic route manifest without importing route modules,
// and its options pick the output paths, the routes directory, the config and the entrypoint's
// import. Written from `vector generate --help` and docs/cli-and-discovery.md, against the BUILT CLI
// (`bun run build`). What a generated entrypoint serves is checked by starting it.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CliApp, startBinary, type VectorProject, vectorProject } from '../harness';

const TEST_TIMEOUT_MS = 90_000;

const route = (path: string, from = path) => `import { route } from 'vector-framework';
export const handler = route({ method: 'GET', path: '${path}', expose: true }, () => ({ from: '${from}' }));
`;

/** A config that marks every response with `x-config: <name>` and may set `routesDir`. */
const config = (name: string, routesDir?: string) => `export default {
  port: 0,
  hostname: '127.0.0.1',
  ${routesDir ? `routesDir: '${routesDir}',` : ''}
  after: [
    (response: Response) => {
      response.headers.set('x-config', '${name}');
      return response;
    },
  ],
};
`;

async function generate(project: VectorProject, args: string[]): Promise<string> {
  const result = await project.vector(['generate', ...args]);
  if (result.code !== 0) {
    throw new Error(`vector generate ${args.join(' ')} exited ${result.code}:\n${result.output}`);
  }
  return result.output;
}

/** Start a generated entrypoint in the project, as `bun <entry>` does. */
function startEntry(project: VectorProject, entry: string): Promise<CliApp> {
  return startBinary(process.execPath, { args: [entry], cwd: project.dir });
}

async function status(url: string, path: string): Promise<number> {
  const res = await fetch(`${url}${path}`);
  await res.body?.cancel();
  return res.status;
}

describe('vector generate', () => {
  // @behaviour GEN-001
  test(
    'writes .vector/routes.generated.ts, byte-identical when run again and whatever order the files were created in',
    async () => {
      // Enough files, nested and with mixed case and digits, for order-dependent output to show.
      const names = ['zeta', 'alpha', 'mid/beta', 'mid/deep/gamma', 'Upper', '10-items', '2-items', 'mid/alpha'];
      const filesIn = (order: string[]) =>
        Object.fromEntries([
          ['vector.config.ts', config('default')],
          ...order.map((name) => [`routes/${name}.ts`, route(`/${name}`)]),
        ]);
      await using project = await vectorProject({ files: filesIn(names) });
      // The same routes, created in the opposite order (directory listings follow creation order on some filesystems).
      await using reversed = await vectorProject({ files: filesIn([...names].reverse()) });
      const manifest = (dir: string) => readFileSync(join(dir, '.vector', 'routes.generated.ts'));

      await generate(project, []);
      const first = manifest(project.dir);
      await generate(project, []);
      await generate(reversed, []);

      expect(first.length).toBeGreaterThan(0);
      expect(manifest(project.dir).equals(first)).toBe(true);
      expect(manifest(reversed.dir).toString()).toBe(first.toString());
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour GEN-002
  test(
    'never imports route modules: a route that throws at import time does not fail it',
    async () => {
      await using project = await vectorProject({
        files: {
          'vector.config.ts': config('default'),
          'routes/hello.ts': route('/hello'),
          'routes/explodes.ts': `import { writeFileSync } from 'node:fs';
writeFileSync('imported.marker', 'route module ran');
throw new Error('route module was imported');
export default async () => Response.json({ never: true });
`,
        },
      });

      const output = await generate(project, []);

      expect(existsSync(join(project.dir, '.vector', 'routes.generated.ts'))).toBe(true);
      expect(existsSync(join(project.dir, 'imported.marker'))).toBe(false);
      expect(output).not.toContain('route module was imported');
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour GEN-003
  test.each([
    ['-o', 'gen/routes.ts'],
    ['--out', 'gen/nested/manifest.ts'],
    ['--out=gen/equals.ts', null],
  ])(
    '%s %s writes the manifest there instead of .vector/routes.generated.ts',
    async (flag, value) => {
      await using project = await vectorProject({
        files: { 'vector.config.ts': config('default'), 'routes/hello.ts': route('/hello') },
      });
      const target = value ?? flag.slice('--out='.length);

      await generate(project, value === null ? [flag] : [flag, value]);

      expect(existsSync(join(project.dir, target))).toBe(true);
      expect(existsSync(join(project.dir, '.vector', 'routes.generated.ts'))).toBe(false);
    },
    TEST_TIMEOUT_MS
  );
});

describe('vector generate --entry: what the entrypoint serves', () => {
  const files = {
    'vector.config.ts': config('default', './decoy'),
    'config/alt.config.ts': config('alt', './api'),
    'decoy/decoy.ts': route('/decoy'),
    'api/hello.ts': route('/hello'),
    'routes/plain.ts': route('/plain'),
  };

  // @behaviour GEN-007
  test.each([
    [[] as string[], '.vector/entry.generated.ts'],
    [['gen/main.ts'], 'gen/main.ts'],
  ])(
    '--entry %j writes a runnable entrypoint to %s',
    async (entryArgs, entry) => {
      await using project = await vectorProject({ files });
      await generate(project, ['--entry', ...entryArgs]);

      expect(existsSync(join(project.dir, entry))).toBe(true);
      await using app = await startEntry(project, entry);
      const res = await fetch(`${app.url}/decoy`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-config')).toBe('default');
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour GEN-004
  test.each([
    ['-r', 'api'],
    ['--routes', './api'],
  ])(
    '%s %s overrides the config routesDir',
    async (flag, dir) => {
      await using project = await vectorProject({ files });
      await generate(project, [flag, dir, '--entry']);

      await using app = await startEntry(project, '.vector/entry.generated.ts');
      expect(await status(app.url, '/hello')).toBe(200);
      expect(await status(app.url, '/decoy')).toBe(404);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour GEN-005
  test.each([
    ['-c', 'config/alt.config.ts'],
    ['--config', './config/alt.config.ts'],
  ])(
    '%s %s reads that config instead of vector.config.ts, for the routes and at runtime',
    async (flag, path) => {
      await using project = await vectorProject({ files });
      await generate(project, [flag, path, '--entry']);

      await using app = await startEntry(project, '.vector/entry.generated.ts');
      const res = await fetch(`${app.url}/hello`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-config')).toBe('alt');
      expect(await status(app.url, '/decoy')).toBe(404);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour GEN-008
  test(
    'the entrypoint imports vector-framework/static by default',
    async () => {
      await using project = await vectorProject({ files });
      await generate(project, ['--entry']);

      const entry = readFileSync(join(project.dir, '.vector', 'entry.generated.ts'), 'utf8');
      expect(entry).toMatch(/from\s+["']vector-framework\/static["']/);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour GEN-008
  test(
    '--vector-import <spec> makes the entrypoint import that specifier instead',
    async () => {
      await using project = await vectorProject({
        files: {
          ...files,
          // A package that wraps the static runtime and says when it is loaded.
          'node_modules/my-vector/package.json': JSON.stringify({
            name: 'my-vector',
            type: 'module',
            main: 'index.ts',
          }),
          'node_modules/my-vector/index.ts': `console.log('[test] my-vector loaded');
export * from 'vector-framework/static';
`,
        },
      });
      await generate(project, ['--entry', '--vector-import', 'my-vector']);

      await using app = await startEntry(project, '.vector/entry.generated.ts');
      expect(app.output).toContain('[test] my-vector loaded');
      expect(await status(app.url, '/decoy')).toBe(200);
    },
    TEST_TIMEOUT_MS
  );
});
