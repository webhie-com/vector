#!/usr/bin/env bun

import { watch } from 'node:fs';
import { parseArgs } from 'node:util';
import { startVector } from '../start-vector';
import type { StartedVectorApp } from '../types';
import { CHILD_ENV_FLAG, runDevSupervisor, type SupervisorChild } from './dev-supervisor';
import { installGracefulShutdownHandlers } from './graceful-shutdown';
import { resolveCors, resolveHost, resolvePort, resolveRoutesDir } from './option-resolution';

// Compatibility layer for both Node and Bun
const args = typeof Bun !== 'undefined' ? Bun.argv.slice(2) : process.argv.slice(2);

// Handle checkpoint subcommand early — it has its own arg format
// and would conflict with the main parseArgs strict mode.
if (args[0] === 'checkpoint') {
  const { runCheckpointCli } = await import('../checkpoint/cli');
  await runCheckpointCli(args.slice(1));
  process.exit(0);
}

const { values, positionals } = parseArgs({
  args,
  options: {
    port: {
      type: 'string',
      short: 'p',
      default: '3000',
    },
    host: {
      type: 'string',
      short: 'h',
      default: 'localhost',
    },
    routes: {
      type: 'string',
      short: 'r',
      default: './routes',
    },
    watch: {
      type: 'boolean',
      short: 'w',
      default: true,
    },
    cors: {
      type: 'boolean',
    },
    config: {
      type: 'string',
      short: 'c',
    },
  },
  strict: true,
  allowPositionals: true,
});

const command = positionals[0] || 'dev';
const hasRoutesOption = args.some((arg) => arg === '--routes' || arg === '-r' || arg.startsWith('--routes='));
const hasHostOption = args.some((arg) => arg === '--host' || arg === '-h' || arg.startsWith('--host='));
const hasPortOption = args.some((arg) => arg === '--port' || arg === '-p' || arg.startsWith('--port='));

async function runDev() {
  const isDev = command === 'dev';
  const explicitConfigPath = values.config as string | undefined;

  // Supervisor mode: `vector dev --watch` outside a child process starts no
  // server itself; it spawns a child (`VECTOR_DEV_CHILD=1`) running the
  // single-process path below and restarts that child on file changes.
  if (isDev && values.watch && process.env[CHILD_ENV_FLAG] !== '1') {
    await runDevSupervisor({
      spawn: (command, options) => Bun.spawn(command, options) as unknown as SupervisorChild,
      watch: (path, options, listener) => watch(path, options, listener),
      execPath: process.execPath,
      scriptPath: Bun.main,
      args,
      cwd: process.cwd(),
      routesDir: resolveRoutesDir(undefined, hasRoutesOption, values.routes as string),
      configPath: explicitConfigPath,
      onSignal: (event, listener) => process.on(event, listener),
      offSignal: (event, listener) => process.off(event, listener),
      exit: (code) => process.exit(code),
    });
    return;
  }

  let server: any = null;
  let app: StartedVectorApp<any> | null = null;
  let removeShutdownHandlers: (() => void) | null = null;

  async function startServer(): Promise<{ server: any; app: StartedVectorApp<any>; config: any }> {
    // Create a timeout promise that rejects after 10 seconds
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new Error('Server startup timed out (10s)'));
      }, 10000);
    });

    // Create the actual server start promise
    const serverStartPromise = (async (): Promise<{ server: any; app: StartedVectorApp<any>; config: any }> => {
      app = await startVector({
        configPath: explicitConfigPath,
        mutateConfig: (loadedConfig) => {
          const config = { ...loadedConfig } as Record<string, any>;
          config.port = resolvePort(config.port, hasPortOption, values.port as string);
          config.hostname = resolveHost(config.hostname, hasHostOption, values.host as string);
          config.routesDir = resolveRoutesDir(config.routesDir, hasRoutesOption, values.routes as string);
          config.development = config.development ?? isDev;
          config.autoDiscover = true; // Always auto-discover routes

          config.cors = resolveCors(config.cors, isDev, values.cors as boolean | undefined);

          return config;
        },
      });

      server = app.server;
      const config = app.config as Record<string, any>;

      // Verify the server is actually running
      if (!server || !server.port) {
        throw new Error('Server started but is not responding correctly');
      }

      const cyan = '\x1b[36m';
      const reset = '\x1b[0m';

      console.log(`\nListening on ${cyan}http://${config.hostname}:${config.port}${reset}\n`);

      return { server, app, config };
    })();

    // Race between server startup and timeout
    return await Promise.race([serverStartPromise, timeoutPromise]);
  }

  try {
    // Start the server initially
    const result = await startServer();
    server = result.server;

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
    console.log(`
Usage: vector [command] [options]

Commands:
  dev       Start development server (default)
  start     Start production server
  checkpoint  Manage versioned checkpoints (publish, list, activate, rollback, remove)

Options:
  -p, --port <port>      Port to listen on (default: 3000)
  -h, --host <host>      Hostname to bind to (default: localhost)
  -r, --routes <dir>     Routes directory (dev/start)
  -w, --watch            Watch for file changes (default: true)
  -c, --config <path>    Path to config file (dev/start)
  --cors                 Enable CORS in dev (default: true; start never injects CORS)
`);
    process.exit(1);
}
