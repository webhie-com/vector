import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { LocalCheckpointArtifactRepository } from '../src/checkpoint/artifacts/repository';
import type { CheckpointAssetRecord } from '../src/checkpoint/types';
import { withTempDir } from './helpers/tmp';

const STORAGE_DIR = await withTempDir('vec-artifact-repo-');

function record(overrides: Partial<CheckpointAssetRecord> = {}): CheckpointAssetRecord {
  return {
    logicalPath: 'assets/data.bin',
    contentHash: 'abc123',
    storedPath: 'blobs/abc123',
    size: 4,
    codec: 'none',
    type: 'sidecar',
    ...overrides,
  } as CheckpointAssetRecord;
}

describe('LocalCheckpointArtifactRepository', () => {
  it('writes, detects and reads blobs relative to the storage dir', async () => {
    const repo = new LocalCheckpointArtifactRepository(STORAGE_DIR);
    const rec = record();
    const bytes = new TextEncoder().encode('data');

    expect(repo.resolveBlobPath(rec)).toBe(join(STORAGE_DIR, 'blobs/abc123'));
    expect(await repo.hasBlob(rec)).toBe(false);

    await repo.writeBlob(rec, bytes);

    expect(existsSync(join(STORAGE_DIR, 'blobs', 'abc123'))).toBe(true);
    expect(await repo.hasBlob(rec)).toBe(true);
    expect(await repo.readBlob(rec)).toEqual(bytes);
  });

  it('keeps existing blobs (content-addressed write is idempotent)', async () => {
    const repo = new LocalCheckpointArtifactRepository(STORAGE_DIR);
    const rec = record({ storedPath: 'blobs/idempotent' });

    await repo.writeBlob(rec, new TextEncoder().encode('first'));
    await repo.writeBlob(rec, new TextEncoder().encode('second'));

    expect(new TextDecoder().decode(await repo.readBlob(rec))).toBe('first');
  });

  it('honours absolute blobPath / storedPath values', async () => {
    const repo = new LocalCheckpointArtifactRepository(STORAGE_DIR);
    const absolute = join(STORAGE_DIR, 'absolute-blob');

    expect(repo.resolveBlobPath(record({ blobPath: absolute }))).toBe(absolute);
    expect(repo.resolveBlobPath(record({ storedPath: '/root/blob', blobPath: undefined }))).toBe('/root/blob');
  });
});
