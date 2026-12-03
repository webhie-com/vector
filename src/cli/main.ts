import { existsSync, readFileSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { startVector as defaultStartVector } from '../start-vector';
import type { StartedVectorApp } from '../types';
import { CHILD_ENV_FLAG, runDevSupervisor, type SupervisorChild } from './dev-supervisor';
import { installGracefulShutdownHandlers } from './graceful-shutdown';
import { parseCliArgs, resolveCors, resolveHost, resolvePort, resolveRoutesDir } from './option-resolution';
import { startWithTimeout } from './startup-timeout';

export interface CliDeps {
  /** Injectable for tests (VEC-41); defaults to the real `startVector`. */
  startVector?: typeof defaultStartVector;
  /** Injectable for tests; defaults to `process.exit`. */
  exit?: (code: number) => void;
  /** Injectable for tests; defaults to `console.log`/`console.error`. */
  log?: (message: string, level?: 'info' | 'error') => void;
}

const KNOWN_COMMANDS = new Set(['dev', 'start', 'checkpoint']);

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;

const USAGE = `
Usage: vector [command] [options]

Commands:
  dev         Start development server (default)
  start       Start production server
  checkpoint  Manage versioned checkpoints (publish, list, activate, rollback, remove)

Options:
  -p, --port <port>      Port to listen on (default: 3000)
  -H, --host <host>      Hostname to bind to (default: localhost)
  -r, --routes <dir>     Routes directory (dev/start)
  -w, --watch            Watch for file changes (default: true; use --no-watch to disable)
  -c, --config <path>    Path to config file (dev/start)
      --cors             Enable dev CORS defaults when the config omits cors (start never injects CORS)
      --no-cors          Disable CORS, overriding any cors settings in the config file
  -h, --help             Show this help and exit
  -v, --version          Show the installed version and exit
`;

function defaultLog(message: string, level: 'info' | 'error' = 'info'): void {
  if (level === 'error') {
    console.error(message);
    return;
  }
  console.log(message);
}

function readPackageVersion(): string {
  let dir = import.meta.dir;

  for (let depth = 0; depth < 5; depth += 1) {
    const manifestPath = join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string; version?: string };
        if (manifest.name === 'vector-framework' && typeof manifest.version === 'string') {
          return manifest.version;
        }
      } catch {
        // Malformed manifest; keep walking up.
      }
    }

    const parent = resolve(dir, '..');
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  return '0.0.0';
}

function resolveStartupTimeout(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_STARTUP_TIMEOUT_MS;
  }

  const parsedValue = Number.parseInt(raw, 10);
  return Number.isFinite(parsedValue) && parsedValue > 0 ? parsedValue : DEFAULT_STARTUP_TIMEOUT_MS;
}

/**
 * CLI entry point (VEC-32 conventions preserved exactly).
 *
 * Returns the process exit code. On the production start/dev single-process
 * success path the returned promise never settles — the running server keeps
 * the event loop alive and signals drive the exit code — unless `startVector`
 * was injected (unit tests), where it resolves with `0`.
 */
