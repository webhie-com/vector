import { existsSync, readFileSync, watch } from 'node:fs';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { isShutdownTimeoutMs } from '../core/vector-runtime';
import { startVector as defaultStartVector } from '../start-vector';
import type { StartedVectorApp, VectorConfig } from '../types';
import type { BunCompilerCapabilities } from '../utils/bun-compiler';
import { resolveDevelopmentMode } from '../utils/environment';
import {
  CHILD_ENV_FLAG,
  DEV_CHILD_PORT_ENV,
  DEV_CHILD_PORT_MESSAGE,
  DEV_CHILD_ROUTES_DIR_MESSAGE,
  runDevSupervisor as defaultRunDevSupervisor,
  type SupervisorChild,
} from './dev-supervisor';
import { type BuildSpawnFn, runBuildCli, runCompileCli, runGenerateCli } from './generate-build';
import { installGracefulShutdownHandlers } from './graceful-shutdown';
import { parseCliArgs, resolveCors, resolveHost, resolvePort, resolveRoutesDir } from './option-resolution';
import { startWithTimeout } from './startup-timeout';
import { extractStaticRoutesDir, readStaticConfigMetadata } from './static-config-extract';

export { extractStaticRoutesDir };

export interface CliDeps {
  /** Injectable for tests (VEC-41); defaults to the real `startVector`. */
  startVector?: typeof defaultStartVector;
  /** Injectable for tests; defaults to `process.exit`. */
  exit?: (code: number) => void;
  /** Injectable for tests; defaults to `console.log`/`console.error`. */
  log?: (message: string, level?: 'info' | 'error') => void;
  /** Injectable for tests; defaults to `process.on`. */
  onSignal?: (event: 'SIGINT' | 'SIGTERM', listener: () => void) => void;
  /** Injectable for tests; defaults to `process.off`. */
  offSignal?: (event: 'SIGINT' | 'SIGTERM', listener: () => void) => void;
  /** Injectable for tests; defaults to `runDevSupervisor`. */
  runDevSupervisor?: typeof defaultRunDevSupervisor;
  /** Injectable for tests; defaults to `Bun.spawnSync` for `vector build` / `vector compile`. */
  spawn?: BuildSpawnFn;
  /** Injectable Bun compiler capabilities for `vector compile` tests. */
  compilerCapabilities?: BunCompilerCapabilities;
  /** Injectable working directory for `vector generate` / `vector build` / `vector compile` tests. */
  cwd?: string;
}

const KNOWN_COMMANDS = new Set(['dev', 'start', 'generate', 'build', 'compile', 'checkpoint']);

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;

