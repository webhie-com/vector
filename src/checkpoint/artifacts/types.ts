import type { CheckpointCompressionCodec } from '../types';

export interface CheckpointArtifactStoreOptions {
  assetCodec?: CheckpointCompressionCodec;
}

export interface CheckpointArtifactMaterializerOptions {
  verifyChecksums?: boolean;
  materializedDirName?: string;
  lockTimeoutMs?: number;
  maxAssetBytes?: number;
}

export interface CheckpointArtifactPackageRecord {
  archivePath: string;
  archiveHash: string;
  archiveSize: number;
  codec: CheckpointCompressionCodec;
}

export interface StagedCheckpointArchive extends CheckpointArtifactPackageRecord {
  stagedPath: string;
  finalPath: string;
}
