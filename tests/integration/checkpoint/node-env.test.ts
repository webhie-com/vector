// VEC-142: a checkpoint's route code (and bundled helpers) reads NODE_ENV when the child runs,
// not the NODE_ENV of the publish (whether set or unset).
// Written against the public surface: the `vector` CLI run as a real process and `vector-framework`.
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { route, type StartedVectorApp, startVector } from '../../../src/index';
import { withTempDir } from '../../helpers/tmp';

const REPO_ROOT = join(import.meta.dir, '../../..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const VECTOR_IMPORT = JSON.stringify(join(REPO_ROOT, 'src', 'index.ts'));
const PUBLISH_NODE_ENV = 'production';

const workDir = await withTempDir('vec-ckpt-node-env-');
const routesDir = join(workDir, 'routes');
const storageDir = join(workDir, 'storage');

interface PublishSpec {
  version: string;
  label: string;
  publishNodeEnv: string | undefined;
  flags: string[];
}

const PUBLISHED_VERSIONS: readonly PublishSpec[] = [
  { version: 'js-prod', label: 'js published with NODE_ENV=production', publishNodeEnv: PUBLISH_NODE_ENV, flags: [] },
  {
    version: 'aot-prod',
    label: 'aot published with NODE_ENV=production',
    publishNodeEnv: PUBLISH_NODE_ENV,
    flags: ['--aot'],
  },
  { version: 'js-unset', label: 'js published with NODE_ENV unset', publishNodeEnv: undefined, flags: [] },
  { version: 'aot-unset', label: 'aot published with NODE_ENV unset', publishNodeEnv: undefined, flags: ['--aot'] },
];

async function publish(spec: PublishSpec): Promise<void> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (spec.publishNodeEnv === undefined) {
    delete env.NODE_ENV;
  } else {
    env.NODE_ENV = spec.publishNodeEnv;
  }

  const proc = Bun.spawn(
    [
      process.execPath,
      CLI_ENTRY,
      'checkpoint',
      'publish',
      '--experimental',
      '--version',
      spec.version,
      '--routes',
      routesDir,
      '--storage',
      storageDir,
      ...spec.flags,
    ],
    { cwd: workDir, env, stdout: 'pipe', stderr: 'pipe' }
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  expect(stdout).toContain(`Checkpoint ${spec.version} published successfully.`);
}

beforeAll(async () => {
  await mkdir(routesDir, { recursive: true });
  await writeFile(
    join(workDir, 'env-branch.ts'),
    `export function helperBranch(): 'production' | 'non-production' {
  return process.env.NODE_ENV === 'production' ? 'production' : 'non-production';
}
`
  );
  await writeFile(
    join(routesDir, 'env.ts'),
    `import { route } from ${VECTOR_IMPORT};
import { helperBranch } from '../env-branch';

export const nodeEnv = route({ method: 'GET', path: '/node-env' }, () => ({
  dot: process.env.NODE_ENV ?? null,
  bracket: process.env['NODE_ENV'] ?? null,
  dotUndefined: process.env.NODE_ENV === undefined,
  bracketUndefined: process.env['NODE_ENV'] === undefined,
  helperBranch: helperBranch(),
}));
`
  );
  await Promise.all(PUBLISHED_VERSIONS.map((spec) => publish(spec)));
}, 120_000);

const RUNTIME_SCENARIOS: readonly {
  name: string;
  runtimeNodeEnv: string | undefined;
  expected: {
    dot: string | null;
    bracket: string | null;
    dotUndefined: boolean;
    bracketUndefined: boolean;
    helperBranch: 'production' | 'non-production';
  };
}[] = [
  {
    name: 'NODE_ENV=staging',
    runtimeNodeEnv: 'staging',
    expected: {
      dot: 'staging',
      bracket: 'staging',
      dotUndefined: false,
      bracketUndefined: false,
      helperBranch: 'non-production',
    },
  },
  {
    name: 'NODE_ENV=production',
    runtimeNodeEnv: 'production',
    expected: {
      dot: 'production',
      bracket: 'production',
      dotUndefined: false,
      bracketUndefined: false,
      helperBranch: 'production',
    },
  },
  {
    name: 'NODE_ENV unset',
    runtimeNodeEnv: undefined,
    expected: {
      dot: null,
      bracket: null,
      dotUndefined: true,
      bracketUndefined: true,
      helperBranch: 'non-production',
    },
  },
];

for (const scenario of RUNTIME_SCENARIOS) {
  describe(`checkpoint route code and bundled helper read runtime ${scenario.name}`, () => {
    let app: StartedVectorApp;
    let previousNodeEnv: string | undefined;

    beforeAll(async () => {
      // Checkpoint children inherit the server's environment when they spawn on their first request.
      previousNodeEnv = process.env.NODE_ENV;
      if (scenario.runtimeNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = scenario.runtimeNodeEnv;
      }
      app = await startVector({
        config: {
          port: 0,
          hostname: '127.0.0.1',
          openapi: false,
          experimental: { checkpoints: true },
          checkpoint: { storageDir },
        },
        routes: [route({ method: 'GET', path: '/node-env' }, () => ({ source: 'live' }))],
      });
    });

    afterAll(async () => {
      await app?.shutdown();
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    });

    for (const spec of PUBLISHED_VERSIONS) {
      // @behaviour CKPT-CLI-024
      it(`${spec.label} reports runtime ${scenario.name}`, async () => {
        const res = await fetch(`http://127.0.0.1:${app.config.port}/node-env`, {
          headers: { 'x-vector-checkpoint-version': spec.version },
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(scenario.expected);
      }, 30_000);
    }
  });
}
