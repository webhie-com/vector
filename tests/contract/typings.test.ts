import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getConsumer, peekConsumer, releaseConsumer } from './setup';

const BUNDLER_CONSUMER_TS = `
import { APIError, createResponse, depRoute, startVector } from 'vector-framework';
import { isVectorError, VectorError } from 'vector-framework/errors';
import type { RouteDefinition, VectorContext } from 'vector-framework/types';

const definition: RouteDefinition = {
  options: { method: 'GET', path: '/contract' },
  handler: (context: VectorContext) => createResponse(200, { path: context.path }),
};

const deprecated: RouteDefinition = {
  options: { method: 'POST', path: '/contract', deprecated: true },
  handler: () => {
    throw APIError.conflict('conflict');
  },
};

const error: VectorError = new VectorError('boom', 'CONTRACT_BOOM', 500);

export { definition, deprecated, error, isVectorError, startVector };
`;

const NODE16_MTS = `
import { createResponse } from 'vector-framework';
import { isVectorError } from 'vector-framework/errors';
import type { RouteDefinition, VectorContext } from 'vector-framework/types';

export const definition: RouteDefinition = {
  options: { method: 'GET', path: '/contract' },
  handler: (context: VectorContext) => createResponse(200, { method: context.request.method }),
};
export const checked = isVectorError(new Error('x'));
`;

const NODE16_CTS = `
import { APIError, createResponse, startVector } from 'vector-framework';
import { VectorError } from 'vector-framework/errors';
import type { RouteDefinition } from 'vector-framework/types';

const definition: RouteDefinition = {
  options: { method: 'GET', path: '/contract' },
  handler: () => createResponse(200, { ok: true }),
};
const apiError: Response = APIError.notFound('nope');
const vectorError: VectorError = new VectorError('boom', 'CONTRACT_BOOM', 500);

export { apiError, definition, startVector, vectorError };
`;

async function runTsc(projectDir: string): Promise<{ exitCode: number; output: string }> {
  const consumer = await peekConsumer();
  const tscScript = join(consumer.root, 'node_modules', 'typescript', 'bin', 'tsc');
  const result = Bun.spawnSync(['node', tscScript, '--noEmit', '--project', projectDir], {
    cwd: consumer.root,
    timeout: 60_000,
  });
  return { exitCode: result.exitCode, output: `${result.stdout.toString()}\n${result.stderr.toString()}` };
}

describe('packed package typings', () => {
  beforeAll(async () => {
    await getConsumer();
  }, 60_000);

  afterAll(releaseConsumer, 60_000);

  it('typechecks ESM/CJS entries under moduleResolution: bundler', async () => {
    const consumer = await peekConsumer();
    const projectDir = join(consumer.root, 'typings-bundler');
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, 'consumer.ts'), BUNDLER_CONSUMER_TS);
    await writeFile(
      join(projectDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'esnext',
            module: 'esnext',
            moduleResolution: 'bundler',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: ['bun'],
          },
          include: ['consumer.ts'],
        },
        null,
        2
      )
    );

    const { exitCode, output } = await runTsc(projectDir);
    if (exitCode !== 0) {
      throw new Error(`tsc (bundler) exited ${exitCode}:\n${output}`);
    }
    expect(exitCode).toBe(0);
  }, 60_000);

  it('typechecks .mts import + .cts require under module/moduleResolution: node16', async () => {
    const consumer = await peekConsumer();
    const projectDir = join(consumer.root, 'typings-node16');
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, 'consumer.mts'), NODE16_MTS);
    await writeFile(join(projectDir, 'consumer.cts'), NODE16_CTS);
    await writeFile(
      join(projectDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'esnext',
            module: 'node16',
            moduleResolution: 'node16',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: ['bun'],
          },
          include: ['consumer.mts', 'consumer.cts'],
        },
        null,
        2
      )
    );

    const { exitCode, output } = await runTsc(projectDir);
    if (exitCode !== 0) {
      throw new Error(`tsc (node16) exited ${exitCode}:\n${output}`);
    }
    expect(exitCode).toBe(0);
  }, 60_000);
});
