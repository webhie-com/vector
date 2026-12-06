import { existsSync, readFileSync, watch } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { startVector as defaultStartVector } from '../start-vector';
import type { StartedVectorApp, VectorConfig } from '../types';
import { CHILD_ENV_FLAG, runDevSupervisor as defaultRunDevSupervisor, type SupervisorChild } from './dev-supervisor';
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
  /** Injectable for tests; defaults to `process.on`. */
  onSignal?: (event: 'SIGINT' | 'SIGTERM', listener: () => void) => void;
  /** Injectable for tests; defaults to `process.off`. */
  offSignal?: (event: 'SIGINT' | 'SIGTERM', listener: () => void) => void;
  /** Injectable for tests; defaults to `runDevSupervisor`. */
  runDevSupervisor?: typeof defaultRunDevSupervisor;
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

type StaticConfigToken =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string; interpolated: boolean }
  | { kind: 'punct'; value: string };

function decodeStringEscape(char: string): string {
  switch (char) {
    case 'n':
      return '\n';
    case 'r':
      return '\r';
    case 't':
      return '\t';
    case 'b':
      return '\b';
    case 'f':
      return '\f';
    case 'v':
      return '\v';
    case '0':
      return '\0';
    default:
      return char;
  }
}

function tokenizeConfigSource(source: string): StaticConfigToken[] {
  const tokens: StaticConfigToken[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i] ?? '';

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }

    // Skip `//` line comments.
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Skip `/* ... */` block comments.
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    // String and template literals.
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      let value = '';
      let interpolated = false;
      while (i < source.length) {
        const current = source[i] ?? '';
        if (current === '\\') {
          if (i + 1 < source.length) {
            value += decodeStringEscape(source[i + 1] ?? '');
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (quote === '`' && current === '$' && source[i + 1] === '{') {
          interpolated = true;
          i += 2;
          let depth = 1;
          while (i < source.length && depth > 0) {
            const inner = source[i] ?? '';
            if (inner === '\\') {
              i += 2;
              continue;
            }
            if (inner === "'" || inner === '"' || inner === '`') {
              const innerQuote = inner;
              i += 1;
              while (i < source.length && source[i] !== innerQuote) {
                i += source[i] === '\\' ? 2 : 1;
              }
              i += 1;
              continue;
            }
            if (inner === '{') {
              depth += 1;
            } else if (inner === '}') {
              depth -= 1;
            }
            i += 1;
          }
          continue;
        }
        if (current === quote) {
          i += 1;
          break;
        }
        value += current;
        i += 1;
      }
      tokens.push({ kind: 'string', value, interpolated });
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end] ?? '')) {
        end += 1;
      }
      tokens.push({ kind: 'ident', value: source.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '=') {
      if (source[i + 1] === '=' || source[i + 1] === '>') {
        const len = source[i + 1] === '=' && source[i + 2] === '=' ? 3 : 2;
        tokens.push({ kind: 'punct', value: source.slice(i, i + len) });
        i += len;
      } else {
        tokens.push({ kind: 'punct', value: '=' });
        i += 1;
      }
      continue;
    }

    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }

  return tokens;
}

/**
 * Extracts a static string literal `routesDir` from a config file's text without
 * importing or executing user code (used by the long-lived dev supervisor so top-level
 * side effects, timers, or connections in `vector.config.ts` never run in the supervisor).
 */
export function extractStaticRoutesDir(source: string): string | undefined {
  const tokens = tokenizeConfigSource(source);
  for (let i = 0; i + 2 < tokens.length; i += 1) {
    const key = tokens[i];
    const op = tokens[i + 1];
    const val = tokens[i + 2];
    if (!key || !op || !val) {
      continue;
    }

    const isRoutesDirKey =
      (key.kind === 'ident' && key.value === 'routesDir') ||
      (key.kind === 'string' && !key.interpolated && key.value === 'routesDir');
    if (!isRoutesDirKey) {
      continue;
    }
    if (op.kind !== 'punct' || (op.value !== ':' && op.value !== '=')) {
      continue;
    }
    if (val.kind === 'string' && !val.interpolated && val.value.length > 0) {
      return val.value;
    }
  }
  return undefined;
}

function resolveConfigRoutesDir(configPath?: string): string | undefined {
  const rawPath = configPath || 'vector.config.ts';
  const targetPath = isAbsolute(rawPath) ? rawPath : resolve(process.cwd(), rawPath);
  if (!existsSync(targetPath)) {
    return undefined;
  }

  try {
    const source = readFileSync(targetPath, 'utf8');
    if (targetPath.toLowerCase().endsWith('.json')) {
      const parsed = JSON.parse(source) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const dir = (parsed as Record<string, unknown>).routesDir;
        return typeof dir === 'string' && dir.length > 0 ? dir : undefined;
      }
      return undefined;
    }
    return extractStaticRoutesDir(source);
  } catch {
    return undefined;
  }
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
    let shutdownRequested = false;
    let appShutdownPromise: Promise<void> | null = null;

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
      getTarget: () => ({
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
          config.development = config.development ?? isDev;
          config.autoDiscover = true; // Always auto-discover routes

          config.cors = resolveCors(config.cors, isDev, values.cors);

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

      if (error instanceof Error && error.stack && process.env.NODE_ENV === 'development') {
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
