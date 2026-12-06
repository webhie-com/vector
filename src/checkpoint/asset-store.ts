import { promises as fs } from 'node:fs';
import { CheckpointArtifactStore } from './artifacts/store';
import type { CheckpointAssetRecord } from './types';
import { collectAssets, formatBytes } from './utils';

const EMBEDDED_PER_FILE_BUDGET = 64 * 1024; // 64 KB per file
const EMBEDDED_TOTAL_BUDGET = 512 * 1024; // 512 KB total

export class AssetStore {
  private artifactStore: CheckpointArtifactStore;

  constructor(storageDir: string) {
    this.artifactStore = new CheckpointArtifactStore(storageDir);
  }

  async addEmbedded(logicalPath: string, sourcePath: string): Promise<CheckpointAssetRecord> {
    const stat = await fs.stat(sourcePath);
    if (stat.size > EMBEDDED_PER_FILE_BUDGET) {
      throw new Error(
        `Embedded asset "${logicalPath}" is ${formatBytes(stat.size)} — exceeds ${formatBytes(EMBEDDED_PER_FILE_BUDGET)} per-file budget. Use sidecar instead.`
      );
    }

    const content = await fs.readFile(sourcePath);
    const contentBytes = new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
    if (contentBytes.byteLength > EMBEDDED_PER_FILE_BUDGET) {
      throw new Error(
        `Embedded asset "${logicalPath}" is ${formatBytes(contentBytes.byteLength)} — exceeds ${formatBytes(EMBEDDED_PER_FILE_BUDGET)} per-file budget. Use sidecar instead.`
      );
    }

    // Pass the already-read buffer through (CKPT-24): no second read below.
    return await this.artifactStore.addEmbedded(logicalPath, sourcePath, contentBytes);
  }

  async addSidecar(logicalPath: string, sourcePath: string): Promise<CheckpointAssetRecord> {
    return await this.artifactStore.addSidecar(logicalPath, sourcePath);
  }

  async collect(embeddedPaths: string[], sidecarPaths: string[]): Promise<CheckpointAssetRecord[]> {
    return collectAssets(
      embeddedPaths,
      sidecarPaths,
      (path) => this.addEmbedded(path, path),
      (path) => this.addSidecar(path, path)
    );
  }

  validateBudgets(records: CheckpointAssetRecord[]): void {
    const embeddedTotal = records
      .filter((r) => r.type === 'embedded')
      .reduce((acc, r) => acc + (r.contentSize ?? r.size), 0);

    if (embeddedTotal > EMBEDDED_TOTAL_BUDGET) {
      throw new Error(
        `Total embedded asset size ${formatBytes(embeddedTotal)} exceeds ${formatBytes(EMBEDDED_TOTAL_BUDGET)} budget.`
      );
    }
  }
}
