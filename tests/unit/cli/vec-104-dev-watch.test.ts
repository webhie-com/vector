// Regression tests for VEC-104 (audit CLI-7): the `vector dev` supervisor computed its watch roots once at
// startup, from the config's literal `routesDir` only. A computed `routesDir` outside the project was
// never watched, and roots that changed after a restart (a new top-level directory, a new routesDir)
// were not picked up. The supervisor now watches the routes directory each dev child reports it runs
// with, and recomputes its roots after every restart. The e2e test in tests/e2e/vec-104-cli.e2e.test.ts
// drives the same behaviour through the built CLI.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEV_CHILD_ROUTES_DIR_MESSAGE,
  runDevSupervisor,
  type SupervisorChild,
  type SupervisorDeps,
} from '../../../src/cli/dev-supervisor';
import { setLogSink } from '../../../src/utils/logger';
import { withTempDir } from '../../helpers/tmp';

interface Child extends SupervisorChild {
  /** The `ipc` handler the supervisor passed to `spawn` for this child. */
  send(message: unknown): void;
  exit(code: number): void;
}

interface Watch {
  path: string;
  recursive: boolean;
  closed: boolean;
  listener: (eventType: string, filename: string | null) => void;
}

function harness(cwd: string) {
  const children: Child[] = [];
  const watches: Watch[] = [];
  const deps: SupervisorDeps = {
    spawn: (_command, options) => {
      let resolveExit: (code: number) => void = () => {};
      const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      const ipc = options.ipc as ((message: unknown) => void) | undefined;
      const child: Child = {
        pid: 2000 + children.length,
        exited,
        kill: () => {
          resolveExit(143);
          return true;
        },
        send: (message) => ipc?.(message),
        exit: (code) => resolveExit(code),
      };
      children.push(child);
      return child;
    },
    watch: ((path: string, options: { recursive?: boolean }, listener: Watch['listener']) => {
      const watch: Watch = { path, recursive: options.recursive === true, closed: false, listener };
      watches.push(watch);
      return {
        on: () => undefined,
        close: () => {
          watch.closed = true;
        },
      };
    }) as unknown as SupervisorDeps['watch'],
    execPath: process.execPath,
    scriptPath: '/tmp/vector-cli.ts',
    args: ['dev'],
    cwd,
    onSignal: () => {},
    offSignal: () => {},
    exit: () => {},
    debounceMs: 5,
    childExitTimeoutMs: 40,
  };
  /** Paths watched right now, each with `(r)` when recursive. */
  const watched = () =>
    watches
      .filter((watch) => !watch.closed)
      .map((watch) => `${watch.path}${watch.recursive ? ' (r)' : ''}`)
      .sort();
  /** Simulates a change to a route file in the project, which restarts the child. */
  const touch = () => watches.find((watch) => !watch.closed)?.listener('change', 'lib/index.ts');
  return { deps, children, watched, touch };
}

async function until(condition: () => boolean): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > 2000) {
      throw new Error('condition not met within 2 s');
    }
    await Bun.sleep(5);
  }
}

const report = (routesDir: string) => ({ type: DEV_CHILD_ROUTES_DIR_MESSAGE, routesDir });

describe('VEC-104: the dev supervisor watches the routes directory the child runs with', () => {
  const tempRoot = withTempDir('vec-104-dev-watch-');

  afterEach(() => {
    setLogSink(null);
  });

  async function layout() {
    const root = realpathSync(await tempRoot);
    const base = join(root, crypto.randomUUID());
    const cwd = join(base, 'project');
    const outsideA = join(base, 'routes-a');
    const outsideB = join(base, 'routes-b');
    for (const dir of [join(cwd, 'lib'), outsideA, outsideB]) {
      mkdirSync(dir, { recursive: true });
    }
    return { cwd, outsideA, outsideB };
  }

  // @behaviour CLI-033
  test('original repro: a routes directory outside the project, reported by the child, is watched', async () => {
    const { cwd, outsideA } = await layout();
    const { deps, children, watched } = harness(cwd);

    await runDevSupervisor(deps);
    expect(watched()).toEqual([cwd, `${join(cwd, 'lib')} (r)`].sort());

    children[0]?.send(report(outsideA));
    expect(watched()).toEqual([cwd, `${join(cwd, 'lib')} (r)`, `${outsideA} (r)`].sort());
  });

  // @behaviour CLI-033
  test('roots are recomputed after a restart: a new top-level directory and a moved routes directory', async () => {
    const { cwd, outsideA, outsideB } = await layout();
    const { deps, children, watched, touch } = harness(cwd);

    await runDevSupervisor(deps);
    children[0]?.send(report(outsideA));

    mkdirSync(join(cwd, 'extra'));
    touch();
    await until(() => children.length === 2);
    // Recomputed on the restart, still with the routes directory the last child reported.
    expect(watched()).toEqual([cwd, `${join(cwd, 'extra')} (r)`, `${join(cwd, 'lib')} (r)`, `${outsideA} (r)`].sort());

    children[1]?.send(report(outsideB));
    expect(watched()).toEqual([cwd, `${join(cwd, 'extra')} (r)`, `${join(cwd, 'lib')} (r)`, `${outsideB} (r)`].sort());

    // A report from a child that has been replaced changes nothing.
    children[0]?.send(report(outsideA));
    expect(watched()).toContain(`${outsideB} (r)`);
    expect(watched()).not.toContain(`${outsideA} (r)`);
  });

  // @behaviour CLI-033
  test('a routes directory inside an already watched top-level directory adds no watcher', async () => {
    const { cwd } = await layout();
    const { deps, children, watched } = harness(cwd);

    await runDevSupervisor(deps);
    const before = watched();
    children[0]?.send(report(join(cwd, 'lib', 'routes')));
    children[0]?.send({ type: 'something-else', routesDir: '/elsewhere' });
    children[0]?.send('not an object');
    expect(watched()).toEqual(before);
  });
});
