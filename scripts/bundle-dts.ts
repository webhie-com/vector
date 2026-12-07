import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const dtsTsConfig = resolve('tsconfig.dts.json');
const dtsBin = resolve('node_modules/dts-bundle-generator/dist/bin/dts-bundle-generator.js');

const entries: ReadonlyArray<readonly [string, string]> = [
  ['src/index.ts', 'dist/index.d.ts'],
  ['src/static.ts', 'dist/static.d.ts'],
  ['src/checkpoint/index.ts', 'dist/checkpoint/index.d.ts'],
  ['src/errors/index.ts', 'dist/errors/index.d.ts'],
  ['src/types/index.ts', 'dist/types/index.d.ts'],
  ['src/cache/redis.ts', 'dist/cache/redis.d.ts'],
  ['src/graphql/index.ts', 'dist/graphql/index.d.ts'],
];

const results = await Promise.allSettled(
  entries.map(async ([entry, outFile]) => {
    mkdirSync(dirname(outFile), { recursive: true });
    const proc = Bun.spawn({
      cmd: [
        process.execPath,
        dtsBin,
        entry,
        '--project',
        dtsTsConfig,
        '--external-imports',
        'bun',
        'graphql',
        '--no-check',
        '--out-file',
        outFile,
      ],
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    if (exitCode !== 0) {
      if (stdout.trim()) process.stdout.write(stdout);
      if (stderr.trim()) process.stderr.write(stderr);
      throw new Error(`[build:dts] dts-bundle-generator failed for ${entry} (exit ${exitCode})`);
    }

    const ctsFile = outFile.replace(/\.d\.ts$/, '.d.cts');
    copyFileSync(outFile, ctsFile);

    console.log(`[build:dts] wrote ${outFile} and ${ctsFile}.`);
  })
);

const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
if (failures.length > 0) {
  const messages = failures.map((failure) =>
    failure.reason instanceof Error ? failure.reason.message : String(failure.reason)
  );
  throw new Error(messages.join('\n'));
}
