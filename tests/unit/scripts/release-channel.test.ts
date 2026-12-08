import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { releaseChannel } from '../../../scripts/release-channel';

const SCRIPT = resolve(import.meta.dir, '../../../scripts/release-channel.ts');

describe('releaseChannel (VEC-103)', () => {
  test.each([
    ['1.4.0', 'latest', false],
    ['0.0.1', 'latest', false],
    ['10.20.30', 'latest', false],
    // Build metadata is not a prerelease, even when it contains a hyphen.
    ['1.4.0+build.5', 'latest', false],
    ['1.4.0+build-5', 'latest', false],
    ['1.4.0-rc.1', 'rc', true],
    ['1.4.0-rc.1+sha.abc123', 'rc', true],
    ['1.4.0-beta', 'beta', true],
    ['1.4.0-alpha.0', 'alpha', true],
    ['1.4.0-next.3', 'next', true],
    ['1.4.0-pre-release.2', 'pre-release', true],
    ['1.4.0-rc1', 'rc1', true],
    // npm rejects a dist-tag that parses as a semver range, so these go to `next`.
    ['1.4.0-0', 'next', true],
    ['1.4.0-0.3.7', 'next', true],
    ['2.0.0-1+build', 'next', true],
    ['1.4.0-v1', 'next', true],
    ['1.4.0-vv2.1', 'next', true],
    ['1.4.0-x.1', 'next', true],
    ['1.4.0-X', 'next', true],
    ['1.4.0-vx', 'next', true],
    // Not ranges: `v` alone and identifiers that only start with x are valid tags.
    ['1.4.0-v', 'v', true],
    ['1.4.0-xyz.1', 'xyz', true],
  ])('%s publishes to %s (prerelease: %p)', (version, distTag, prerelease) => {
    expect(releaseChannel(version)).toEqual({ distTag, prerelease });
  });

  test('a prerelease never publishes to latest', () => {
    expect(() => releaseChannel('1.4.0-latest')).toThrow("cannot publish to the 'latest' dist-tag");
    expect(() => releaseChannel('1.4.0-latest.1')).toThrow("cannot publish to the 'latest' dist-tag");
  });

  test.each([
    '',
    '1.4',
    'v1.4.0',
    ' 1.4.0',
    '01.4.0',
    '1.4.0-',
    '1.4.0-rc..1',
    '1.4.0-01',
    '1.4.0+',
    '1.4.0-rc.1\nlatest',
    // `*` and `=` are not allowed in semver identifiers, so these never reach the tag choice.
    '1.4.0-*',
    '1.4.0-=1',
  ])('rejects invalid version %p', (version) => {
    expect(() => releaseChannel(version)).toThrow('Invalid semver version');
  });
});

describe('release-channel CLI', () => {
  function run(...args: string[]) {
    const proc = Bun.spawnSync([process.execPath, SCRIPT, ...args], { stdout: 'pipe', stderr: 'pipe' });
    return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  }

  test('prints only $GITHUB_OUTPUT lines on stdout', () => {
    expect(run('1.4.0-rc.1')).toMatchObject({ exitCode: 0, stdout: 'dist_tag=rc\nprerelease=true\n' });
    expect(run('1.4.0')).toMatchObject({ exitCode: 0, stdout: 'dist_tag=latest\nprerelease=false\n' });
  });

  test('fails without writing outputs for an invalid version or a wrong argument count', () => {
    const invalid = run('1.4');
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stdout).toBe('');
    expect(invalid.stderr).toContain("::error::Invalid semver version '1.4'.");

    const missing = run();
    expect(missing.exitCode).toBe(2);
    expect(missing.stdout).toBe('');

    const extra = run('1.4.0', 'latest');
    expect(extra.exitCode).toBe(2);
    expect(extra.stdout).toBe('');
    expect(extra.stderr).toContain('Usage: bun run scripts/release-channel.ts <version>');
  });
});
