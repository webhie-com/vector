import { describe, expect, it } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  generateStaticRouteManifest,
  RouteGenerator,
  resolveCheckpointImportSpecifier,
} from '../../../src/dev/route-generator';
import { tempDir } from '../../helpers/tmp';

const REPO_ROOT = join(import.meta.dir, '../../..');
const SRC_STATIC_ENTRY = join(REPO_ROOT, 'src', 'static.ts');
const SRC_CHECKPOINT_ENTRY = join(REPO_ROOT, 'src', 'checkpoint', 'index.ts');
const SRC_HTTP_ENTRY = join(REPO_ROOT, 'src', 'http.ts');
const SRC_TYPES_ENTRY = join(REPO_ROOT, 'src', 'types', 'index.ts');

const FORBIDDEN_CHECKPOINT_SUBSTRINGS = [
  'CheckpointManager',
  'CheckpointBundler',
  'CheckpointPackager',
  'CheckpointProcessManager',
  'CheckpointWorkerDecompressor',
  'src/checkpoint/',
] as const;

function assertBundleHasZeroCheckpointTooling(bundleText: string): void {
  for (const symbol of FORBIDDEN_CHECKPOINT_SUBSTRINGS) {
    expect(bundleText, `expected bundle not to contain ${symbol}`).not.toContain(symbol);
  }
  expect(/\bCheckpointGateway\b/.test(bundleText), 'expected bundle not to contain CheckpointGateway symbol').toBe(
    false
  );
  expect(/\bimport\s*\(/.test(bundleText), 'expected bundle not to contain dynamic import()').toBe(false);
}

describe('resolveCheckpointImportSpecifier', () => {
  it('maps package and local path specifiers to their matching checkpoint entrypoint', () => {
    expect(resolveCheckpointImportSpecifier('vector-framework/static')).toBe('vector-framework/checkpoint');
    expect(resolveCheckpointImportSpecifier('vector-framework')).toBe('vector-framework/checkpoint');
    expect(resolveCheckpointImportSpecifier('@scope/vector/static')).toBe('@scope/vector/checkpoint');
    expect(resolveCheckpointImportSpecifier('/repo/src/static.ts')).toBe('/repo/src/checkpoint/index.ts');
    expect(resolveCheckpointImportSpecifier('/repo/dist/static.js')).toBe('/repo/dist/checkpoint/index.js');
    expect(resolveCheckpointImportSpecifier('/repo/dist/static.cjs')).toBe('/repo/dist/checkpoint/index.cjs');
    expect(resolveCheckpointImportSpecifier('/repo/dist/index.mjs')).toBe('/repo/dist/checkpoint/index.js');
    expect(resolveCheckpointImportSpecifier('./src/static')).toBe('./src/checkpoint');
    expect(resolveCheckpointImportSpecifier('../src/static.ts')).toBe('../src/checkpoint/index.ts');
    expect(resolveCheckpointImportSpecifier('D:\\repo\\src\\static.ts')).toBe('D:/repo/src/checkpoint/index.ts');
    expect(resolveCheckpointImportSpecifier('../src')).toBe('../src/checkpoint');
  });
});

describe('static build checkpoint tree-shaking', () => {
  it('tree-shakes all checkpoint tooling out of Bun.build bundles when checkpoints are not configured or disabled', async () => {
    await using tmp = await tempDir('vec-treeshake-off-');
    const root = tmp.path;

    const buildCase = async (name: string, configSource?: string) => {
      const dir = join(root, name);
      await mkdir(join(dir, 'routes'), { recursive: true });
      await writeFile(
        join(dir, 'routes', 'ping.ts'),
        `import { route } from ${JSON.stringify(SRC_HTTP_ENTRY)};
export const ping = route({ method: 'GET', path: '/ping' }, () => ({ ok: true }));
`
      );
      if (configSource !== undefined) {
        await writeFile(join(dir, 'vector.config.ts'), configSource);
      }

      const generated = await new RouteGenerator({
        cwd: dir,
        routesDir: './routes',
        outputPath: '.vector/routes.generated.ts',
        entryOutputPath: '.vector/entry.generated.ts',
        vectorImport: SRC_STATIC_ENTRY,
      }).generate();

      const entrySource = await readFile(generated.entryOutputPath!, 'utf8');
      expect(entrySource).not.toContain('createCheckpointGateway');
      expect(entrySource).not.toContain('checkpoint');

      // Check BOTH unminified (preserves module path comments & class names) and minified builds.
      for (const minify of [false, true]) {
        const bundled = await Bun.build({
          entrypoints: [generated.entryOutputPath!],
          target: 'bun',
          minify,
        });
        expect(bundled.success, bundled.logs.map((l) => l.message).join('\n')).toBe(true);
        const text = await bundled.outputs[0]!.text();
        assertBundleHasZeroCheckpointTooling(text);
      }
    };

    await buildCase('no-checkpoint', `export default { port: 3000, hostname: '127.0.0.1' };\n`);
    await buildCase(
      'checkpoint-disabled',
      `export default { port: 3000, checkpoint: { enabled: false, storageDir: './.vector/checkpoints' } };\n`
    );
    await buildCase('no-config-file');
  }, 30_000);

  it('wires createCheckpointGateway in generated entrypoints when checkpoints are configured and passes tsc --strict --noUnusedLocals', async () => {
    await using tmp = await tempDir('vec-treeshake-on-');
    const root = tmp.path;

    const setupCase = async (name: string, configSource: string, vectorImport: string = SRC_STATIC_ENTRY) => {
      const dir = join(root, name);
      await mkdir(join(dir, 'routes'), { recursive: true });
      await writeFile(join(dir, 'routes', 'ping.ts'), `export default () => ({ ok: true });\n`);
      await writeFile(join(dir, 'vector.config.ts'), configSource);
      return await generateStaticRouteManifest({
        cwd: dir,
        routesDir: './routes',
        entryOutputPath: '.vector/entry.generated.ts',
        vectorImport,
      });
    };

    // Default package specifier check (`vector-framework/static` -> `vector-framework/checkpoint`)
    const pkgDefault = await setupCase(
      'case-pkg-default',
      `export default { port: 3000, checkpoint: { enabled: true } };\n`,
      'vector-framework/static'
    );
    const pkgDefaultSource = await readFile(pkgDefault.entryOutputPath!, 'utf8');
    expect(pkgDefaultSource).toContain('import { createCheckpointGateway } from "vector-framework/checkpoint";');
    expect(pkgDefaultSource).toContain('checkpointGateway: createCheckpointGateway,');

    // Local source path cases checked with `tsc --strict --noUnusedLocals`
    const explicitEnabled = await setupCase(
      'case-explicit-enabled',
      `import type { VectorConfigSchema } from ${JSON.stringify(SRC_TYPES_ENTRY)};
const config: VectorConfigSchema = {
  port: 3000,
  checkpoint: { enabled: true, storageDir: './.vector/checkpoints' },
};
export default config;
`
    );
    const explicitSource = await readFile(explicitEnabled.entryOutputPath!, 'utf8');
    expect(explicitSource).toContain(
      `import { createCheckpointGateway } from ${JSON.stringify(SRC_CHECKPOINT_ENTRY)};`
    );
    expect(explicitSource).toContain('checkpointGateway: createCheckpointGateway,');

    const implicitEnabled = await setupCase(
      'case-implicit-enabled',
      `export default { port: 3000, checkpoint: { storageDir: './.vector/checkpoints' } };\n`
    );
    expect(await readFile(implicitEnabled.entryOutputPath!, 'utf8')).toContain(
      'checkpointGateway: createCheckpointGateway,'
    );

    const dynamicConfig = await setupCase(
      'case-dynamic',
      `const base = { port: 3000 };
export default { ...base };
`
    );
    expect(await readFile(dynamicConfig.entryOutputPath!, 'utf8')).toContain(
      'checkpointGateway: createCheckpointGateway,'
    );

    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          lib: ['ES2022'],
          moduleResolution: 'bundler',
          strict: true,
          noUnusedLocals: true,
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          typeRoots: [join(REPO_ROOT, 'node_modules', '@types')],
          types: ['bun'],
        },
        include: [
          'case-explicit-enabled/.vector/entry.generated.ts',
          'case-implicit-enabled/.vector/entry.generated.ts',
          'case-dynamic/.vector/entry.generated.ts',
        ],
      })
    );

    const tscBin = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
    const tscCheck = Bun.spawnSync([process.execPath, tscBin, '--project', join(root, 'tsconfig.json')], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(tscCheck.exitCode, tscCheck.stdout.toString() + tscCheck.stderr.toString()).toBe(0);

    // Verify the checkpoint-enabled entrypoint bundles cleanly with Bun.build.
    const bundled = await Bun.build({
      entrypoints: [explicitEnabled.entryOutputPath!],
      target: 'bun',
    });
    expect(bundled.success, bundled.logs.map((l) => l.message).join('\n')).toBe(true);
    const bundledText = await bundled.outputs[0]!.text();
    expect(bundledText).toContain('createCheckpointGateway');
  }, 30_000);
});
