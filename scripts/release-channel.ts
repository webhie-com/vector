// VEC-103: decides where release.yml publishes a version. A stable version goes to the
// npm `latest` dist-tag as a normal GitHub Release; a prerelease (`1.4.0-rc.1`) goes to
// the dist-tag named by its first prerelease identifier (`rc`) as a GitHub prerelease, so
// `npm install vector-framework` never resolves to it.
//
// Usage: bun run scripts/release-channel.ts <version>
// Prints `dist_tag=<tag>` and `prerelease=<true|false>` lines for $GITHUB_OUTPUT.

// The semver.org regex: group 4 is the prerelease, group 5 the build metadata.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const RANGE_LIKE = /^[vV]*(?:\d|[xX]$)/;

export interface ReleaseChannel {
  distTag: string;
  prerelease: boolean;
}

export function releaseChannel(version: string): ReleaseChannel {
  const match = SEMVER.exec(version);
  if (!match) {
    throw new Error(`Invalid semver version '${version}'.`);
  }

  // Build metadata (`+build.5`) never makes a version a prerelease.
  const prereleasePart = match[4];
  if (prereleasePart === undefined) {
    return { distTag: 'latest', prerelease: false };
  }

  const id = prereleasePart.split('.')[0] ?? '';
  // npm refuses a dist-tag that `semver.validRange` accepts (`0`, `12`, `v1`, `x`), so the
  // publish would fail after verify. Such identifiers publish to `next`: anything that,
  // after any leading `v`/`V`, starts with a digit or is exactly `x`/`X`. The rule also
  // catches some tags npm would accept (`1a`, `V1`), but no range gets through.
  if (RANGE_LIKE.test(id)) {
    return { distTag: 'next', prerelease: true };
  }
  if (id === 'latest') {
    throw new Error(`Prerelease '${version}' cannot publish to the 'latest' dist-tag.`);
  }
  return { distTag: id, prerelease: true };
}

export function main(args: string[]): number {
  const [version] = args;
  if (args.length !== 1 || version === undefined) {
    console.error('Usage: bun run scripts/release-channel.ts <version>');
    return 2;
  }
  try {
    const { distTag, prerelease } = releaseChannel(version);
    console.log(`dist_tag=${distTag}`);
    console.log(`prerelease=${String(prerelease)}`);
    return 0;
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
