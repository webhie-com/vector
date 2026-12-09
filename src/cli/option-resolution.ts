import { parseArgs } from 'node:util';
import type { CorsOptions } from '../types';

export interface CliOptionValues {
  port: string;
  host: string;
  routes: string;
  watch: boolean;
  cors?: boolean;
  config?: string;
  help: boolean;
  version: boolean;
}

export interface ParsedCliArgs {
  values: CliOptionValues;
  positionals: string[];
  // Option names explicitly present on the command line (via tokens), so
  // `-p8080`, `--port=8080` and `-p 8080` all count as an explicit `port`.
  explicit: Set<string>;
  // `-h` is on the command line, not only `--help`: only `-h` was ever `--host`.
  hGiven: boolean;
  // A `-h` directly followed by a positional other than the first, such as `start -h 0.0.0.0`:
  // the old `--host <value>` spelling after the command.
  hValueAfterCommand: boolean;
}

export interface CliParseError {
  code: string;
  message: string;
}

export type ParseCliArgsResult = { ok: true; args: ParsedCliArgs } | { ok: false; error: CliParseError };

function parse(args: string[]) {
  return parseArgs({
    args,
    options: {
      port: {
        type: 'string',
        short: 'p',
        default: '3000',
      },
      host: {
        type: 'string',
        short: 'H',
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
      help: {
        type: 'boolean',
        short: 'h',
        default: false,
      },
      version: {
        type: 'boolean',
        short: 'v',
        default: false,
      },
    },
    allowNegative: true,
    tokens: true,
    strict: true,
    allowPositionals: true,
  });
}

/** Whether `group` (an argument such as `-hw`) holds a short flag the CLI does not know. */
function hasUnknownShortFlag(group: string): boolean {
  try {
    parse([group]);
    return false;
  } catch (error) {
    return (error as { code?: unknown })?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION';
  }
}

/**
 * Splits `-h=<value>` and `-h<value>`, the old `--host` spelling with the value attached, into
 * `-h <value>`, so that they get the same hint. `parseArgs` reads them as a group of short flags, so
 * one is split only when that group holds an unknown flag (`-hw` stays help and watch), never after
 * `--`, and never into a value that starts with `-`.
 */
function splitAttachedHValues(argv: string[]): string[] {
  const terminator = argv.indexOf('--');
  return argv.flatMap((arg, index) => {
    const value = /^-h=?([^-].*)$/s.exec(arg)?.[1];
    if (value === undefined || (terminator !== -1 && index > terminator) || !hasUnknownShortFlag(arg)) {
      return [arg];
    }
    return ['-h', value];
  });
}

export function parseCliArgs(argv: string[]): ParseCliArgsResult {
  try {
    const { values, positionals, tokens } = parse(splitAttachedHValues(argv));

    const explicit = new Set(
      tokens.filter((token) => token.kind === 'option').map((token) => (token as { name: string }).name)
    );
    const isH = (token: (typeof tokens)[number]) => token.kind === 'option' && token.rawName === '-h';
    const firstPositional = tokens.find((token) => token.kind === 'positional');
    const hValueAfterCommand = tokens.some((token, index) => {
      const next = tokens[index + 1];
      const nextIsValue = next?.kind === 'positional' && next !== firstPositional;
      return isH(token) && nextIsValue;
    });

    return {
      ok: true,
      args: {
        values: {
          port: values.port as string,
          host: values.host as string,
          routes: values.routes as string,
          watch: values.watch as boolean,
          cors: values.cors as boolean | undefined,
          config: values.config as string | undefined,
          help: values.help as boolean,
          version: values.version as boolean,
        },
        positionals,
        explicit,
        hGiven: tokens.some(isH),
        hValueAfterCommand,
      },
    };
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    return {
      ok: false,
      error: {
        code: typeof code === 'string' ? code : 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export function resolveRoutesDir(
  configRoutesDir: string | null | undefined,
  hasRoutesOption: boolean,
  cliRoutes: string
): string {
  if (hasRoutesOption) {
    return cliRoutes;
  }

  return configRoutesDir ?? cliRoutes;
}

const STRICT_BASE10_INT_RE = /^\d+$/;

function parseAndValidatePort(value: unknown): number {
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!STRICT_BASE10_INT_RE.test(trimmed)) {
      throw new Error(`Invalid port value: ${value}`);
    }
    parsed = Number(trimmed);
  } else {
    throw new Error(`Invalid port value: ${String(value)}`);
  }

  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid port value: ${String(value)}`);
  }

  return parsed;
}

export function resolvePort(
  configPort: string | number | null | undefined,
  hasPortOption: boolean,
  cliPort: string
): number {
  if (hasPortOption) {
    return parseAndValidatePort(cliPort);
  }

  const resolved = configPort ?? cliPort;
  return parseAndValidatePort(resolved);
}

export function resolveHost(configHost: string | null | undefined, hasHostOption: boolean, cliHost: string): string {
  const resolved = hasHostOption ? cliHost : (configHost ?? cliHost);

  if (typeof resolved !== 'string' || resolved.length === 0) {
    throw new Error(`Invalid host value: ${String(resolved)}`);
  }

  return resolved;
}

export function resolveCors(
  configCors: CorsOptions | false | undefined,
  isDev: boolean,
  cliCors?: boolean
): CorsOptions | false | undefined {
  // `--no-cors` is an explicit CLI decision: it wins over any `cors` entry in
  // the config file, so `vector dev --no-cors` never emits Access-Control-*
  // headers (documented in the usage text).
  if (cliCors === false) {
    return false;
  }

  if (configCors !== undefined) {
    return configCors;
  }

  // `vector start` never injects CORS: without an explicit config entry,
  // responses carry no Access-Control-* headers.
  if (!isDev) {
    return undefined;
  }

  return {
    origin: '*',
    credentials: false,
    allowHeaders: 'Content-Type, Authorization',
    allowMethods: 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    exposeHeaders: 'Authorization',
    maxAge: 86400,
  };
}
