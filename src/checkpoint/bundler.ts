import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import {
  type BunCompilerCapabilities,
  buildCheckpointAotCompileArgs,
  detectBunAotSupport,
} from '../utils/bun-compiler';
import type { CheckpointCompileMode } from './types';

export interface BundleOptions {
  entrypointPath: string;
  outputDir: string;
  outputFile?: string;
  /** Compilation mode: `'js'` (minified ESM bundle, default) or `'aot'` (native standalone executable). */
  compileMode?: CheckpointCompileMode;
  /** Optional injectable Bun compiler capabilities (for deterministic unit tests). */
  compilerCapabilities?: BunCompilerCapabilities;
  /** Optional Bun executable path (defaults to `process.execPath`). */
  bunExecPath?: string;
}

export function defaultCheckpointEntrypoint(
  compileMode: CheckpointCompileMode = 'js',
  platform: NodeJS.Platform = process.platform
): string {
  if (compileMode === 'aot') {
    return platform === 'win32' ? 'checkpoint.exe' : 'checkpoint';
  }
  return 'checkpoint.js';
}

function formatBuildErrors(err: unknown, fallbackFile: string): string {
  const errors = (err as { errors?: unknown[] })?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    return errors
      .map((entry) => {
        const message = (entry as { message?: string })?.message ?? String(entry);
        const position = (entry as { position?: { file?: string; line?: number; column?: number } })?.position;
        const file = position?.file ?? fallbackFile;
        const line = position?.line ?? '?';
        const column = position?.column ?? '?';
        return `${file}:${line}:${column} ${message}`;
      })
      .join('\n');
  }
  return (err as { message?: string })?.message ?? String(err);
}

export interface BundleResult {
  outputPath: string;
  hash: string;
  size: number;
}

export class CheckpointBundler {
  async bundle(options: BundleOptions): Promise<BundleResult> {
    const compileMode = options.compileMode ?? 'js';
    if (compileMode === 'aot') {
      return this.bundleAot(options);
    }

    const outfile = options.outputFile ?? defaultCheckpointEntrypoint('js');

    let result: Awaited<ReturnType<typeof Bun.build>>;
    try {
      result = await Bun.build({
        entrypoints: [options.entrypointPath],
        outdir: options.outputDir,
        target: 'bun',
        format: 'esm',
        minify: true,
        // Route code reads NODE_ENV when the child runs, as with RUNTIME_NODE_ENV in the AOT path.
        define: { 'process.env.NODE_ENV': 'process.env.NODE_ENV' },
        naming: { entry: outfile },
      });
    } catch (err) {
      // Bun.build throws AggregateError("Bundle failed") with .errors[] on build errors.
      throw new Error(`Checkpoint bundle failed:\n${formatBuildErrors(err, options.entrypointPath)}`, { cause: err });
    }

    if (!result.success) {
      const messages = result.logs.map((l) => l.message ?? String(l)).join('\n');
      throw new Error(`Checkpoint bundle failed:\n${messages}`);
    }

    const outputPath = join(options.outputDir, outfile);

    if (!existsSync(outputPath)) {
      // Bun.build may output with a different name; find the actual output
      const actualOutput = result.outputs.find((o) => o.kind === 'entry-point');
      if (actualOutput) {
        const actualPath = actualOutput.path;
        if (existsSync(actualPath)) {
          return this.hashFile(actualPath);
        }
      }
      throw new Error(`Bundle output not found at expected path: ${outputPath}`);
    }

    return this.hashFile(outputPath);
  }

  private async bundleAot(options: BundleOptions): Promise<BundleResult> {
    const outfile = options.outputFile ?? defaultCheckpointEntrypoint('aot');
    const outputPath = join(options.outputDir, outfile);
    await fs.mkdir(options.outputDir, { recursive: true });

    const bunExecPath = options.bunExecPath ?? process.execPath;
    const capabilities = options.compilerCapabilities ?? detectBunAotSupport(bunExecPath);
    const cmd = buildCheckpointAotCompileArgs(
      {
        bunExecPath,
        entrypointPath: options.entrypointPath,
        outputPath,
      },
      capabilities
    );

    try {
      const proc = Bun.spawn(cmd, {
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      if (exitCode !== 0) {
        const details = [stderr.trim(), stdout.trim()].filter((part) => part.length > 0).join('\n');
        throw new Error(`Checkpoint AOT bundle failed (exit ${exitCode})${details ? `:\n${details}` : ''}`);
      }

      let resolvedOutputPath = outputPath;
      if (!existsSync(resolvedOutputPath)) {
        if (
          process.platform === 'win32' &&
          !resolvedOutputPath.endsWith('.exe') &&
          existsSync(`${resolvedOutputPath}.exe`)
        ) {
          resolvedOutputPath = `${resolvedOutputPath}.exe`;
        } else {
          throw new Error(`Bundle output not found at expected path: ${outputPath}`);
        }
      }

      if (process.platform !== 'win32') {
        await fs.chmod(resolvedOutputPath, 0o755);
      }

      return await this.hashFile(resolvedOutputPath);
    } catch (error) {
      await fs.rm(outputPath, { force: true }).catch(() => {});
      if (process.platform === 'win32' && !outputPath.endsWith('.exe')) {
        await fs.rm(`${outputPath}.exe`, { force: true }).catch(() => {});
      }
      throw error;
    }
  }

  private async hashFile(path: string): Promise<BundleResult> {
    const stats = await fs.stat(path);
    const hasher = new Bun.CryptoHasher('sha256');
    for await (const chunk of Bun.file(path).stream()) {
      hasher.update(chunk);
    }

    return {
      outputPath: path,
      hash: hasher.digest('hex'),
      size: stats.size,
    };
  }
}
