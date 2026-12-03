import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHILD_ENV_FLAG } from '../../../src/cli/dev-supervisor';
import { type CliDeps, main } from '../../../src/cli/main';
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
      const loaded = { port: 3000, hostname: '127.0.0.1', routesDir: './routes', ...(overrides.loadedConfig ?? {}) };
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

    const code = await main(['checkpoint', 'list', '--storage', './.vector/nonexistent-vec41-test'], deps);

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
});
