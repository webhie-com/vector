import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

function readRepoFile(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), 'utf8');
}

describe('CI, Dependabot, Docker, and tsconfig hygiene (VEC-83)', () => {
  test('release.yml never interpolates github.event.inputs.version inside run blocks and validates semver', () => {
    const content = readRepoFile('.github/workflows/release.yml');
    const lines = content.split('\n');

    // Inspect every `run:` block to ensure untrusted workflow_dispatch inputs are never interpolated directly.
    let inRunBlock = false;
    let runIndent = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      const runMatch = /^(\s*)run:\s*(.*)$/.exec(line);
      if (runMatch) {
        const inline = (runMatch[2] ?? '').trim();
        if (inline === '|' || inline === '>') {
          inRunBlock = true;
          runIndent = (runMatch[1] ?? '').length;
          continue;
        }
        expect(inline).not.toContain('github.event.inputs.version');
        inRunBlock = false;
        continue;
      }
      if (inRunBlock) {
        const trimmed = line.trim();
        const indent = line.length - line.trimStart().length;
        if (trimmed.length > 0 && indent <= runIndent) {
          inRunBlock = false;
        } else {
          expect(line).not.toContain('github.event.inputs.version');
        }
      }
    }

    // Both verify and release jobs pass INPUT_VERSION via env and enforce strict semver.
    const envMatches = content.match(/INPUT_VERSION:\s*\$\{\{\s*github\.event\.inputs\.version\s*\}\}/g) ?? [];
    expect(envMatches.length).toBe(2);
    const semverCount = content.split('^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$').length - 1;
    expect(semverCount).toBe(2);
  });

  test('bench.yml uses colon-free artifact names and pipefail on tee pipelines', () => {
    const content = readRepoFile('.github/workflows/bench.yml');
    expect(content).not.toContain('name: bench-${{ matrix.script }}');
    expect(content).toContain('name: bench-${{ matrix.id }}');
    expect(content).toContain('- id: load');
    expect(content).toContain('- id: soak');
    expect(content).toContain('- id: bench');
    const pipefailMatches = content.match(/set -euo pipefail/g) ?? [];
    expect(pipefailMatches.length).toBeGreaterThanOrEqual(2);
  });

  test('ci.yml makes the engines floor blocking, guards temp-dir leaks, avoids duplicate test runs, and runs vector:test container', () => {
    const content = readRepoFile('.github/workflows/ci.yml');
    expect(content).not.toContain('bun run test || exit 0');
    // VEC-131: a failure on the engines.bun floor fails `status`.
    const floorJob = content.slice(content.indexOf('  engines-floor:'), content.indexOf('  test:'));
    expect(floorJob).toContain('bun run test');
    expect(floorJob).not.toContain('continue-on-error');
    expect(content).toContain('needs: [lint, engines-floor, test,');
    // VEC-131: the test and e2e jobs snapshot vec-* temp dirs before their test steps and check after.
    for (const [job, testStep] of [
      ['  test:', 'bun run test:coverage:unit'],
      ['  e2e:', 'bun run test:e2e'],
    ] as const) {
      const section = content.slice(content.indexOf(job));
      const snapshot = section.indexOf('scripts/check-temp-dirs.ts snapshot');
      const check = section.indexOf('scripts/check-temp-dirs.ts check');
      expect(snapshot).toBeGreaterThan(-1);
      expect(snapshot).toBeLessThan(section.indexOf(testStep));
      expect(check).toBeGreaterThan(section.indexOf(testStep));
    }
    expect(content).not.toContain('bun run test:unit');
    expect(content).not.toContain('bun run test:integration');
    expect(content).toContain("if: matrix.os == 'ubuntu-latest'");
    expect(content).toContain("if: matrix.os != 'ubuntu-latest'");
    expect(content).toContain('docker run --rm vector:test');
    expect(content).not.toContain('codecov');
  });

  test('dependabot.yml uses the bun package ecosystem', () => {
    const content = readRepoFile('.github/dependabot.yml');
    expect(content).toContain('package-ecosystem: "bun"');
    expect(content).not.toContain('package-ecosystem: "npm"');
  });

  test('Dockerfile test stage ships built dist/ and example stage keeps app code read-only without devDependencies', () => {
    const content = readRepoFile('Dockerfile');
    const testStage = content.slice(content.indexOf('FROM base AS test'), content.indexOf('FROM base AS example'));
    const exampleStage = content.slice(content.indexOf('FROM base AS example'));

    expect(testStage).toContain('COPY --from=build /source/dist ./dist');

    // Example stage must not copy full devDependencies or chown app code to nodejs.
    expect(exampleStage).not.toContain('/source/node_modules ./node_modules');
    expect(exampleStage).toContain('/source/node_modules/zod ./node_modules/zod');
    expect(exampleStage).not.toContain('--chown=nodejs:nodejs');
    expect(exampleStage).not.toContain('chown nodejs:nodejs /source\n');
    expect(exampleStage).toContain('chown -R nodejs:nodejs /source/.vector');
  });

  test('tsconfig.ui.json clears types so browser UI code does not inherit Bun globals', () => {
    const uiConfig = JSON.parse(readRepoFile('tsconfig.ui.json')) as {
      compilerOptions?: { types?: string[] };
    };
    expect(uiConfig.compilerOptions?.types).toEqual([]);
  });

  test('parallel build scripts and CI caching are wired cleanly (VEC-84)', () => {
    const dtsScript = readRepoFile('scripts/bundle-dts.ts');
    expect(dtsScript).toContain('Promise.allSettled(');
    expect(dtsScript).toContain('Bun.spawn(');

    const bundleScript = readRepoFile('scripts/build-bundles.ts');
    expect(bundleScript).toContain('Promise.all(');
    expect(bundleScript).toContain('Bun.build(');

    const pkg = JSON.parse(readRepoFile('package.json')) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.['build:bundle']).toBe('bun run scripts/build-bundles.ts');

    const benchYml = readRepoFile('.github/workflows/bench.yml');
    const benchLatestSection = benchYml.slice(benchYml.indexOf('bench-latest:'));
    expect(benchLatestSection).toContain('actions/cache/restore@');
    expect(benchLatestSection).toContain('~/.bun/install/cache');

    const ciYml = readRepoFile('.github/workflows/ci.yml');
    const dockerSection = ciYml.slice(ciYml.indexOf('  docker:'), ciYml.indexOf('  build:'));
    expect(dockerSection).toContain('uses: docker/build-push-action@10e90e3645eae34f1e60eeb005ba3a3d33f178e8');
    expect(dockerSection).not.toContain('docker buildx build');
    expect(dockerSection).toContain('load: true');
    expect(dockerSection).toContain('target: test');
    expect(dockerSection).toContain('tags: vector:test');
    expect(dockerSection).toContain('cache-from: type=gha,scope=vector-docker-test');
    expect(dockerSection).toContain('type=gha,mode=max,ignore-error=true,scope=vector-docker-test');
    expect(dockerSection).toContain('target: example');
    expect(dockerSection).toContain('tags: vector:example');
    expect(dockerSection).toContain('cache-from: type=gha,scope=vector-docker-example');
    expect(dockerSection).toContain('type=gha,mode=max,ignore-error=true,scope=vector-docker-example');
  });

  test('docs.yml enforces SHA-pinned actions, minimal permissions, timeouts, and offline/online lychee link checks (VEC-59)', () => {
    const content = readRepoFile('.github/workflows/docs.yml');

    // Minimal least-privilege permissions and triggers
    expect(content).toContain('permissions:\n  contents: read');
    expect(content).toContain('- "**.md"');
    expect(content).toContain('- "docs/**"');
    expect(content).toContain('- ".github/workflows/docs.yml"');
    expect(content).toContain('schedule:');
    expect(content).toContain('workflow_dispatch:');

    // Every `uses:` action must be pinned to a full 40-char lowercase commit SHA
    const usesLines = [...content.matchAll(/uses:\s*([^\s#]+)/g)].map((match) => match[1] ?? '');
    expect(usesLines.length).toBeGreaterThanOrEqual(5);
    for (const actionRef of usesLines) {
      expect(actionRef).toMatch(/^[^@]+@[0-9a-f]{40}$/);
    }

    // Both snippets and links jobs declare explicit timeout-minutes
    const timeouts = content.match(/timeout-minutes:\s*\d+/g) ?? [];
    expect(timeouts.length).toBeGreaterThanOrEqual(2);

    // Offline blocking lychee pass and scheduled/manual non-blocking online pass
    const linksSection = content.slice(content.indexOf('  links:'));
    expect(linksSection).toContain('uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683');
    expect(linksSection).toContain('uses: lycheeverse/lychee-action@e7477775783ea5526144ba13e8db5eec57747ce8');
    expect(linksSection).toContain('--offline');
    expect(linksSection).toContain('--no-progress');
    expect(linksSection).toContain('--exclude-path node_modules');
    expect(linksSection).toContain('--exclude-path dist');
    expect(linksSection).toContain('--exclude-path vendor');
    expect(linksSection).toContain("'./**/*.md'");
    expect(linksSection).toContain("if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
    expect(linksSection).toContain('continue-on-error: true');
  });
});
