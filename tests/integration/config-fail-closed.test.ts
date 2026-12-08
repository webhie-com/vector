// VEC-90: `startVector()` fails closed when its config file cannot be loaded.
// Written from docs/configuration.md#config-loading-failures against the public entry
// (`vector-framework`, src/index.ts). Cases that depend on the working directory run
// `startVector()` in a real child process started in a fresh project directory.
import { describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startVector } from '../../src/index';
import { withTempDir } from '../helpers/tmp';

const VECTOR_IMPORT = JSON.stringify(join(import.meta.dir, '..', '..', 'src', 'index.ts'));
const workDir = await withTempDir('vec-config-load-');

const THROWN_CAUSE = 'config exploded: DATABASE_URL is not set';

/** Config files that exist but cannot be imported. `cause` is the text the error must carry. */
const BROKEN_CONFIGS = [
  {
    name: 'throws at import time',
    file: 'throws.config.ts',
    source: `throw new Error(${JSON.stringify(THROWN_CAUSE)});\nexport default {};\n`,
    cause: escapeRegExp(THROWN_CAUSE),
  },
  // The parser's wording is Bun's; the error must still carry some cause after the path.
  { name: 'has a syntax error', file: 'syntax.config.ts', source: 'export default { port: ;\n', cause: '\\S.*' },
];

/** A config whose `after` middleware marks every response, so a test can tell it was loaded. */
const WORKING_CONFIG = `export default {
  after: [
    (response: Response) => {
      response.headers.set('x-config', 'loaded');
      return response;
    },
  ],
};
`;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A port nothing listens on right now. */
function freePort(): number {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}

async function accepts(port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } });
    socket.end();
    return true;
  } catch {
    return false;
  }
}

/**
 * Start with `configPath` on `port`; `startVector()` must reject. An app that starts anyway is shut
 * down (so it cannot leak into later tests) and fails the test.
 */
async function startupRejection(configPath: string, port: number): Promise<Error> {
  const outcome = await startVector({
    configPath,
    mutateConfig: (config) => ({ ...config, port, hostname: '127.0.0.1' }),
  }).then(
    async (app) => {
      await app.shutdown();
      return null;
    },
    (error: unknown) => error as Error
  );
  if (!outcome) {
    throw new Error(`expected startVector({ configPath: ${configPath} }) to reject, but it started`);
  }
  return outcome;
}

describe('startVector() with a configPath that cannot be loaded', () => {
  for (const broken of BROKEN_CONFIGS) {
    // @behaviour CFG-LOAD-007
    test(`rejects when the config ${broken.name}, naming the path and the cause, without listening`, async () => {
      const configPath = join(workDir, broken.file);
      await writeFile(configPath, broken.source);
      const port = freePort();

      const error = await startupRejection(configPath, port);

      expect(error.message).toMatch(
        new RegExp(`^Failed to load config from ${escapeRegExp(configPath)}: ${broken.cause}$`)
      );
      expect(await accepts(port)).toBe(false);
    });
  }

  // `detail` is what follows "must default-export a config object" in the error.
  const NO_CONFIG_OBJECT = [
    { name: 'default-exports a number', file: 'number.config.ts', source: 'export default 42;\n', detail: '' },
    {
      name: 'has only named exports',
      file: 'named.config.ts',
      source: 'export const config = { after: [] };\n',
      detail: '',
    },
    {
      name: 'default-exports a Promise',
      file: 'promise.config.ts',
      source: 'export default Promise.resolve({ after: [] });\n',
      detail: ', not a Promise: await it at the top level (export default await ...)',
    },
  ];
  for (const config of NO_CONFIG_OBJECT) {
    // @behaviour CFG-LOAD-013
    test(`rejects when the config ${config.name}, naming the path, without listening`, async () => {
      const configPath = join(workDir, config.file);
      await writeFile(configPath, config.source);
      const port = freePort();

      const error = await startupRejection(configPath, port);

      expect(error.message).toBe(`Config file ${configPath} must default-export a config object${config.detail}`);
      expect(await accepts(port)).toBe(false);
    });
  }

  // @behaviour CFG-LOAD-007
  test('rejects with "Config file not found" when configPath names a missing file, without listening', async () => {
    const configPath = join(workDir, 'missing.config.ts');
    const port = freePort();

    const error = await startupRejection(configPath, port);

    expect(error.message).toBe(`Config file not found: ${configPath}`);
    expect(await accepts(port)).toBe(false);
  });
});

