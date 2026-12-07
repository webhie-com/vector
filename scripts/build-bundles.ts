import { mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';

interface BundleTarget {
  entrypoint: string;
  outfile: string;
  external?: string[];
}

const targets: readonly BundleTarget[] = [
  { entrypoint: 'src/index.ts', outfile: 'dist/index.mjs' },
  { entrypoint: 'src/static.ts', outfile: 'dist/static.js' },
  { entrypoint: 'src/checkpoint/index.ts', outfile: 'dist/checkpoint/index.js' },
  { entrypoint: 'src/errors/index.ts', outfile: 'dist/errors/index.js' },
  { entrypoint: 'src/types/index.ts', outfile: 'dist/types/index.js' },
  { entrypoint: 'src/cache/redis.ts', outfile: 'dist/cache/redis.js' },
  { entrypoint: 'src/graphql/index.ts', outfile: 'dist/graphql/index.mjs', external: ['graphql'] },
];

await Promise.all(
  targets.map(async ({ entrypoint, outfile, external }) => {
    const outdir = dirname(outfile);
    mkdirSync(outdir, { recursive: true });

    const result = await Bun.build({
      entrypoints: [entrypoint],
      target: 'bun',
      format: 'esm',
      minify: true,
      outdir,
      naming: basename(outfile),
      ...(external ? { external } : {}),
    });

    if (!result.success) {
      const details = result.logs.map((log) => log.message).join('\n');
      throw new Error(`[build:bundle] Failed to bundle ${entrypoint} -> ${outfile}:\n${details}`);
    }

    console.log(`[build:bundle] wrote ${outfile}.`);
  })
);
