import { afterEach, describe, expect, it } from 'bun:test';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { CheckpointBundler, defaultCheckpointEntrypoint } from '../../../src/checkpoint/bundler';
import { CheckpointEntrypointGenerator } from '../../../src/checkpoint/entrypoint-generator';
import { makeTempDir } from '../../helpers/tmp';

const tempDirs: string[] = [];

async function createTmp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('CheckpointEntrypointGenerator', () => {
  it('generates an entrypoint with empty discovered routes when routesDir does not exist', async () => {
    const root = await createTmp('vec-ep-missing-');
    const outputDir = join(root, 'out');
    await fs.mkdir(outputDir, { recursive: true });

    const generator = new CheckpointEntrypointGenerator();
    const entrypointPath = await generator.generate({
      version: '1.0.0',
      outputDir,
      routesDir: join(root, 'does-not-exist'),
      socketPath: join(outputDir, 'run.sock'),
    });

    expect(entrypointPath).toBe(join(outputDir, 'entrypoint.ts'));
    expect(generator.getDiscoveredRoutes()).toEqual([]);
    const content = await fs.readFile(entrypointPath, 'utf-8');
    expect(content).toContain('/_vector/health');
    expect(content).toContain('"1.0.0"');
    expect(content).toContain('process.umask(0o077)');
    expect(content).toContain('process.umask(previousUmask)');
  });

  it('scans nested route files deterministically, honors exclusions, guards symlink cycles, and tolerates broken imports', async () => {
    const root = await createTmp('vec-ep-scan-');
    const routesDir = join(root, 'routes');
    const outputDir = join(root, 'out');
    await fs.mkdir(join(routesDir, 'nested'), { recursive: true });
    await fs.mkdir(join(routesDir, '__tests__'), { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });

    const vectorImport = join(process.cwd(), 'src/index.ts');

    // Valid route + routeGroup file
    await fs.writeFile(
      join(routesDir, 'a-users.ts'),
      `import { route, routeGroup } from ${JSON.stringify(vectorImport)};
export const getUsers = route({ method: 'GET', path: '/users' }, () => ({ ok: true }));
export const grouped = routeGroup([
  route({ method: 'POST', path: '/api/items' }, () => ({ created: true })),
]);
export default function helperShouldNotBeListed() { return 1; }
`
    );
    // Plain JS route file in nested dir
    await fs.writeFile(
      join(routesDir, 'nested', 'b-ping.js'),
      `export const ping = { entry: ['GET', /ping/, () => 'pong'], options: { method: 'GET', path: '/ping' }, handler: () => 'pong' };\n`
    );
    // Excluded by filename glob
    await fs.writeFile(join(routesDir, 'skip.spec.ts'), `export const skipped = 1;\n`);
    // Excluded by ancestor dir glob
    await fs.writeFile(join(routesDir, '__tests__', 'ignored.ts'), `export const ignored = 1;\n`);
    // Non-JS/TS file ignored
    await fs.writeFile(join(routesDir, 'README.md'), `# ignored\n`);
    // Broken route file whose import throws (logged as warning, generation continues)
    await fs.writeFile(join(routesDir, 'z-broken.ts'), `throw new Error('broken-route-module');\n`);
    // Symlink cycle back to routesDir and broken symlink
    await fs.symlink(routesDir, join(routesDir, 'loop'));
    await fs.symlink(join(routesDir, 'nonexistent-target.ts'), join(routesDir, 'broken-link.ts'));

    const generator = new CheckpointEntrypointGenerator();
    const entrypointPath = await generator.generate({
      version: '2.1.0',
      outputDir,
      routesDir,
      socketPath: join(outputDir, 'run.sock'),
      routeExcludePatterns: ['*.spec.ts', '__tests__'],
    });

    const source = await fs.readFile(entrypointPath, 'utf-8');
    expect(source).toContain('a-users.ts');
    expect(source).toContain('nested/b-ping.js');
    expect(source).toContain('z-broken.ts');
    expect(source).not.toContain('skip.spec.ts');
    expect(source).not.toContain('__tests__');
    expect(source).not.toContain('README.md');

    expect(generator.getDiscoveredRoutes()).toEqual([
      { method: 'GET', path: '/users' },
      { method: 'POST', path: '/api/items' },
      { method: 'GET', path: '/ping' },
    ]);

    // Also verify `./` relative import specifier when routesDir is inside outputDir
    const nestedOutGenerator = new CheckpointEntrypointGenerator();
    const sameParentPath = await nestedOutGenerator.generate({
      version: '2.1.1',
      outputDir: root,
      routesDir: join(routesDir, 'nested'),
      socketPath: join(root, 'run.sock'),
    });
    const sameParentSource = await fs.readFile(sameParentPath, 'utf-8');
    expect(sameParentSource).toContain('"./routes/nested/b-ping.js"');
  });
});

