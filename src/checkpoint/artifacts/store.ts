import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { CheckpointAssetRecord, CheckpointCompressionCodec } from '../types';
import { collectAssets, isAlreadyExistsOrLocked } from '../utils';
import { compressBytes, DEFAULT_ASSET_CODEC } from './compressor';
import { sha256Hex } from './hasher';
import { normalizeLogicalPath, normalizeRelativePath } from './manifest';
import type { CheckpointArtifactStoreOptions } from './types';

const BLOB_DIR = '_assets/blobs';

export class CheckpointArtifactStore {
  private storageDir: string;
  private codec: CheckpointCompressionCodec;

  constructor(storageDir: string, options: CheckpointArtifactStoreOptions = {}) {
    this.storageDir = storageDir;
    this.codec = options.assetCodec ?? DEFAULT_ASSET_CODEC;
  }

  async addEmbedded(logicalPath: string, sourcePath: string, content?: Uint8Array): Promise<CheckpointAssetRecord> {
    return this.addAsset('embedded', logicalPath, sourcePath, content);
  }

  async addSidecar(logicalPath: string, sourcePath: string, content?: Uint8Array): Promise<CheckpointAssetRecord> {
    return this.addAsset('sidecar', logicalPath, sourcePath, content);
  }

  async collect(embeddedPaths: string[], sidecarPaths: string[]): Promise<CheckpointAssetRecord[]> {
    return collectAssets(
      embeddedPaths,
      sidecarPaths,
      (path) => this.addEmbedded(path, path),
      (path) => this.addSidecar(path, path)
    );
  }

  private async addAsset(
    type: CheckpointAssetRecord['type'],
    logicalPath: string,
    sourcePath: string,
    content?: Uint8Array
  ): Promise<CheckpointAssetRecord> {
    const contentBytes = content ?? (await this.readBytes(sourcePath));
    const contentHash = sha256Hex(contentBytes);
    const compressed = compressBytes(contentBytes, this.codec);
    const blobHash = sha256Hex(compressed);
    const blobPath = normalizeRelativePath(join(BLOB_DIR, `${blobHash}${this.codec === 'gzip' ? '.gz' : ''}`));
    const storedPath = join(this.storageDir, blobPath);

    await fs.mkdir(join(this.storageDir, BLOB_DIR), { recursive: true });
    // Content-addressed name: an existing blob with this hash is the same bytes,
    // so skip the re-read/re-hash (CKPT-24), but bump mtime so a concurrent
    // gcAssets() never treats a freshly reused >1h-old blob as stale.
    if (existsSync(storedPath)) {
      const now = new Date();
      try {
        await fs.utimes(storedPath, now, now);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          await this.writeAtomically(storedPath, compressed);
        }
      }
    } else {
      await this.writeAtomically(storedPath, compressed);
    }

    return {
      type,
      logicalPath: normalizeLogicalPath(logicalPath),
      storedPath,
      hash: contentHash,
      size: contentBytes.byteLength,
      contentHash,
      contentSize: contentBytes.byteLength,
      blobHash,
      blobSize: compressed.byteLength,
      blobPath,
      codec: this.codec,
    };
  }

  private async readBytes(path: string): Promise<Uint8Array> {
    const content = await fs.readFile(path);
    return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  }

  private async writeAtomically(path: string, bytes: Uint8Array): Promise<void> {
    const tempPath = `${path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await fs.writeFile(tempPath, bytes);
      try {
        await fs.rename(tempPath, path);
      } catch (error) {
        if (!isAlreadyExistsOrLocked(error)) {
          throw error;
        }
        await fs.rm(path, { force: true });
        await fs.rename(tempPath, path);
      }
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
  }
}
