import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { assertValidCheckpointVersion, isValidCheckpointVersion } from '../../../src/checkpoint/version';
import { withTempDir } from '../../helpers/tmp';

describe('isValidCheckpointVersion', () => {
  const cases: Array<[string, boolean]> = [
    ['../x', false],
    ['a/b', false],
    ["it's", false],
    ['', false],
    ['a'.repeat(65), false],
    ['V1', true],
    ['v1.2.3-beta_1', true],
    ['..', false],
    ['a..b', false],
    ['.leading', false],
    ['-leading', false],
    ['has space', false],
    ['1'.repeat(64), true],
    ['active.json', false],
    ['ACTIVE.JSON', false],
    ['Active.Json', false],
    ['_assets', false],
    ['_archives', false],
  ];

  it.each(cases)('validates %j as %s', (version, expected) => {
    expect(isValidCheckpointVersion(version)).toBe(expected);
  });
});

describe('assertValidCheckpointVersion', () => {
  it('does not throw for valid versions', () => {
    expect(() => assertValidCheckpointVersion('V1')).not.toThrow();
    expect(() => assertValidCheckpointVersion('v1.2.3-beta_1')).not.toThrow();
  });

  it('throws for invalid versions', () => {
    expect(() => assertValidCheckpointVersion('../x')).toThrow(/Invalid checkpoint version/);
    expect(() => assertValidCheckpointVersion('a/b')).toThrow(/Invalid checkpoint version/);
    expect(() => assertValidCheckpointVersion('')).toThrow(/Invalid checkpoint version/);
    expect(() => assertValidCheckpointVersion('active.json')).toThrow(/Invalid checkpoint version/);
    expect(() => assertValidCheckpointVersion('ACTIVE.JSON')).toThrow(/Invalid checkpoint version/);
  });
});

describe('CLI version rejection', async () => {
  const STORAGE_DIR = await withTempDir('vec-test-version-cli-');

  // Cold `bun run src/cli/index.ts` startup can exceed the default test
  // timeout under parallel CI load.
  it('publish --version ../x exits 1 with a usage error and creates no directory', async () => {
    if (existsSync(STORAGE_DIR)) {
      await Bun.$`rm -rf ${STORAGE_DIR}`.quiet();
    }

    const proc = Bun.spawn(
      [
        process.execPath,
        'src/cli/index.ts',
        'checkpoint',
        '--experimental',
        'publish',
        '--version',
        '../x',
        '--storage',
        STORAGE_DIR,
      ],
      {
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;

    expect(exitCode).toBe(1);
    expect(stderr).toContain('Error: invalid --version');
    expect(stderr).toContain('Usage: vector checkpoint publish');
    expect(existsSync(STORAGE_DIR)).toBe(false);
  }, 30_000);

  it('remove ../x exits 1 with a usage error', async () => {
    const proc = Bun.spawn(
      [
        process.execPath,
        'src/cli/index.ts',
        'checkpoint',
        '--experimental',
        'remove',
        '../x',
        '--storage',
        STORAGE_DIR,
      ],
      {
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;

    expect(exitCode).toBe(1);
    expect(stderr).toContain('Error: invalid version');
    expect(stderr).toContain('Usage: vector checkpoint remove');
  }, 30_000);

  it('rollback ../x exits 1 with a usage error', async () => {
    const proc = Bun.spawn(
      [
        process.execPath,
        'src/cli/index.ts',
        'checkpoint',
        '--experimental',
        'rollback',
        '../x',
        '--storage',
        STORAGE_DIR,
      ],
      {
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;

    expect(exitCode).toBe(1);
    expect(stderr).toContain('Error: invalid version');
    expect(stderr).toContain('Usage: vector checkpoint rollback');
  }, 30_000);
});