const USAGE = `
Usage: vector [command] [options]

Commands:
  dev         Start development server (default)
  start       Start production server
  generate    Generate static route manifest (.vector/routes.generated.ts)
  build       Generate static route manifest and compile with \`bun build --compile\`
  compile     Generate static route manifest and compile standalone binary (AOT when supported)
  checkpoint  [experimental] Manage versioned checkpoints (publish, list, activate, rollback, remove)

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

const STRICT_BASE10_INT_RE = /^\d+$/;

export function resolveStartupTimeout(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_STARTUP_TIMEOUT_MS;
  }

  const trimmed = raw.trim();
  if (!STRICT_BASE10_INT_RE.test(trimmed)) {
    return DEFAULT_STARTUP_TIMEOUT_MS;
  }

  const parsedValue = Number(trimmed);
  return Number.isSafeInteger(parsedValue) && parsedValue > 0 ? parsedValue : DEFAULT_STARTUP_TIMEOUT_MS;
}

/** For an argument after `dev` or `start`; one that looks like a host or a port was meant for `--host` or `--port`. */
function unexpectedArgumentMessage(arg: string): string {
  if (STRICT_BASE10_INT_RE.test(arg)) {
    return `Unexpected argument: ${arg} (use -p/--port to set the port)`;
  }
  if (arg === 'localhost' || isIP(arg) !== 0) {
    return `Unexpected argument: ${arg} (use -H/--host to set the host)`;
  }
  return `Unexpected argument: ${arg || "''"}`;
}

function resolveConfigRoutesDir(configPath?: string): string | undefined {
  return readStaticConfigMetadata(configPath).routesDir;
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

  // Handle subcommands with dedicated option grammars early so they never
  // conflict with the main dev/start strict parseArgs table.
  if (argv[0] === 'checkpoint') {
    const { runCheckpointCli } = await import('../checkpoint/cli');
    return await runCheckpointCli(argv.slice(1), { log });
  }
  if (argv[0] === 'generate') {
    return await runGenerateCli(argv.slice(1), { log, cwd: deps.cwd });
  }
  if (argv[0] === 'build') {
    return await runBuildCli(argv.slice(1), { log, cwd: deps.cwd, spawn: deps.spawn });
  }
  if (argv[0] === 'compile') {
    return await runCompileCli(argv.slice(1), {
      log,
      cwd: deps.cwd,
      spawn: deps.spawn,
      capabilities: deps.compilerCapabilities,
    });
  }

  const parsed = parseCliArgs(argv);

  if (!parsed.ok) {
    log(`error: ${parsed.error.message}`, 'error');
    log(USAGE, 'error');
    return 2;
  }

  const { values, positionals, explicit, hGiven, hValueAfterCommand } = parsed.args;
  const command = positionals[0] || 'dev';

  if (values.help) {
    // `-h <value>` is the old `--host <value>`; before the command, the value reads as an unknown command.
    // `--help` never meant `--host`, so it prints the usage whatever follows it.
    if (hGiven && ((positionals.length > 0 && !KNOWN_COMMANDS.has(command)) || hValueAfterCommand)) {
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

  // `dev` and `start` take no argument after the command. Ignoring one, such as the host in
  // `vector start 0.0.0.0`, would start the server on the defaults (localhost) instead.
  const unexpected = positionals[1];
  if ((command === 'dev' || command === 'start') && unexpected !== undefined) {
    log(unexpectedArgumentMessage(unexpected), 'error');
    log(USAGE, 'error');
    return 2;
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
      const configRoutesDir = explicit.has('routes') ? undefined : resolveConfigRoutesDir(explicitConfigPath);
      const runSupervisor = deps.runDevSupervisor ?? defaultRunDevSupervisor;
      await runSupervisor({
        spawn: (command, options) => Bun.spawn(command, options) as unknown as SupervisorChild,
        watch: (path, options, listener) => watch(path, options, listener),
        execPath: process.execPath,
        scriptPath: Bun.main,
        args: argv,
        cwd: process.cwd(),
        routesDir: resolveRoutesDir(configRoutesDir, explicit.has('routes'), values.routes),
        configPath: explicitConfigPath,
        onSignal: deps.onSignal ?? ((event, listener) => process.on(event, listener)),
        offSignal: deps.offSignal ?? ((event, listener) => process.off(event, listener)),
        exit,
      });

      if (deps.runDevSupervisor) {
        return 0;
      }

      // The supervisor only registers watchers/child/signals and returns;
      // the handles keep the process alive and `exit` propagates the child
      // code (130/143/…). Never resolve `main()` here in production, or the
      // shim's `process.exit` would kill the supervisor (exit 0).
      await new Promise<never>(() => {});
      return 0;
    }

    interface StartedServerHandle {
      server: StartedVectorApp['server'];
      app: StartedVectorApp;
      config: VectorConfig;
    }

    let app: StartedVectorApp | null = null;
    // Bounds a shutdown that a signal starts before `app` exists, once the config has loaded.
    let configuredShutdownTimeoutMs: number | undefined;
    let shutdownRequested = false;
    let appShutdownPromise: Promise<void> | null = null;
    // A dev child asked for port 0 tells the supervisor which port it got, for the next child.
    let reportPortToSupervisor = false;

    const shutdownAppOnce = (target: StartedVectorApp): Promise<void> => {
      if (!appShutdownPromise) {
        appShutdownPromise = Promise.resolve().then(() => target.shutdown());
      }
      return appShutdownPromise;
    };

    let serverStartPromise: Promise<StartedServerHandle> | null = null;

    // Register graceful shutdown BEFORE `startVector()` so SIGINT/SIGTERM arriving
    // during startup triggers clean teardown once started rather than leaking resources.
    const removeShutdownHandlers = installGracefulShutdownHandlers({
      on: deps.onSignal,
      off: deps.offSignal,
      exit,
      // Under the dev supervisor a Ctrl+C reaches this process twice (the terminal signals the whole
      // process group, and the supervisor forwards what it receives so that `kill <supervisor-pid>`
      // works too). The repeat is that duplicate; a real second signal makes the supervisor kill us.
      repeatSignalForcesExit: !(isDev && process.env[CHILD_ENV_FLAG] === '1'),
      getTarget: () => ({
        timeoutMs: app?.config.shutdownTimeoutMs ?? configuredShutdownTimeoutMs,
        shutdown: async () => {
          shutdownRequested = true;
          if (app) {
            await shutdownAppOnce(app);
            return;
          }
          if (serverStartPromise) {
            let started: StartedServerHandle;
            try {
              started = await serverStartPromise;
            } catch {
              // Startup failed; nothing started to tear down.
              return;
            }
            await shutdownAppOnce(started.app);
          }
        },
      }),
    });

    const startServerTask: Promise<StartedServerHandle> = (async (): Promise<StartedServerHandle> => {
      const started = await startVector({
        configPath: explicitConfigPath,
        mutateConfig: (loadedConfig) => {
          const config: VectorConfig = { ...loadedConfig };
          config.port = resolvePort(config.port, explicit.has('port'), values.port);
          config.hostname = resolveHost(config.hostname, explicit.has('host'), values.host);
          config.routesDir = resolveRoutesDir(config.routesDir, explicit.has('routes'), values.routes);
          if (process.env[CHILD_ENV_FLAG] === '1') {
            // Tell the dev supervisor which routes directory the loaded config uses, so it watches it even
            // if a route file then fails to load (VEC-104).
            process.send?.({ type: DEV_CHILD_ROUTES_DIR_MESSAGE, routesDir: resolve(config.routesDir) });
            // For port 0, listen on the port an earlier dev child got, so a reload keeps the URL (VEC-132).
            reportPortToSupervisor = config.port === 0;
            const pinnedPort = process.env[DEV_CHILD_PORT_ENV];
            if (reportPortToSupervisor && pinnedPort) {
              config.port = Number(pinnedPort);
            }
          }
          config.development = config.development ?? isDev;
          config.autoDiscover = true; // Always auto-discover routes

          config.cors = resolveCors(config.cors, isDev, values.cors);

          // An invalid value fails startup; until then the default bounds a shutdown.
          if (isShutdownTimeoutMs(config.shutdownTimeoutMs)) {
            configuredShutdownTimeoutMs = config.shutdownTimeoutMs;
          }

          return config;
        },
      });

      const startedServer = started.server;
      const config = started.config;

      // Verify the server is actually running
      if (!startedServer || !startedServer.port) {
        await shutdownAppOnce(started).catch(() => {});
        throw new Error('Server started but is not responding correctly');
      }

      if (reportPortToSupervisor) {
        process.send?.({ type: DEV_CHILD_PORT_MESSAGE, port: startedServer.port });
      }

      if (!shutdownRequested) {
        const cyan = '\x1b[36m';
        const reset = '\x1b[0m';
        log(`\nListening on ${cyan}http://${config.hostname}:${config.port}${reset}\n`);
      }

      return { server: startedServer, app: started, config };
    })();
    serverStartPromise = startServerTask;

    try {
      // `app` is assigned ONLY from the resolved race result; a start that
      // finishes after the timeout is torn down by `startWithTimeout`.
      const result = await startWithTimeout(() => startServerTask, startupTimeoutMs, {
        onLateStart: (late) => shutdownAppOnce(late.app),
      });
      app = result.app;

      if (shutdownRequested) {
        await shutdownAppOnce(result.app);
      }
    } catch (error: unknown) {
      if (shutdownRequested) {
        if (deps.startVector) {
          // Let the signal handler finish its rejection path and clean up listeners in unit tests.
          await Promise.resolve();
          removeShutdownHandlers();
          return 0;
        }
        // In production, the signal handler owns process exit (130/143); avoid racing with `return 1`.
        await new Promise<never>(() => {});
      }

      removeShutdownHandlers();

      const red = '\x1b[31m';
      const reset = '\x1b[0m';
      const message = error instanceof Error ? error.message : String(error);

      log(`\n${red}Error: ${message || String(error)}${reset}\n`, 'error');

      if (error instanceof Error && error.stack && resolveDevelopmentMode()) {
        log(error.stack, 'error');
      }

      return 1;
    }

    // Production: stay alive until a signal exits the process (VEC-32).
    // With an injected `startVector` (unit tests) remove the signal handlers
    // so `main()` settles without leaking listeners into the test process.
    if (deps.startVector) {
      removeShutdownHandlers();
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
