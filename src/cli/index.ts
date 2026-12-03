#!/usr/bin/env bun

import { existsSync, readFileSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { startVector } from '../start-vector';
import type { StartedVectorApp } from '../types';
import { CHILD_ENV_FLAG, runDevSupervisor, type SupervisorChild } from './dev-supervisor';
import { installGracefulShutdownHandlers } from './graceful-shutdown';
import { parseCliArgs, resolveCors, resolveHost, resolvePort, resolveRoutesDir } from './option-resolution';
import { startWithTimeout } from './startup-timeout';

// Compatibility layer for both Node and Bun
const args = typeof Bun !== 'undefined' ? Bun.argv.slice(2) : process.argv.slice(2);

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

// Handle checkpoint subcommand early — it has its own arg format
// and would conflict with the main parseArgs strict mode.
if (args[0] === 'checkpoint') {
  const { runCheckpointCli } = await import('../checkpoint/cli');
  await runCheckpointCli(args.slice(1));
  process.exit(0);
}

const parsed = parseCliArgs(args);

if (!parsed.ok) {
  console.error(`error: ${parsed.error.message}`);
  console.error(USAGE);
  process.exit(2);
}

const { values, positionals, explicit } = parsed.args;
const command = positionals[0] || 'dev';

if (values.help) {
  if (positionals.length > 0 && !KNOWN_COMMANDS.has(command)) {
    console.error('-h is now --help; use -H/--host');
    process.exit(2);
  }
  console.log(USAGE);
  process.exit(0);
}

if (values.version) {
  console.log(readPackageVersion());
  process.exit(0);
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

async function runDev() {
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
      args,
      cwd: process.cwd(),
      routesDir: resolveRoutesDir(undefined, explicit.has('routes'), values.routes),
      configPath: explicitConfigPath,
      onSignal: (event, listener) => process.on(event, listener),
      offSignal: (event, listener) => process.off(event, listener),
      exit: (code) => process.exit(code),
    });
    return;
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

    console.log(`\nListening on ${cyan}http://${config.hostname}:${config.port}${reset}\n`);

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

    console.error(`\n${red}Error: ${error.message || error}${reset}\n`);

    if (error.stack && process.env.NODE_ENV === 'development') {
      console.error(error.stack);
    }

    process.exit(1);
  }
}

switch (command) {
  case 'dev':
    await runDev();
    break;
  case 'start': {
    process.env.NODE_ENV = 'production';
    await runDev();
    break;
  }
  default:
    console.error(`Unknown command: ${command}`);
    console.error(USAGE);
    process.exit(2);
}