export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const log = deps.log ?? defaultLog;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const startVector = deps.startVector ?? defaultStartVector;

  // Handle checkpoint subcommand early — it has its own arg format
  // and would conflict with the main parseArgs strict mode.
  if (argv[0] === 'checkpoint') {
    const { runCheckpointCli } = await import('../checkpoint/cli');
    return await runCheckpointCli(argv.slice(1), { log });
  }

  const parsed = parseCliArgs(argv);

  if (!parsed.ok) {
    log(`error: ${parsed.error.message}`, 'error');
    log(USAGE, 'error');
    return 2;
  }

  const { values, positionals, explicit } = parsed.args;
  const command = positionals[0] || 'dev';

  if (values.help) {
    if (positionals.length > 0 && !KNOWN_COMMANDS.has(command)) {
      log('-h is now --help; use -H/--host', 'error');
      return 2;
    }
    log(USAGE);
    return 0;
  }

  if (values.version) {
    log(readPackageVersion());
    return 0;
  }

  async function runDev(): Promise<number> {
    const isDev = command === 'dev';
    const explicitConfigPath = values.config;
    // `start` has no startup timeout (process managers own it); `dev` keeps the
    // 10 s budget, overridable via VECTOR_STARTUP_TIMEOUT_MS.
    const startupTimeoutMs = isDev
      ? resolveStartupTimeout(process.env.VECTOR_STARTUP_TIMEOUT_MS)
      : Number.POSITIVE_INFINITY;

    // Supervisor mode: `vector dev --watch` outside a child process starts no
    // server itself; it spawns a child (`VECTOR_DEV_CHILD=1`) running the
    // single-process path below and restarts that child on file changes.
    // `--no-watch` disables the supervisor (and therefore reloading) entirely.
    if (isDev && values.watch && process.env[CHILD_ENV_FLAG] !== '1') {
      await runDevSupervisor({
        spawn: (command, options) => Bun.spawn(command, options) as unknown as SupervisorChild,
        watch: (path, options, listener) => watch(path, options, listener),
        execPath: process.execPath,
        scriptPath: Bun.main,
        args: argv,
        cwd: process.cwd(),
        routesDir: resolveRoutesDir(undefined, explicit.has('routes'), values.routes),
        configPath: explicitConfigPath,
        onSignal: (event, listener) => process.on(event, listener),
        offSignal: (event, listener) => process.off(event, listener),
        exit,
      });

      // The supervisor only registers watchers/child/signals and returns;
      // the handles keep the process alive and `exit` propagates the child
      // code (130/143/…). Never resolve `main()` here in production, or the
      // shim's `process.exit` would kill the supervisor (exit 0).
      await new Promise<never>(() => {});
      return 0;
    }

    let app: StartedVectorApp<any> | null = null;
    let removeShutdownHandlers: (() => void) | null = null;

    const serverStartPromise = (async (): Promise<{ server: any; app: StartedVectorApp<any>; config: any }> => {
      const started = await startVector({
        configPath: explicitConfigPath,
        mutateConfig: (loadedConfig) => {
          const config = { ...loadedConfig } as Record<string, any>;
          config.port = resolvePort(config.port, explicit.has('port'), values.port);
          config.hostname = resolveHost(config.hostname, explicit.has('host'), values.host);
          config.routesDir = resolveRoutesDir(config.routesDir, explicit.has('routes'), values.routes);
          config.development = config.development ?? isDev;
          config.autoDiscover = true; // Always auto-discover routes

          config.cors = resolveCors(config.cors, isDev, values.cors);

          return config;
        },
      });

      const startedServer = started.server;
      const config = started.config as Record<string, any>;

      // Verify the server is actually running
      if (!startedServer || !startedServer.port) {
        throw new Error('Server started but is not responding correctly');
      }

      const cyan = '\x1b[36m';
      const reset = '\x1b[0m';

      log(`\nListening on ${cyan}http://${config.hostname}:${config.port}${reset}\n`);

      return { server: startedServer, app: started, config };
    })();

    try {
      // `app` is assigned ONLY from the resolved race result; a start that
      // finishes after the timeout is torn down by `startWithTimeout`.
      const result = await startWithTimeout(() => serverStartPromise, startupTimeoutMs, {
        onLateStart: (late) => late.app.shutdown(),
      });
      app = result.app;

      if (!removeShutdownHandlers) {
        removeShutdownHandlers = installGracefulShutdownHandlers({
          getTarget: () => app,
        });
      }
    } catch (error: any) {
      const red = '\x1b[31m';
      const reset = '\x1b[0m';

      log(`\n${red}Error: ${error.message || error}${reset}\n`, 'error');

      if (error.stack && process.env.NODE_ENV === 'development') {
        log(error.stack, 'error');
      }

      return 1;
    }

    // Production: stay alive until a signal exits the process (VEC-32).
    // With an injected `startVector` (unit tests) remove the signal handlers
    // so `main()` settles without leaking listeners into the test process.
    if (deps.startVector) {
      removeShutdownHandlers?.();
      return 0;
    }
    await new Promise<never>(() => {});
    return 0;
  }

  switch (command) {
    case 'dev':
      return await runDev();
    case 'start': {
      process.env.NODE_ENV = 'production';
      return await runDev();
    }
    default:
      log(`Unknown command: ${command}`, 'error');
      log(USAGE, 'error');
      return 2;
  }
}
