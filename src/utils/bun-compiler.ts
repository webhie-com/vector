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

/**
 * Bun's bundler replaces `process.env.NODE_ENV` in the code it bundles with the NODE_ENV of the build
 * (or "development" when unset), so project code would not read the NODE_ENV the output runs with
 * (VEC-126, and VEC-142 for checkpoints). Defining it as itself leaves the read to run time, as Vector's
 * own checks do. Bun applies the last `--define` of a name, so a `--define process.env.NODE_ENV=...`
 * forwarded after it still wins, and so does a forwarded `--env` that inlines NODE_ENV.
 */
export const RUNTIME_NODE_ENV = ['--define', 'process.env.NODE_ENV=process.env.NODE_ENV'] as const;

/**
 * Known `bun build` flags that consume the following argv token as a value when passed
 * without `=`. Identifying them prevents their argument from being misread as a positional
 * entrypoint in `vector build`/`vector compile` or as another Bun flag when scanning
 * forwarded flags. `--sourcemap` is intentionally omitted because Bun accepts it as a bare
 * boolean flag (only `--sourcemap=<val>` takes a value).
 */
export const BUN_BUILD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-e',
  '--external',
  '--allow-unresolved',
  '--asset',
  '--outdir',
  '--outfile',
  '--target',
  '--format',
  '--root',
  '--min-chunk-size',
  '--public-path',
  '--define',
  '--loader',
  '--naming',
  '--entry-naming',
  '--chunk-naming',
  '--asset-naming',
  '--conditions',
  '--env',
  '--jsx',
  '--jsx-factory',
  '--jsx-fragment',
  '--jsx-import-source',
  '--jsx-runtime',
  '--tsconfig-override',
  '--banner',
  '--footer',
  '--drop',
  '--feature',
  '--metafile',
  '--metafile-md',
  '--packages',
  '--compile-exec-argv',
  '--compile-executable-path',
  '--bytecode-order',
  '--bytecode-depth',
  '--compile-jit-policy',
  '--windows-icon',
  '--windows-title',
  '--windows-publisher',
  '--windows-version',
  '--windows-description',
  '--windows-copyright',
]);

const capabilitiesCache = new Map<string, BunCompilerCapabilities>();

