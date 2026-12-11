import { copyFileSync, cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { generateOpenAPIEmbeddedModule } from './embedded-assets-plugin';

interface AotTarget {
  entrypoint: string;
  outfile: string;
  external?: string[];
}

const AOT_TARGETS: readonly AotTarget[] = [
  { entrypoint: 'src/index.ts', outfile: 'dist/index.aot.ts' },
  { entrypoint: 'src/static.ts', outfile: 'dist/static.aot.ts' },
  { entrypoint: 'src/checkpoint/index.ts', outfile: 'dist/checkpoint/index.aot.ts' },
  { entrypoint: 'src/errors/index.ts', outfile: 'dist/errors/index.aot.ts' },
  { entrypoint: 'src/types/index.ts', outfile: 'dist/types/index.aot.ts' },
  { entrypoint: 'src/cache/redis.ts', outfile: 'dist/cache/redis.aot.ts' },
  { entrypoint: 'src/graphql/index.ts', outfile: 'dist/graphql/index.aot.ts', external: ['graphql'] },
];

const repoRoot = resolve('.');
const stagingRoot = resolve('.build-aot');
const stagedWorkspace = join(stagingRoot, 'workspace');
rmSync(stagingRoot, { recursive: true, force: true });

try {
  // Stage a read-only build workspace so `bun build --dts` CLI runs on the main
  // thread stack with prebuilt embedded OpenAPI & GraphQL assets while never
  // mutating tracked files under `src/`.
  mkdirSync(stagedWorkspace, { recursive: true });
  cpSync(join(repoRoot, 'src'), join(stagedWorkspace, 'src'), { recursive: true });
  copyFileSync(join(repoRoot, 'package.json'), join(stagedWorkspace, 'package.json'));
  copyFileSync(join(repoRoot, 'tsconfig.json'), join(stagedWorkspace, 'tsconfig.json'));
  symlinkSync(join(repoRoot, 'node_modules'), join(stagedWorkspace, 'node_modules'), 'junction');

  writeFileSync(join(stagedWorkspace, 'src/openapi/embedded-assets.ts'), generateOpenAPIEmbeddedModule(), 'utf8');

  const results = await Promise.allSettled(
    AOT_TARGETS.map(async (target, index) => {
      const outDir = join(stagingRoot, 'out', String(index));
      mkdirSync(outDir, { recursive: true });

      const cmd = [
        process.execPath,
        'build',
        '--dts',
        '--target=bun',
        '--root',
        'src',
        '--outdir',
        outDir,
        ...(target.external ? target.external.flatMap((ext) => ['--external', ext]) : []),
        `./${target.entrypoint}`,
      ];

      const proc = Bun.spawn({
        cmd,
        cwd: stagedWorkspace,
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);

      const combined = `${stdout}\n${stderr}`.trim();
      if (exitCode !== 0) {
        throw new Error(`[build:aot] bun build --dts failed for ${target.entrypoint} (exit ${exitCode}):\n${combined}`);
      }

      const expectedRelativePath = target.entrypoint.replace(/^src\//, '').replace(/\.ts$/, '.aot.ts');
      const emittedPath = join(outDir, expectedRelativePath);
      const emittedFile = Bun.file(emittedPath);
      if (!(await emittedFile.exists())) {
        throw new Error(
          `[build:aot] bun build --dts did not emit ${expectedRelativePath} for ${target.entrypoint}. ` +
            `Ensure you are building with an AOT-capable Bun (1.5+ / canary) and that all types check cleanly.\n${combined}`
        );
      }

      if (combined.includes('left out:')) {
        throw new Error(
          `[build:aot] bun build --dts reported omitted .aot.ts files for ${target.entrypoint}:\n${combined}`
        );
      }

      mkdirSync(dirname(target.outfile), { recursive: true });
      copyFileSync(emittedPath, target.outfile);
      console.log(`[build:aot] wrote ${target.outfile}.`);
    })
  );

  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failures.length > 0) {
    const messages = failures.map((failure) =>
      failure.reason instanceof Error ? failure.reason.message : String(failure.reason)
    );
    throw new Error(messages.join('\n'));
  }
} finally {
  rmSync(stagingRoot, { recursive: true, force: true });
}
