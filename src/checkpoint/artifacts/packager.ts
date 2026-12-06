import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, relative } from 'node:path';
import type { CheckpointCompressionCodec } from '../types';
import { assertValidCheckpointVersion } from '../version';
import { sha256Hex } from './hasher';
import type { CheckpointArtifactPackageRecord, StagedCheckpointArchive } from './types';

const ARCHIVE_DIR = '_archives';

async function walk(dir: string, files: string[]): Promise<void> {
  const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(fullPath, files);
      continue;
    }
    if (entry.isFile()) {
      files.push(fullPath);
    }
  }
}

async function collectFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  await walk(root, files);
  return files.filter((filePath) => relative(root, filePath).replace(/\\/g, '/') !== 'manifest.json');
}

export class CheckpointPackager {
  private storageDir: string;
  private codec: CheckpointCompressionCodec;

  constructor(storageDir: string, codec: CheckpointCompressionCodec = 'gzip') {
    this.storageDir = storageDir;
    this.codec = codec;
  }

  /**
   * Build the archive for `sourceDir` (default: `<storageDir>/<version>`) into
   * a dot-prefixed temporary file inside `_archives/` without overwriting
   * `_archives/<version>.tar[.gz]`. Callers (like `CheckpointManager.publish`)
   * rename `stagedPath` -> `finalPath` only after the version directory swap
   * succeeds, and remove `stagedPath` on failure.
   */
  async stageVersion(version: string, sourceDir?: string): Promise<StagedCheckpointArchive> {
    assertValidCheckpointVersion(version);

    const versionDir = sourceDir ?? join(this.storageDir, version);
    const suffix = this.archiveSuffix();
    const archiveRelPath = join(ARCHIVE_DIR, `${version}${suffix}`).replace(/\\/g, '/');
    const finalPath = join(this.storageDir, archiveRelPath);
    const archiveDir = join(this.storageDir, ARCHIVE_DIR);
    await fs.mkdir(archiveDir, { recursive: true });

    const stagedPath = join(archiveDir, `.${version}.${randomBytes(6).toString('hex')}${suffix}.tmp`);
    try {
      const files = await collectFiles(versionDir);
      const archiveBytes = await this.buildArchiveBytes(versionDir, stagedPath, files);

      return {
        archivePath: archiveRelPath,
        archiveHash: sha256Hex(archiveBytes),
        archiveSize: archiveBytes.byteLength,
        codec: this.codec,
        stagedPath,
        finalPath,
      };
    } catch (error) {
      await fs.rm(stagedPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Bundle `sourceDir` (default: `<storageDir>/<version>`) into
   * `_archives/<version>.tar.gz`. The archive is written to a temp name and
   * renamed (CKPT-17), so a failed packaging never leaves a partial archive at
   * the final path; the caller cleans the temp file up on error.
   */
  async packageVersion(version: string, sourceDir?: string): Promise<CheckpointArtifactPackageRecord> {
    assertValidCheckpointVersion(version);
    const staged = await this.stageVersion(version, sourceDir);
    try {
      await fs.rename(staged.stagedPath, staged.finalPath);
    } catch (error) {
      await fs.rm(staged.stagedPath, { force: true }).catch(() => {});
      throw error;
    }

    return {
      archivePath: staged.archivePath,
      archiveHash: staged.archiveHash,
      archiveSize: staged.archiveSize,
      codec: staged.codec,
    };
  }

  private async buildArchiveBytes(versionDir: string, archivePath: string, files: string[]): Promise<Uint8Array> {
    if (files.length === 0) {
      throw new Error(`Cannot package checkpoint: no files found in "${versionDir}"`);
    }

    type BunArchiveConstructor = new (
      entries: Record<string, unknown>
    ) => {
      bytes: () => Promise<ArrayBuffer | Uint8Array>;
    };
    const ArchiveCtor = (Bun as unknown as { Archive?: BunArchiveConstructor }).Archive;
    if (typeof ArchiveCtor === 'function') {
      const archiveEntries = Object.fromEntries(
        files.map((filePath) => {
          const rel = relative(versionDir, filePath).replace(/\\/g, '/');
          return [rel, Bun.file(filePath)];
        })
      );

      const archive = new ArchiveCtor(archiveEntries);
      const tarBytes = new Uint8Array(await archive.bytes());
      const archiveBytes = this.codec === 'gzip' ? Bun.gzipSync(tarBytes) : tarBytes;
      await Bun.write(archivePath, archiveBytes);
      return archiveBytes;
    }

    await this.buildArchiveWithTar(versionDir, archivePath, files);
    const bytes = await fs.readFile(archivePath);
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private async buildArchiveWithTar(versionDir: string, archivePath: string, files: string[]): Promise<void> {
    const relFiles = files.map((filePath) => relative(versionDir, filePath));
    if (relFiles.length === 0) {
      throw new Error(`Cannot package checkpoint: no files found in "${versionDir}"`);
    }

    const tarArgs = this.codec === 'gzip' ? ['-czf', archivePath] : ['-cf', archivePath];
    const proc = Bun.spawn(['tar', ...tarArgs, '-C', versionDir, '--', ...relFiles], {
      stdout: 'ignore',
      stderr: 'pipe',
    });

    // Drain stderr concurrently with `exited` so a chatty tar never blocks on
    // a full pipe buffer before exiting.
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (exitCode === 0) {
      return;
    }

    throw new Error(`Failed to package checkpoint archive with tar (exit ${exitCode}): ${stderr.trim()}`);
  }

  private archiveSuffix(): '.tar' | '.tar.gz' {
    return this.codec === 'gzip' ? '.tar.gz' : '.tar';
  }
}
