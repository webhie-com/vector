import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const dtsTsConfig = resolve('tsconfig.dts.json');

const entries: ReadonlyArray<readonly [string, string]> = [
  ['src/index.ts', 'dist/index.d.ts'],
  ['src/errors/index.ts', 'dist/errors/index.d.ts'],
  ['src/types/index.ts', 'dist/types/index.d.ts'],
  ['src/cache/redis.ts', 'dist/cache/redis.d.ts'],
];

for (const [entry, outFile] of entries) {
  const proc = Bun.spawnSync({
    cmd: [
      process.execPath,
      resolve('node_modules/dts-bundle-generator/dist/bin/dts-bundle-generator.js'),
      entry,
      '--project',
      dtsTsConfig,
      '--external-imports',
      'bun',
      '--no-check',
      '--out-file',
      outFile,
    ],
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'inherit',
  });

  if (proc.exitCode !== 0) {
    throw new Error(`[build:dts] dts-bundle-generator failed for ${entry} (exit ${proc.exitCode})`);
  }

  const ctsFile = outFile.replace(/\.d\.ts$/, '.d.cts');
  mkdirSync(dirname(outFile), { recursive: true });
  copyFileSync(outFile, ctsFile);

  console.log(`[build:dts] wrote ${outFile} and ${ctsFile}.`);
}
