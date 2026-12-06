export interface BunCompilerCapabilities {
  /** Whether the installed Bun binary supports AOT compilation (`bun compile` or `bun build --compile --aot`). */
  hasAotCompile: boolean;
  /** Whether the standalone `bun compile` subcommand is supported (vs `bun build --compile --aot`). */
  hasCompileSubcommand: boolean;
  /** Whether `bun build --compile` supports `--bytecode` and `--bytecode-order`. */
  hasBytecodeOrder: boolean;
  /** Flag used by AOT-capable Bun builds to record an execution order profile. */
  recordOrderFlag: '--aot-record-order' | '--record-order';
  /** Flag used by AOT-capable Bun builds to apply an execution order profile. */
  aotOrderFlag: '--aot-order' | '--order';
}

export interface BunHelpProbeResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type BunHelpProbeFn = (cmd: string[]) => BunHelpProbeResult;

export interface BuildCompileArgsOptions {
  bunExecPath?: string;
  entrypoint: string;
  outfile: string;
  /** Explicitly require Bun AOT compilation (`--aot`). Fails fast when unsupported. */
  aot?: boolean;
  /** Record execution order profile (`--record-order` / `--aot-record-order`). */
  recordOrder?: boolean;
  /** Path to an execution/bytecode order profile (`--order` / `--bytecode-order`). */
  orderFile?: string;
  /** Emit compiler explanations (`--explain` or `--explain=<val>`). */
  explain?: boolean | string;
  /** Additional Bun compiler flags forwarded verbatim. */
  forwardedFlags?: string[];
}

export interface BuildCheckpointAotCompileArgsOptions {
  bunExecPath?: string;
  entrypointPath: string;
  outputPath: string;
}

const capabilitiesCache = new Map<string, BunCompilerCapabilities>();

