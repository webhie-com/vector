import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, relative, resolve } from 'node:path';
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

async function hasExecutableFile(files: string[]): Promise<boolean> {
  if (process.platform === 'win32') {
    return false;
  }
  for (const filePath of files) {
    const stats = await fs.stat(filePath);
    if ((stats.mode & 0o111) !== 0) {
      return true;
    }
  }
  return false;
}

async function hashArchiveFile(archivePath: string): Promise<{ hash: string; size: number }> {
  const stats = await fs.stat(archivePath);
  const hasher = new Bun.CryptoHasher('sha256');
  for await (const chunk of Bun.file(archivePath).stream()) {
    hasher.update(chunk);
  }
  return { hash: hasher.digest('hex'), size: stats.size };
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
      const { hash, size } = await this.writeArchive(versionDir, stagedPath, files);

      return {
        archivePath: archiveRelPath,
        archiveHash: hash,
        archiveSize: size,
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

  private async writeArchive(
    versionDir: string,
    archivePath: string,
    files: string[]
  ): Promise<{ hash: string; size: number }> {
    if (files.length === 0) {
      throw new Error(`Cannot package checkpoint: no files found in "${versionDir}"`);
    }

    type BunArchiveConstructor = new (
      entries: Record<string, unknown>
    ) => {
      bytes: () => Promise<ArrayBuffer | Uint8Array>;
    };
    const ArchiveCtor = (Bun as unknown as { Archive?: BunArchiveConstructor }).Archive;
    // `Bun.Archive` writes all entries with mode 0644; use `tar` whenever any file carries
    // POSIX execute bits (e.g. AOT `checkpoint` binary with 0755) so permissions survive archiving.
    const preserveExecutableMode = await hasExecutableFile(files);
    if (!preserveExecutableMode && typeof ArchiveCtor === 'function') {
      const entries = await Promise.all(
        files.map(async (filePath) => {
          const rel = relative(versionDir, filePath).replace(/\\/g, '/');
          const bytes = await Bun.file(filePath).bytes();
          return [rel, bytes] as const;
        })
      );

      const archive = new ArchiveCtor(Object.fromEntries(entries));
      const tarBytes = new Uint8Array(await archive.bytes());
      const archiveBytes = this.codec === 'gzip' ? Bun.gzipSync(tarBytes) : tarBytes;
      await Bun.write(archivePath, archiveBytes);
      return {
        hash: sha256Hex(archiveBytes),
        size: archiveBytes.byteLength,
      };
    }

    await this.buildArchiveWithTar(versionDir, archivePath, files);
    return hashArchiveFile(archivePath);
  }

  private async buildArchiveWithTar(versionDir: string, archivePath: string, files: string[]): Promise<void> {
    const relFiles = files.map((filePath) => relative(versionDir, filePath));
    if (relFiles.length === 0) {
      throw new Error(`Cannot package checkpoint: no files found in "${versionDir}"`);
    }

    const resolvedVersionDir = resolve(versionDir);
    const resolvedArchivePath = resolve(archivePath);
    const tarArgs = this.codec === 'gzip' ? ['-czf', resolvedArchivePath] : ['-cf', resolvedArchivePath];
    const proc = Bun.spawn(['tar', ...tarArgs, '-C', resolvedVersionDir, '--', ...relFiles], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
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
