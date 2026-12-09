import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHILD_ENV_FLAG,
  DEV_CHILD_PORT_ENV,
  DEV_CHILD_PORT_MESSAGE,
  type SupervisorDeps,
} from '../../../src/cli/dev-supervisor';
import { type CliDeps, extractStaticRoutesDir, main, resolveStartupTimeout } from '../../../src/cli/main';
import type { StartedVectorApp, StartVectorOptions } from '../../../src/types';

interface StartCall {
  options: StartVectorOptions;
  mutatedConfig: Record<string, unknown>;
}

type LogLine = { message: string; level: string };

function makeDeps(overrides: Partial<CliDeps> & { loadedConfig?: Record<string, unknown> } = {}) {
  const calls: StartCall[] = [];
  const lines: LogLine[] = [];

  const deps: CliDeps = {
    log: (message, level = 'info') => {
      lines.push({ message, level });
    },
    exit: () => {
      throw new Error('exit must not be called when main() returns a code');
    },
    startVector: (async (options: StartVectorOptions = {}) => {
      const loaded = { port: 3000, hostname: '127.0.0.1', routesDir: './routes', ...overrides.loadedConfig };
      const mutatedConfig = (await options.mutateConfig?.(loaded, { configSource: 'default' })) as Record<
        string,
        unknown
      >;
      calls.push({ options, mutatedConfig });
      return {
        server: { port: mutatedConfig.port, hostname: mutatedConfig.hostname },
        config: mutatedConfig,
        stop: () => {},
        shutdown: async () => {},
      } as unknown as StartedVectorApp;
    }) as CliDeps['startVector'],
  };

  return { deps, calls, lines };
}

const savedEnv: Record<string, string | undefined> = {};

function withEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) {
    savedEnv[name] = process.env[name];
  }
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  for (const key of Object.keys(savedEnv)) {
    delete savedEnv[key];
  }
});

