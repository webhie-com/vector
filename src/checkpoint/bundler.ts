import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface BundleOptions {
  entrypointPath: string;
  outputDir: string;
  outputFile?: string;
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
    const outfile = options.outputFile ?? 'checkpoint.js';

    let result: Awaited<ReturnType<typeof Bun.build>>;
    try {
      result = await Bun.build({
        entrypoints: [options.entrypointPath],
        outdir: options.outputDir,
        target: 'bun',
        format: 'esm',
        minify: true,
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

  private async hashFile(path: string): Promise<BundleResult> {
    const file = Bun.file(path);
    const content = await file.arrayBuffer();
    const hashBuffer = Bun.SHA256.hash(new Uint8Array(content));
    const hashBytes = new Uint8Array(hashBuffer.buffer, hashBuffer.byteOffset, hashBuffer.byteLength);
    const hash = Buffer.from(hashBytes).toString('hex');

    return {
      outputPath: path,
      hash,
      size: content.byteLength,
    };
  }
}