// Prints the status and `x-config` header of a request to its own route, then shuts down.
const START_SCRIPT = `import { route, startVector } from ${VECTOR_IMPORT};

const app = await startVector({
  ...(process.env.CONFIG_PATH ? { configPath: process.env.CONFIG_PATH } : {}),
  routes: [route({ method: 'GET', path: '/hello', expose: true }, () => ({ hello: 'world' }))],
  mutateConfig: (config) => ({ ...config, port: 0, hostname: '127.0.0.1' }),
});
const res = await fetch(\`http://127.0.0.1:\${app.server.port}/hello\`);
console.log(\`RESULT \${res.status} \${res.headers.get('x-config')}\`);
await app.shutdown();
process.exit(0);
`;

interface StartResult {
  code: number;
  output: string;
}

/** Run `startVector()` in a child process whose working directory is `dir`. */
async function startIn(dir: string, configPath?: string): Promise<StartResult> {
  await writeFile(join(dir, 'start.ts'), START_SCRIPT);
  const proc = Bun.spawn([process.execPath, 'start.ts'], {
    cwd: dir,
    env: { ...process.env, VECTOR_LOG_LEVEL: 'info', ...(configPath ? { CONFIG_PATH: configPath } : {}) },
    stdout: 'pipe',
    stderr: 'pipe',
    // Guard only: a server that never shuts down would otherwise keep the child alive.
    timeout: 30_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, output: stdout + stderr };
}

/**
 * A project directory containing `files`. Returns its real path, which is what the child's
 * `process.cwd()` reports (on macOS the temp dir is under the `/var` -> `/private/var` symlink).
 */
async function project(name: string, files: Record<string, string>): Promise<string> {
  const dir = join(workDir, name);
  await mkdir(dir, { recursive: true });
  for (const [file, contents] of Object.entries(files)) {
    await writeFile(join(dir, file), contents);
  }
  return realpathSync(dir);
}

/** Every "using defaults" notice in `output`. */
function defaultsNotices(output: string): string[] {
  return output.match(/No config file found at .*; using defaults/g) ?? [];
}

describe('startVector() without configPath', () => {
  // @behaviour CFG-LOAD-010
  test('starts on the built-in defaults when there is no vector.config.ts, and says so once', async () => {
    const dir = await project('no-config', {});

    const result = await startIn(dir);

    expect(result.code).toBe(0);
    expect(result.output).toContain('RESULT 200 null');
    expect(defaultsNotices(result.output)).toEqual([
      `No config file found at ${join(dir, 'vector.config.ts')}; using defaults`,
    ]);
  }, 60_000);

  // Controls for the case above: with a config file present, it is loaded and no notice is logged.
  // @behaviour CFG-LOAD-003
  test('loads vector.config.ts from the working directory', async () => {
    const dir = await project('default-config', { 'vector.config.ts': WORKING_CONFIG });

    const result = await startIn(dir);

    expect(result.code).toBe(0);
    expect(result.output).toContain('RESULT 200 loaded');
    expect(defaultsNotices(result.output)).toEqual([]);
  }, 60_000);

  // @behaviour CFG-LOAD-003
  test('loads the file named by a relative configPath, resolved from the working directory', async () => {
    const dir = await project('custom-config', { 'custom.config.ts': WORKING_CONFIG });

    const result = await startIn(dir, './custom.config.ts');

    expect(result.code).toBe(0);
    expect(result.output).toContain('RESULT 200 loaded');
    expect(defaultsNotices(result.output)).toEqual([]);
  }, 60_000);
});