describe('cli main(): dispatch and argument resolution (injected deps)', () => {
  it('unknown command prints the error and usage to stderr and exits 2', async () => {
    // VEC-32 (merged after the audit): unknown commands exit 2 (previously 1),
    // with error + usage on stderr — see CHANGELOG "Breaking (CLI)".
    const { deps, lines } = makeDeps();

    const code = await main(['teleport'], deps);

    expect(code).toBe(2);
    expect(lines).toContainEqual({ message: 'Unknown command: teleport', level: 'error' });
    expect(lines.some((l) => l.level === 'error' && l.message.includes('Usage: vector [command] [options]'))).toBe(
      true
    );
  });

  it('unknown option exits 2 with an error line and usage, without a stack', async () => {
    const { deps, lines } = makeDeps();

    const code = await main(['--bogus'], deps);

    expect(code).toBe(2);
    expect(lines[0]!.level).toBe('error');
    expect(lines[0]!.message).toMatch(/^error: .*--bogus/);
    expect(lines[1]!.message).toContain('Usage: vector [command] [options]');
    expect(lines.map((l) => l.message).join('\n')).not.toMatch(/^\s+at\s/m);
  });

  it('no command defaults to `dev` (development mode, exit 0 once started)', async () => {
    withEnv(CHILD_ENV_FLAG, '1'); // Single-process path; skip the dev supervisor.
    const { deps, calls, lines } = makeDeps();

    const code = await main([], deps);

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mutatedConfig.development).toBe(true);
    expect(calls[0]!.mutatedConfig.autoDiscover).toBe(true);
    expect(lines.some((l) => l.message.includes('Listening on'))).toBe(true);
  });

  it('`start` sets NODE_ENV=production and disables development', async () => {
    withEnv('NODE_ENV', 'test');
    withEnv(CHILD_ENV_FLAG, '1');
    const { deps, calls } = makeDeps();

    const code = await main(['start'], deps);

    expect(code).toBe(0);
    expect(process.env.NODE_ENV).toBe('production');
    expect(calls[0]!.mutatedConfig.development).toBe(false);
  });

  it('--port/--host/--routes/--config pass through to startVector and the mutated config', async () => {
    withEnv(CHILD_ENV_FLAG, '1');
    const { deps, calls } = makeDeps({ loadedConfig: { port: 9999, cors: { origin: 'https://cfg.example' } } });

    const code = await main(
      ['start', '--port', '1234', '--host', '0.0.0.0', '--routes', './custom-routes', '--config', './my.config.ts'],
      deps
    );

    expect(code).toBe(0);
    expect(calls[0]!.options.configPath).toBe('./my.config.ts');
    expect(calls[0]!.mutatedConfig.port).toBe(1234);
    expect(calls[0]!.mutatedConfig.hostname).toBe('0.0.0.0');
    expect(calls[0]!.mutatedConfig.routesDir).toBe('./custom-routes');
  });

  it('short options -p/-H override the loaded config (VEC-32 explicit set)', async () => {
    withEnv(CHILD_ENV_FLAG, '1');
    const { deps, calls } = makeDeps({ loadedConfig: { port: 9999, hostname: 'cfg-host' } });

    await main(['dev', '--no-watch', '-p', '4321', '-H', '10.0.0.2'], deps);

    expect(calls[0]!.mutatedConfig.port).toBe(4321);
    expect(calls[0]!.mutatedConfig.hostname).toBe('10.0.0.2');
  });

  it('--no-cors disables CORS even when the config sets cors (VEC-32)', async () => {
    withEnv(CHILD_ENV_FLAG, '1');
    const { deps, calls } = makeDeps({ loadedConfig: { cors: { origin: 'https://cfg.example' } } });

    await main(['dev', '--no-watch', '--no-cors'], deps);

    expect(calls[0]!.mutatedConfig.cors).toBe(false);
  });

  it('--help exits 0 with usage on stdout; -h with a command gives the VEC-32 hint and exits 2', async () => {
    const helpRun = makeDeps();
    expect(await main(['--help'], helpRun.deps)).toBe(0);
    expect(helpRun.lines).toEqual([
      { message: expect.stringContaining('Usage: vector [command] [options]'), level: 'info' },
    ]);

    const hintRun = makeDeps();
    expect(await main(['bogus', '-h'], hintRun.deps)).toBe(2);
    expect(hintRun.lines).toContainEqual({ message: '-h is now --help; use -H/--host', level: 'error' });
  });

  // VEC-125: `-h <value>` (the old `--host <value>`) gets the hint before or after the command.
  it.each([
    [['start', '-h', '127.0.0.1']],
    [['dev', '-h', '0.0.0.0']],
    [['-h', '0.0.0.0']],
    [['-h', '0.0.0.0', 'start']],
    [['start', '-p', '8080', '-h', '0.0.0.0']],
    [['dev', '-wh', '0.0.0.0']],
    [['-h', 'dev', '-h', '0.0.0.0']],
    // VEC-147: with the value attached, too.
    [['start', '-h=1.2.3.4']],
    [['dev', '-h0.0.0.0']],
    [['start', '-hlocalhost']],
    [['start', '-h::1']],
    [['-h=0.0.0.0']],
    [['-h0.0.0.0', 'start']],
    [['-h=127.0.0.1', '--port', '0', 'dev']],
  ])('%p exits 2 with the -h hint and starts nothing', async (argv) => {
    const { deps, calls, lines } = makeDeps();

    expect(await main(argv, deps)).toBe(2);
    expect(lines).toContainEqual({ message: '-h is now --help; use -H/--host', level: 'error' });
    expect(lines.some((line) => line.level === 'info')).toBe(false);
    expect(calls).toHaveLength(0);
  });

  // A `-h` with no value after it is help: last, before a flag or `--`, before the command, or `--help`.
  it.each([
    [['start', '-h']],
    [['-h', 'start']],
    [['start', '-h', '--port', '3000']],
    [['dev', '-h', '-H', '0.0.0.0']],
    [['start', '-h', '--', '0.0.0.0']],
    [['start', '0.0.0.0', '-h']],
    [['start', '--help', '0.0.0.0']],
    // VEC-147: `--help` never meant `--host`, so it prints the usage whatever follows it.
    [['--help', '0.0.0.0', 'start']],
    [['--help', 'bogus']],
    [['bogus', '--help']],
    // Short flags grouped after `-h` are flags, not an attached value.
    [['start', '-hw']],
    [['start', '-hv']],
    [['start', '-hp', '8080']],
    [['-hp8080', 'dev']],
  ])('%p prints the usage and exits 0', async (argv) => {
    const { deps, calls, lines } = makeDeps();

    expect(await main(argv, deps)).toBe(0);
    expect(lines).toEqual([{ message: expect.stringContaining('Usage: vector [command] [options]'), level: 'info' }]);
    expect(calls).toHaveLength(0);
  });

  // VEC-147: `dev` and `start` take no argument after the command. One they ignored (the host in
  // `vector start 0.0.0.0`) started the server on the defaults with exit 0.
  const HOST_HINT = '(use -H/--host to set the host)';
  const PORT_HINT = '(use -p/--port to set the port)';
  it.each([
    [['start', '0.0.0.0'], `0.0.0.0 ${HOST_HINT}`],
    [['dev', 'localhost'], `localhost ${HOST_HINT}`],
    [['start', '127.0.0.1'], `127.0.0.1 ${HOST_HINT}`],
    [['dev', '::'], `:: ${HOST_HINT}`],
    [['start', 'fe80::1'], `fe80::1 ${HOST_HINT}`],
    [['start', '8080'], `8080 ${PORT_HINT}`],
    [['dev', '0'], `0 ${PORT_HINT}`],
    [['start', 'api'], 'api'],
    [['dev', './routes'], './routes'],
    [['start', 'example.com'], 'example.com'],
    [['start', '0.0.0.0:8080'], '0.0.0.0:8080'],
    [['start', ''], "''"],
    [['start', 'first', '8080'], 'first'],
    [['start', '--port', '0', '0.0.0.0', '--host', '127.0.0.1'], `0.0.0.0 ${HOST_HINT}`],
    [['--no-watch', 'dev', '9000'], `9000 ${PORT_HINT}`],
    [['dev', '--', '0.0.0.0'], `0.0.0.0 ${HOST_HINT}`],
    [['start', '--', '--port', '8080'], '--port'],
  ])('%p exits 2 naming the argument, with the usage on stderr, and starts nothing', async (argv, named) => {
    withEnv(CHILD_ENV_FLAG, '1'); // A dev that ran would call the injected startVector, not spawn a child.
    const { deps, calls, lines } = makeDeps();

    expect(await main(argv, deps)).toBe(2);
    expect(lines).toEqual([
      { message: `Unexpected argument: ${named}`, level: 'error' },
      { message: expect.stringContaining('Usage: vector [command] [options]'), level: 'error' },
    ]);
    expect(calls).toHaveLength(0);
  });

  it('--help and --version still win over an unexpected argument', async () => {
    const help = makeDeps();
    expect(await main(['start', '0.0.0.0', '--help'], help.deps)).toBe(0);
    expect(help.lines).toEqual([{ message: expect.stringContaining('Usage: vector'), level: 'info' }]);

    const version = makeDeps();
    expect(await main(['dev', '0.0.0.0', '--version'], version.deps)).toBe(0);
    expect(version.lines).toEqual([{ message: expect.stringMatching(/^\d+\.\d+\.\d+/), level: 'info' }]);
    expect([...help.calls, ...version.calls]).toHaveLength(0);
  });

  it.each([
    [['--', 'start']],
    [['dev', '--no-watch', '--port', '4321', '--host', '127.0.0.1']],
  ])('%p (the command and options only) still starts the server', async (argv) => {
    withEnv(CHILD_ENV_FLAG, '1');
    const { deps, calls } = makeDeps();

    expect(await main(argv, deps)).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('--version prints the package version and exits 0', async () => {
    const { deps, lines } = makeDeps();
    const manifest = (await Bun.file(join(fileURLToPath(import.meta.url), '../../../../package.json')).json()) as {
      version: string;
    };

    expect(await main(['--version'], deps)).toBe(0);
    expect(lines).toEqual([{ message: manifest.version, level: 'info' }]);
  });

  it('start failures log an error line and exit 1', async () => {
    withEnv(CHILD_ENV_FLAG, '1');
    const lines: LogLine[] = [];
    const deps: CliDeps = {
      log: (message, level = 'info') => {
        lines.push({ message, level });
      },
      exit: () => {},
      startVector: (async () => {
        throw new Error('EADDRINUSE');
      }) as CliDeps['startVector'],
    };

    const code = await main(['start'], deps);

    expect(code).toBe(1);
    expect(lines.some((l) => l.level === 'error' && l.message.includes('Error: EADDRINUSE'))).toBe(true);
  });

  it('delegates `checkpoint` to runCheckpointCli and returns its exit code', async () => {
    const { deps, lines } = makeDeps();

    const code = await main(['checkpoint', 'warp'], deps);

    expect(code).toBe(1);
    expect(lines.some((l) => l.level === 'error' && l.message.includes('Unknown checkpoint command: warp'))).toBe(true);
    expect(lines.some((l) => l.message.includes('Usage: vector checkpoint <command>'))).toBe(true);
  });

  it('checkpoint list returns runCheckpointCli code 0 on empty storage', async () => {
    const { deps, lines } = makeDeps();

    const code = await main(
      ['checkpoint', 'list', '--experimental', '--storage', './.vector/nonexistent-vec41-test'],
      deps
    );

    expect(code).toBe(0);
    expect(lines.some((l) => l.message.includes('No checkpoints found.'))).toBe(true);
  });

  it('falls back to console-based default logging when `log` is not injected', async () => {
    withEnv(CHILD_ENV_FLAG, '1');
    const logged: string[] = [];
    const errored: string[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation((...msgs: unknown[]) => {
      logged.push(String(msgs[0]));
    });
    const errorSpy = spyOn(console, 'error').mockImplementation((...msgs: unknown[]) => {
      errored.push(String(msgs[0]));
    });

    const base = makeDeps();
    try {
      expect(await main(['--version'], { startVector: base.deps.startVector, exit: () => {} })).toBe(0);
      expect(await main(['teleport'], { startVector: base.deps.startVector, exit: () => {} })).toBe(2);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }

    expect(logged.some((m) => /^\d+\.\d+\.\d+$/.test(m.trim()))).toBe(true);
    expect(errored.some((m) => m.includes('Unknown command: teleport'))).toBe(true);
  });

  it('dev honors VECTOR_STARTUP_TIMEOUT_MS (valid value parsed)', async () => {
    withEnv(CHILD_ENV_FLAG, '1');
    withEnv('VECTOR_STARTUP_TIMEOUT_MS', '5000');
    const { deps, calls } = makeDeps();

    expect(await main(['dev'], deps)).toBe(0);
    expect(calls).toHaveLength(1);

    withEnv('VECTOR_STARTUP_TIMEOUT_MS', 'not-a-number');
    const invalid = makeDeps();
    expect(await main(['dev'], invalid.deps)).toBe(0);
  });

  it('resolveStartupTimeout rejects trailing garbage, floats, scientific notation, and non-positive values', () => {
    expect(resolveStartupTimeout('5000')).toBe(5000);
    expect(resolveStartupTimeout(' 2500 ')).toBe(2500);
    for (const bad of [undefined, '', '   ', '0', '-100', '30s', '1000.5', '1e4', '0x10', 'not-a-number']) {
      expect(resolveStartupTimeout(bad)).toBe(10_000);
    }
  });

  it('extracts routesDir statically in supervisor mode without executing config top-level side effects', async () => {
    withEnv(CHILD_ENV_FLAG, '');
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const configPath = join(process.cwd(), `.tmp.vector.cli-routes.${stamp}.ts`);
    const sentinelPath = join(process.cwd(), `.tmp.vector.sentinel.${stamp}`);
    const jsonConfigPath = join(process.cwd(), `.tmp.vector.cli-routes.${stamp}.json`);
    const sideEffectKey = `__vec82SupervisorSideEffect_${stamp}`;

    await Bun.write(
      configPath,
      `
      import { writeFileSync } from 'node:fs';
      // routesDir: '../commented-out'
      /* routesDir: '../block-commented' */
      writeFileSync(${JSON.stringify(sentinelPath)}, 'ran');
      (globalThis as any)[${JSON.stringify(sideEffectKey)}] = true;
      throw new Error('must not execute in supervisor');
      export default {
        port: '',
        note: 'https://example.com // not a comment',
        routesDir: '../external-routes',
      };
      `
    );
    await Bun.write(jsonConfigPath, JSON.stringify({ routesDir: '../json-routes' }));

    const captured: SupervisorDeps[] = [];
    try {
      const code = await main(['dev', '--config', configPath, '--port', '4123'], {
        log: () => {},
        exit: () => {},
        runDevSupervisor: async (supervisorDeps) => {
          captured.push(supervisorDeps);
        },
      });
      expect(code).toBe(0);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.routesDir).toBe('../external-routes');
      // Zero execution: neither the sentinel file nor global mutation ran in the supervisor.
      expect(existsSync(sentinelPath)).toBe(false);
      expect((globalThis as Record<string, unknown>)[sideEffectKey]).toBeUndefined();

      // JSON config files are also parsed statically.
      const jsonCode = await main(['dev', '--config', jsonConfigPath], {
        log: () => {},
        exit: () => {},
        runDevSupervisor: async (supervisorDeps) => {
          captured.push(supervisorDeps);
        },
      });
      expect(jsonCode).toBe(0);
      expect(captured[1]!.routesDir).toBe('../json-routes');

      // Explicit --routes overrides the config routesDir.
      const overrideCode = await main(['dev', '--config', configPath, '--routes', './cli-routes'], {
        log: () => {},
        exit: () => {},
        runDevSupervisor: async (supervisorDeps) => {
          captured.push(supervisorDeps);
        },
      });
      expect(overrideCode).toBe(0);
      expect(captured[2]!.routesDir).toBe('./cli-routes');

      // Static extractor handles template literals, quoted keys, and rejects interpolated templates.
      expect(extractStaticRoutesDir('export default { "routesDir": `../tpl-routes` };')).toBe('../tpl-routes');
      expect(extractStaticRoutesDir('export default { routesDir: `${base}/routes` };')).toBeUndefined();
      expect(extractStaticRoutesDir('const x = routesDir === "../nope";')).toBeUndefined();
    } finally {
      delete (globalThis as Record<string, unknown>)[sideEffectKey];
      rmSync(configPath, { force: true });
      rmSync(sentinelPath, { force: true });
      rmSync(jsonConfigPath, { force: true });
    }
  });

  it('tears down cleanly if SIGINT arrives while startVector() is still in flight', async () => {
    withEnv(CHILD_ENV_FLAG, '1');
    const signalListeners = new Map<string, Array<() => void>>();
    const exitCodes: number[] = [];
    let shutdownCalls = 0;
    let resolveStart!: (app: StartedVectorApp) => void;

    const mainPromise = main(['start'], {
      log: () => {},
      exit: (code) => {
        exitCodes.push(code);
      },
      onSignal: (event, listener) => {
        signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
      },
      offSignal: (event, listener) => {
        signalListeners.set(
          event,
          (signalListeners.get(event) ?? []).filter((l) => l !== listener)
        );
      },
      startVector: (() =>
        new Promise<StartedVectorApp>((resolve) => {
          resolveStart = resolve;
        })) as CliDeps['startVector'],
    });

    // Signal arrives while startVector() has not settled yet.
    expect(signalListeners.get('SIGINT')).toHaveLength(1);
    signalListeners.get('SIGINT')![0]!();

    resolveStart({
      server: { port: 3000, hostname: 'localhost' },
      config: { port: 3000, hostname: 'localhost' },
      stop: () => {},
      shutdown: async () => {
        shutdownCalls += 1;
      },
    } as unknown as StartedVectorApp);

    const code = await mainPromise;
    expect(code).toBe(0);
    expect(shutdownCalls).toBe(1);
    expect(exitCodes).toEqual([130]);
    expect(signalListeners.get('SIGINT')).toHaveLength(0);
    expect(signalListeners.get('SIGTERM')).toHaveLength(0);
  });

  it('does not log a startup error or double-exit if SIGTERM arrives before startVector() rejects', async () => {
    withEnv(CHILD_ENV_FLAG, '1');
    const signalListeners = new Map<string, Array<() => void>>();
    const exitCodes: number[] = [];
    const logged: LogLine[] = [];
    let rejectStart!: (error: Error) => void;

    const mainPromise = main(['start'], {
      log: (message, level = 'info') => {
        logged.push({ message, level });
      },
      exit: (code) => {
        exitCodes.push(code);
      },
      onSignal: (event, listener) => {
        signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
      },
      offSignal: (event, listener) => {
        signalListeners.set(
          event,
          (signalListeners.get(event) ?? []).filter((l) => l !== listener)
        );
      },
      startVector: (() =>
        new Promise<StartedVectorApp>((_resolve, reject) => {
          rejectStart = reject;
        })) as CliDeps['startVector'],
    });

    signalListeners.get('SIGTERM')![0]!();
    rejectStart(new Error('aborted during startup'));

    const code = await mainPromise;
    expect(code).toBe(0);
    expect(exitCodes).toEqual([143]);
    expect(logged.filter((l) => l.level === 'error')).toEqual([]);
    expect(signalListeners.get('SIGTERM')).toHaveLength(0);
  });

  it.each([
    ['a valid shutdownTimeoutMs bounds it', { shutdownTimeoutMs: 1500 }, 1500],
    ['an invalid one (which startup rejects) leaves the default', { shutdownTimeoutMs: 0.5 }, 10_000],
    ['without one, the default', {}, 10_000],
  ])('a signal after the config loads but before startVector() resolves: %s', async (_name, loadedConfig, expectedMs) => {
    withEnv(CHILD_ENV_FLAG, '1');
    const signalListeners = new Map<string, () => void>();
    const exitCodes: number[] = [];
    const delays: number[] = [];
    let resolveStart!: (app: StartedVectorApp) => void;
    let configLoaded!: () => void;
    const loaded = new Promise<void>((resolve) => {
      configLoaded = resolve;
    });
    // The shutdown deadline is a plain timer: record its delay instead of letting it run.
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((_handler: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return 0;
    }) as unknown as typeof setTimeout);

    try {
      const mainPromise = main(['start'], {
        log: () => {},
        exit: (code) => {
          exitCodes.push(code);
        },
        onSignal: (event, listener) => {
          signalListeners.set(event, listener);
        },
        offSignal: () => {},
        startVector: (async (options: StartVectorOptions = {}) => {
          await options.mutateConfig?.(
            { port: 3000, hostname: '127.0.0.1', routesDir: './routes', ...loadedConfig },
            { configSource: 'default' }
          );
          configLoaded();
          return new Promise<StartedVectorApp>((resolve) => {
            resolveStart = resolve;
          });
        }) as CliDeps['startVector'],
      });

      await loaded;
      delays.length = 0;
      signalListeners.get('SIGTERM')!();
      expect(delays).toEqual([expectedMs]);

      resolveStart({
        server: { port: 3000, hostname: '127.0.0.1' },
        config: { port: 3000, hostname: '127.0.0.1', ...loadedConfig },
        stop: () => {},
        shutdown: async () => {},
      } as unknown as StartedVectorApp);
      expect(await mainPromise).toBe(0);
      expect(exitCodes).toEqual([143]);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('captures synchronous throws from app.shutdown() inside shutdownAppOnce', async () => {
    withEnv(CHILD_ENV_FLAG, '1');
    const signalListeners = new Map<string, Array<() => void>>();
    const exitCodes: number[] = [];
    let shutdownCalls = 0;
    let resolveStart!: (app: StartedVectorApp) => void;
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    try {
      const mainPromise = main(['start'], {
        log: () => {},
        exit: (code) => {
          exitCodes.push(code);
        },
        onSignal: (event, listener) => {
          signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
        },
        offSignal: (event, listener) => {
          signalListeners.set(
            event,
            (signalListeners.get(event) ?? []).filter((l) => l !== listener)
          );
        },
        startVector: (() =>
          new Promise<StartedVectorApp>((resolve) => {
            resolveStart = resolve;
          })) as CliDeps['startVector'],
      });

      signalListeners.get('SIGINT')![0]!();
      resolveStart({
        server: { port: 3000, hostname: 'localhost' },
        config: { port: 3000, hostname: 'localhost' },
        stop: () => {},
        shutdown: () => {
          shutdownCalls += 1;
          throw new Error('sync shutdown failure');
        },
      } as unknown as StartedVectorApp);

      const code = await mainPromise;
      expect(code).toBe(0);
      expect(shutdownCalls).toBe(1);
      expect(exitCodes).toEqual([1]);
      expect(signalListeners.get('SIGINT')).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// VEC-132: under the dev supervisor, a child asked for port 0 listens on the port an earlier child got
// (`VECTOR_DEV_PORT`, which only the supervisor sets) and reports the port it listens on.
describe('cli main(): a dev child asked for port 0', () => {
  /** The port the fake server binds when asked for port 0. */
  const EPHEMERAL_PORT = 45678;
  const originalSend = process.send;

  afterEach(() => {
    process.send = originalSend;
  });

  interface ChildRun {
    /** The port `main()` asked `startVector` for. */
    requestedPort: unknown;
    /** The port reports sent to the supervisor. */
    portReports: unknown[];
  }

  async function run(
    argv: string[],
    { config = {}, pinnedPort, devChild = true }: { config?: object; pinnedPort?: string; devChild?: boolean } = {}
  ): Promise<ChildRun> {
    withEnv(CHILD_ENV_FLAG, devChild ? '1' : undefined);
    withEnv(DEV_CHILD_PORT_ENV, pinnedPort);
    withEnv('NODE_ENV', process.env.NODE_ENV); // `start` sets it.
    const sent: unknown[] = [];
    process.send = ((message: unknown) => {
      sent.push(message);
      return true;
    }) as typeof process.send;
    let requestedPort: unknown;
    const code = await main(argv, {
      log: () => {},
      exit: () => {
        throw new Error('exit must not be called when main() returns a code');
      },
      startVector: (async (options: StartVectorOptions = {}) => {
        const loaded = { hostname: '127.0.0.1', routesDir: './routes', ...config };
        const mutated = (await options.mutateConfig?.(loaded, { configSource: 'default' })) as { port: number };
        requestedPort = mutated.port;
        const port = mutated.port === 0 ? EPHEMERAL_PORT : mutated.port;
        return {
          server: { port, hostname: '127.0.0.1' },
          config: { ...mutated, port },
          stop: () => {},
          shutdown: async () => {},
        } as unknown as StartedVectorApp;
      }) as CliDeps['startVector'],
    });
    expect(code).toBe(0);
    const portReports = sent.filter((message) => (message as { type?: unknown }).type === DEV_CHILD_PORT_MESSAGE);
    return { requestedPort, portReports };
  }

  const reported = (port: number) => [{ type: DEV_CHILD_PORT_MESSAGE, port }];

  // @behaviour CLI-034
  it('listens on the port the supervisor passes, for port 0 from any flag form or the config', async () => {
    const cases: Array<[string[], object]> = [
      [['dev', '--port', '0'], {}],
      [['dev', '--port=0'], {}],
      [['dev', '-p0'], {}],
      [['dev', '--port', '0'], { port: 9999 }],
      [['dev'], { port: 0 }],
      [['dev'], { port: '0' }],
    ];
    for (const [argv, config] of cases) {
      const result = await run(argv, { config, pinnedPort: '41234' });
      expect({ argv, config, ...result }).toEqual({ argv, config, requestedPort: 41234, portReports: reported(41234) });
    }
  });

  // @behaviour CLI-034
  it('original repro: before the supervisor has a port, listens on port 0 and reports the port it got', async () => {
    expect(await run(['dev', '--port', '0'])).toEqual({ requestedPort: 0, portReports: reported(EPHEMERAL_PORT) });
  });

  // @behaviour CLI-034
  it('uses a non-zero port, from a flag, the config or the default, as given and reports nothing', async () => {
    const cases: Array<[string[], object, number]> = [
      [['dev', '--port', '8080'], {}, 8080],
      [['dev', '-p8080'], { port: 0 }, 8080],
      [['dev'], { port: 9999 }, 9999],
      [['dev'], {}, 3000],
    ];
    for (const [argv, config, port] of cases) {
      const result = await run(argv, { config, pinnedPort: '41234' });
      expect({ argv, config, ...result }).toEqual({ argv, config, requestedPort: port, portReports: [] });
    }
  });

  // @behaviour CLI-034
  it('outside a dev child, port 0 stays 0 whatever VECTOR_DEV_PORT holds', async () => {
    for (const argv of [
      ['dev', '--no-watch', '--port', '0'],
      ['start', '--port', '0'],
    ]) {
      const result = await run(argv, { pinnedPort: '41234', devChild: false });
      expect({ argv, ...result }).toEqual({ argv, requestedPort: 0, portReports: [] });
    }
  });
});
