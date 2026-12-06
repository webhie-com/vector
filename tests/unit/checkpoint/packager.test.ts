import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CheckpointPackager } from '../../../src/checkpoint/artifacts/packager';
import { cleanupDir } from '../../helpers/checkpoint';
import { withTempDir } from '../../helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-packager-');

async function writeVersionFixture(version: string): Promise<void> {
  const versionDir = join(TEST_STORAGE_DIR, version);
  await fs.mkdir(versionDir, { recursive: true });
  await fs.writeFile(join(versionDir, 'checkpoint.js'), 'console.log("ok");', 'utf-8');
}

describe('CheckpointPackager', () => {
  beforeEach(async () => {
    await cleanupDir(TEST_STORAGE_DIR);
    await fs.mkdir(TEST_STORAGE_DIR, { recursive: true });
  });

  afterEach(() => cleanupDir(TEST_STORAGE_DIR));

  it('writes .tar.gz archives when codec is gzip', async () => {
    await writeVersionFixture('1.0.0');
    const packager = new CheckpointPackager(TEST_STORAGE_DIR, 'gzip');

    const result = await packager.packageVersion('1.0.0');
    expect(result.archivePath).toBe('_archives/1.0.0.tar.gz');
    expect(result.codec).toBe('gzip');

    const archivePath = join(TEST_STORAGE_DIR, result.archivePath);
    expect(existsSync(archivePath)).toBe(true);
    const bytes = readFileSync(archivePath);
    expect(bytes[0]).toBe(0x1f);
    expect(bytes[1]).toBe(0x8b);
  });

  it('writes .tar archives when codec is none', async () => {
    await writeVersionFixture('1.0.1');
    const packager = new CheckpointPackager(TEST_STORAGE_DIR, 'none');

    const result = await packager.packageVersion('1.0.1');
    expect(result.archivePath).toBe('_archives/1.0.1.tar');
    expect(result.codec).toBe('none');

    const archivePath = join(TEST_STORAGE_DIR, result.archivePath);
    expect(existsSync(archivePath)).toBe(true);
    const bytes = readFileSync(archivePath);
    expect(bytes[0] === 0x1f && bytes[1] === 0x8b).toBe(false);
  });

  it('rejects invalid and reserved version strings before touching the filesystem (VEC-79)', async () => {
    const packager = new CheckpointPackager(TEST_STORAGE_DIR, 'gzip');

    await expect(packager.packageVersion('../evil')).rejects.toThrow(/Invalid checkpoint version/);
    await expect(packager.packageVersion('a/b')).rejects.toThrow(/Invalid checkpoint version/);
    await expect(packager.packageVersion('active.json')).rejects.toThrow(/Invalid checkpoint version/);
    await expect(packager.stageVersion('../evil')).rejects.toThrow(/Invalid checkpoint version/);
  });

  it('rejects packaging an empty directory (or manifest-only directory) consistently across Bun.Archive and tar (VEC-79)', async () => {
    const emptyVersionDir = join(TEST_STORAGE_DIR, '2.0.0');
    await fs.mkdir(emptyVersionDir, { recursive: true });
    await fs.writeFile(join(emptyVersionDir, 'manifest.json'), '{}', 'utf-8');

    const packager = new CheckpointPackager(TEST_STORAGE_DIR, 'gzip');
    await expect(packager.packageVersion('2.0.0')).rejects.toThrow(/no files found/i);

    const originalArchive = (Bun as any).Archive;
    (Bun as any).Archive = undefined;
    try {
      await expect(packager.packageVersion('2.0.0')).rejects.toThrow(/no files found/i);
    } finally {
      (Bun as any).Archive = originalArchive;
    }
  });

  it('guards tar operands with -- so dash-prefixed filenames are archived literally (VEC-79)', async () => {
    const versionDir = join(TEST_STORAGE_DIR, '2.1.0');
    await fs.mkdir(versionDir, { recursive: true });
    await fs.writeFile(join(versionDir, 'checkpoint.js'), 'console.log("ok");', 'utf-8');
    await fs.writeFile(join(versionDir, '-dash-file.js'), 'export const dash = true;', 'utf-8');

    const originalArchive = (Bun as any).Archive;
    (Bun as any).Archive = undefined;
    try {
      const packager = new CheckpointPackager(TEST_STORAGE_DIR, 'gzip');
      const result = await packager.packageVersion('2.1.0');
      const archivePath = join(TEST_STORAGE_DIR, result.archivePath);
      expect(existsSync(archivePath)).toBe(true);

      const listed = Bun.spawnSync(['tar', '-tzf', archivePath], { stdout: 'pipe', stderr: 'pipe' });
      expect(listed.exitCode).toBe(0);
      const entries = new TextDecoder().decode(listed.stdout).split('\n').filter(Boolean);
      expect(entries).toContain('-dash-file.js');
      expect(entries).toContain('checkpoint.js');
    } finally {
      (Bun as any).Archive = originalArchive;
    }
  });

  it('stageVersion writes to a dot-prefixed temp file without modifying the final archive path (VEC-79)', async () => {
    await writeVersionFixture('2.2.0');
    const packager = new CheckpointPackager(TEST_STORAGE_DIR, 'gzip');
    const staged = await packager.stageVersion('2.2.0');

    expect(existsSync(staged.stagedPath)).toBe(true);
    expect(existsSync(staged.finalPath)).toBe(false);
    expect(staged.stagedPath).toContain('.tmp');
    await fs.rm(staged.stagedPath, { force: true });
  });
});