function defaultHelpProbe(cmd: string[]): BunHelpProbeResult {
  const result = Bun.spawnSync(cmd, {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout ? result.stdout.toString() : '',
    stderr: result.stderr ? result.stderr.toString() : '',
  };
}

/**
 * Probes the given Bun binary once (cached per `bunExecPath`) to determine
 * whether AOT compilation (`bun compile` / `bun build --compile --aot`) and
 * `--bytecode-order` are supported. Pass a custom `probe` in unit tests for
 * deterministic capability checks without spawning subprocesses.
 */
export function detectBunAotSupport(
  bunExecPath: string = process.execPath,
  probe?: BunHelpProbeFn
): BunCompilerCapabilities {
  if (probe === undefined) {
    const cached = capabilitiesCache.get(bunExecPath);
    if (cached) {
      return cached;
    }
  }

  const runProbe = probe ?? defaultHelpProbe;
  const compileHelp = runProbe([bunExecPath, 'compile', '--help']);
  const buildHelp = runProbe([bunExecPath, 'build', '--help']);

  const compileOutput = `${compileHelp.stdout}\n${compileHelp.stderr}`;
  const buildOutput = `${buildHelp.stdout}\n${buildHelp.stderr}`;

  const hasCompileSubcommand =
    compileHelp.exitCode === 0 &&
    !compileOutput.includes('Script not found') &&
    (compileOutput.includes('--outfile') || compileOutput.includes('--aot') || /\bbun\s+compile\b/.test(compileOutput));

  const buildHasAot = buildHelp.exitCode === 0 && /(?:^|\s)--aot(?:\s|=|,|$)/m.test(buildOutput);
  const hasAotCompile = hasCompileSubcommand || buildHasAot;
  const hasBytecodeOrder = buildHelp.exitCode === 0 && buildOutput.includes('--bytecode-order');

  const combinedAotHelp = `${hasCompileSubcommand ? compileOutput : ''}\n${buildOutput}`;
  const recordOrderFlag: '--aot-record-order' | '--record-order' = combinedAotHelp.includes('--aot-record-order')
    ? '--aot-record-order'
    : combinedAotHelp.includes('--record-order')
      ? '--record-order'
      : '--aot-record-order';
  const aotOrderFlag: '--aot-order' | '--order' = combinedAotHelp.includes('--aot-order') ? '--aot-order' : '--order';

  const capabilities: BunCompilerCapabilities = {
    hasAotCompile,
    hasCompileSubcommand,
    hasBytecodeOrder,
    recordOrderFlag,
    aotOrderFlag,
  };

  if (probe === undefined) {
    capabilitiesCache.set(bunExecPath, capabilities);
  }

  return capabilities;
}

export function resetBunAotSupportCache(): void {
  capabilitiesCache.clear();
}

/**
 * Pure argv builder for `vector compile`.
 *
 * - On AOT-capable Bun binaries (`capabilities.hasAotCompile`), emits `bun compile`
 *   (or `bun build --compile --aot`) forwarding `--outfile`, `--aot-record-order`
 *   (for `--record-order`), `--order` / `--aot-order`, and `--explain`.
 * - On stable Bun builds without AOT (`!capabilities.hasAotCompile`), emits
 *   `bun build --compile --outfile <path>`, maps `--order <file>` to
 *   `--bytecode --bytecode-order <file>`, and fails fast with actionable errors
 *   if AOT-only flags (`--record-order`, `--explain`, or explicit `--aot`) are set.
 */
export function buildCompileArgs(options: BuildCompileArgsOptions, capabilities: BunCompilerCapabilities): string[] {
  const bunExecPath = options.bunExecPath ?? process.execPath;
  const forwarded = options.forwardedFlags ?? [];

  if (options.recordOrder && options.orderFile) {
    throw new Error(
      "Cannot combine '--record-order' with '--order': record an order file first with '--record-order', then recompile with '--order <file>'."
    );
  }

  if (capabilities.hasAotCompile) {
    const cmd = capabilities.hasCompileSubcommand
      ? [bunExecPath, 'compile']
      : [bunExecPath, 'build', '--compile', '--aot'];

    cmd.push('--outfile', options.outfile);

    if (options.recordOrder) {
      cmd.push(capabilities.recordOrderFlag);
    }
    if (options.orderFile) {
      cmd.push(capabilities.aotOrderFlag, options.orderFile);
    }
    if (typeof options.explain === 'string') {
      cmd.push(`--explain=${options.explain}`);
    } else if (options.explain === true) {
      cmd.push('--explain');
    }

    cmd.push(...forwarded);
    cmd.push(options.entrypoint);
    return cmd;
  }

  if (options.recordOrder) {
    throw new Error(
      "Option '--record-order' (--aot-record-order) requires an AOT-capable Bun binary (supporting `bun compile` or `bun build --compile --aot`). " +
        'Upgrade to an AOT-capable Bun build or omit `--record-order`.'
    );
  }
  if (options.explain !== undefined && options.explain !== false) {
    throw new Error(
      "Option '--explain' requires an AOT-capable Bun binary (supporting `bun compile` or `bun build --compile --aot`). " +
        'Upgrade to an AOT-capable Bun build or omit `--explain`.'
    );
  }
  if (options.aot) {
    throw new Error(
      "Option '--aot' requires an AOT-capable Bun binary (supporting `bun compile` or `bun build --compile --aot`). " +
        'Upgrade to an AOT-capable Bun build or omit `--aot` to compile with `bun build --compile`.'
    );
  }

  const cmd = [bunExecPath, 'build', '--compile'];

  if (options.orderFile) {
    if (!capabilities.hasBytecodeOrder) {
      throw new Error(
        "Option '--order' requires Bun `--bytecode-order` or AOT support, which is not available in the installed Bun binary."
      );
    }
    const hasBytecodeFlag = forwarded.some((flag) => flag === '--bytecode' || flag.startsWith('--bytecode='));
    if (!hasBytecodeFlag) {
      cmd.push('--bytecode');
    }
    cmd.push('--bytecode-order', options.orderFile);
  }

  cmd.push('--outfile', options.outfile);
  cmd.push(...forwarded);
  cmd.push(options.entrypoint);
  return cmd;
}

/**
 * Pure argv builder for compiling an opt-in AOT checkpoint executable in `CheckpointBundler`.
 */
export function buildCheckpointAotCompileArgs(
  options: BuildCheckpointAotCompileArgsOptions,
  capabilities: BunCompilerCapabilities
): string[] {
  const bunExecPath = options.bunExecPath ?? process.execPath;

  if (capabilities.hasAotCompile) {
    if (capabilities.hasCompileSubcommand) {
      return [bunExecPath, 'compile', '--outfile', options.outputPath, options.entrypointPath];
    }
    return [
      bunExecPath,
      'build',
      '--compile',
      '--aot',
      '--minify',
      '--outfile',
      options.outputPath,
      options.entrypointPath,
    ];
  }

  return [bunExecPath, 'build', '--compile', '--minify', '--outfile', options.outputPath, options.entrypointPath];
}