function defaultHelpProbe(cmd: string[]): BunHelpProbeResult {
  try {
    const result = Bun.spawnSync(cmd, {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 5_000,
    });
    return {
      exitCode: result.exitCode ?? -1,
      stdout: result.stdout ? result.stdout.toString() : '',
      stderr: result.stderr ? result.stderr.toString() : '',
    };
  } catch (error) {
    return {
      exitCode: -1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Probes the given Bun binary once (cached per `bunExecPath`) to determine
 * whether AOT compilation (`bun compile` / `bun build --compile --aot`) and
 * `--bytecode-order` are supported.
 *
 * Security: probes `[bunExecPath, '--help']` first (which never runs user scripts
 * or files in `cwd`), and only runs `[bunExecPath, 'compile', '--help']` when
 * top-level `bun --help` actually advertises a built-in `compile` subcommand.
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
  const topHelp = runProbe([bunExecPath, '--help']);
  const topHelpOutput = `${topHelp.stdout}\n${topHelp.stderr}`;
  const commandsSection = topHelpOutput.split(/^Flags:/m)[0] ?? topHelpOutput;
  const listsCompileSubcommand = topHelp.exitCode === 0 && /^\s+compile(?:\s|$)/m.test(commandsSection);

  const compileHelp = listsCompileSubcommand
    ? runProbe([bunExecPath, 'compile', '--help'])
    : { exitCode: 1, stdout: '', stderr: '' };
  const buildHelp = runProbe([bunExecPath, 'build', '--help']);

  const compileOutput = `${compileHelp.stdout}\n${compileHelp.stderr}`;
  const buildOutput = `${buildHelp.stdout}\n${buildHelp.stderr}`;

  const hasCompileSubcommand =
    listsCompileSubcommand &&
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
 * - On AOT-capable Bun binaries (`capabilities.hasAotCompile`) unless `aot: false`
 *   is explicitly requested, emits `bun compile` (or `bun build --compile --aot`)
 *   forwarding `--outfile`, `--aot-record-order` (for `--record-order`),
 *   `--order` / `--aot-order`, and `--explain`.
 * - On stable Bun builds without AOT (or when `aot: false` is set), emits
 *   `bun build --compile --outfile <path>`, maps `--order <file>` to
 *   `--bytecode --format esm --bytecode-order <file>` (preserving ESM for
 *   top-level `await`, as it does for a forwarded `--bytecode` without
 *   `--format`), and fails fast with actionable errors if AOT-only flags
 *   (`--record-order`, `--explain`, or explicit `--aot`) are set.
 */
export function buildCompileArgs(options: BuildCompileArgsOptions, capabilities: BunCompilerCapabilities): string[] {
  const bunExecPath = options.bunExecPath ?? process.execPath;
  const forwarded = options.forwardedFlags ?? [];

  if (options.recordOrder && options.orderFile) {
    throw new Error(
      "Cannot combine '--record-order' with '--order': record an order file first with '--record-order', then recompile with '--order <file>'."
    );
  }

  if (options.aot === false) {
    if (options.recordOrder) {
      throw new Error("Cannot combine '--record-order' with '--no-aot': '--record-order' requires AOT compilation.");
    }
    if (options.explain !== undefined && options.explain !== false) {
      throw new Error("Cannot combine '--explain' with '--no-aot': '--explain' requires AOT compilation.");
    }
  }

  const useAot = options.aot === false ? false : capabilities.hasAotCompile;

  if (useAot) {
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
  if (options.aot === true) {
    throw new Error(
      "Option '--aot' requires an AOT-capable Bun binary (supporting `bun compile` or `bun build --compile --aot`). " +
        'Upgrade to an AOT-capable Bun build or omit `--aot` to compile with `bun build --compile`.'
    );
  }

  const cmd = [bunExecPath, 'build', '--compile'];
  let hasBytecodeFlag = false;
  let hasDisabledBytecode = false;
  // `--bytecode` flips Bun's default module format from `esm` to `cjs`, which breaks
  // top-level `await` in generated static entrypoints unless `--format esm` is preserved.
  let hasFormatFlag = false;

  for (let i = 0; i < forwarded.length; i += 1) {
    const flag = forwarded[i] ?? '';
    if (flag === '--') {
      break;
    }
    if (flag === '--bytecode' || flag === '--bytecode=true') {
      hasBytecodeFlag = true;
    } else if (flag === '--no-bytecode' || flag === '--bytecode=false') {
      hasDisabledBytecode = true;
    } else if (flag === '--format' || flag.startsWith('--format=')) {
      hasFormatFlag = true;
    }
    if (BUN_BUILD_VALUE_FLAGS.has(flag)) {
      i += 1;
    }
  }

  if (options.orderFile) {
    if (!capabilities.hasBytecodeOrder) {
      throw new Error(
        "Option '--order' requires Bun `--bytecode-order` or AOT support, which is not available in the installed Bun binary."
      );
    }
    if (hasDisabledBytecode) {
      throw new Error(
        "Cannot combine '--order' with '--no-bytecode' or '--bytecode=false': `--bytecode-order` requires `--bytecode`."
      );
    }
    if (!hasBytecodeFlag) {
      cmd.push('--bytecode');
    }
    if (!hasFormatFlag) {
      cmd.push('--format', 'esm');
    }
    cmd.push('--bytecode-order', options.orderFile);
  } else if (hasBytecodeFlag && !hasFormatFlag) {
    cmd.push('--format', 'esm');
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
      return [bunExecPath, 'compile', '--outfile', options.outputPath, ...RUNTIME_NODE_ENV, options.entrypointPath];
    }
    return [
      bunExecPath,
      'build',
      '--compile',
      '--aot',
      '--minify',
      '--outfile',
      options.outputPath,
      ...RUNTIME_NODE_ENV,
      options.entrypointPath,
    ];
  }

  return [
    bunExecPath,
    'build',
    '--compile',
    '--minify',
    '--outfile',
    options.outputPath,
    ...RUNTIME_NODE_ENV,
    options.entrypointPath,
  ];
}