describe('CheckpointBundler', () => {
  it('resolves default entrypoint filenames for js and aot across platforms', () => {
    expect(defaultCheckpointEntrypoint()).toBe('checkpoint.js');
    expect(defaultCheckpointEntrypoint('js', 'win32')).toBe('checkpoint.js');
    expect(defaultCheckpointEntrypoint('aot', 'linux')).toBe('checkpoint');
    expect(defaultCheckpointEntrypoint('aot', 'win32')).toBe('checkpoint.exe');
  });

  it('bundles a valid JS entrypoint and returns verified outputPath, sha256 hash, and size', async () => {
    const root = await createTmp('vec-bundler-ok-');
    const entrypointPath = join(root, 'entry.ts');
    const outputDir = join(root, 'dist');
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(entrypointPath, `export const env = process.env.NODE_ENV; console.log('ok', env);\n`);

    const bundler = new CheckpointBundler();
    const result = await bundler.bundle({ entrypointPath, outputDir });

    expect(result.outputPath).toBe(join(outputDir, 'checkpoint.js'));
    expect(result.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.size).toBeGreaterThan(0);
    const bundledText = await fs.readFile(result.outputPath, 'utf-8');
    expect(bundledText).toContain('process.env.NODE_ENV');
  });

  it('throws a formatted error when Bun.build fails on an invalid entrypoint', async () => {
    const root = await createTmp('vec-bundler-err-');
    const entrypointPath = join(root, 'bad.ts');
    const outputDir = join(root, 'dist');
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(
      entrypointPath,
      `import { missing } from './definitely-missing-module-xyz';\nconsole.log(missing);\n`
    );

    const bundler = new CheckpointBundler();
    await expect(bundler.bundle({ entrypointPath, outputDir })).rejects.toThrow(/Checkpoint bundle failed:/);
  });

  it('reports AOT compile failures and cleans up missing/partial outputs', async () => {
    const root = await createTmp('vec-bundler-aot-err-');
    const entrypointPath = join(root, 'entry.ts');
    const outputDir = join(root, 'dist');
    await fs.writeFile(entrypointPath, `console.log('hi');\n`);

    const bundler = new CheckpointBundler();
    const capabilities = {
      hasAotCompile: false,
      hasCompileSubcommand: false,
      hasBytecodeOrder: false,
      recordOrderFlag: '--record-order' as const,
      aotOrderFlag: '--order' as const,
    };

    // Use a nonexistent entrypoint with bunExecPath to trigger non-zero exit deterministically
    await expect(
      bundler.bundle({
        entrypointPath: join(root, 'missing.ts'),
        outputDir,
        compileMode: 'aot',
        compilerCapabilities: capabilities,
      })
    ).rejects.toThrow(/Checkpoint AOT bundle failed \(exit \d+\)/);

    // Fake bun executable that exits 0 without producing outputPath -> triggers missing output error
    const noopScript = join(root, 'fake-bun.sh');
    await fs.writeFile(noopScript, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await expect(
      bundler.bundle({
        entrypointPath,
        outputDir,
        compileMode: 'aot',
        bunExecPath: noopScript,
        compilerCapabilities: capabilities,
      })
    ).rejects.toThrow(/Bundle output not found at expected path:/);

    // Fake bun executable that creates the --outfile binary -> verifies chmod + hashFile success path
    const writerScript = join(root, 'fake-bun-ok.sh');
    await fs.writeFile(
      writerScript,
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--outfile" ]; then
    printf 'fake-aot-binary' > "$2"
    exit 0
  fi
  shift
done
exit 1
`,
      { mode: 0o755 }
    );
    const aotResult = await bundler.bundle({
      entrypointPath,
      outputDir,
      compileMode: 'aot',
      bunExecPath: writerScript,
      compilerCapabilities: capabilities,
    });
    expect(aotResult.outputPath).toBe(join(outputDir, defaultCheckpointEntrypoint('aot')));
    expect(aotResult.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(aotResult.size).toBe('fake-aot-binary'.length);
  });
});
