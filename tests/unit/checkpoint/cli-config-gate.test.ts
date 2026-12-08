// `runCheckpointCli` reads `experimental.checkpoints` from `./vector.config.ts` when `--experimental`
// is not passed (VEC-108). A config that fails to load is reported as such (VEC-90) instead of as a
// missing opt-in, and no command runs.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { realpathSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type CheckpointCliManager, runCheckpointCli } from '../../../src/checkpoint/cli';
import { makeTempDir } from '../../helpers/tmp';

interface LogLine {
  message: string;
  level: 'info' | 'error';
}

let dir: string;
let originalCwd: string;

beforeEach(async () => {
  originalCwd = process.cwd();
  // The real path, as `process.cwd()` reports it (macOS temp dirs sit under `/var` -> `/private/var`).
  dir = realpathSync(await makeTempDir('vec-ckpt-cli-gate-'));
  process.chdir(dir);
});

afterEach(async () => {
  process.chdir(originalCwd);
  await rm(dir, { recursive: true, force: true });
});

async function runList(): Promise<{ code: number; lines: LogLine[]; managersCreated: number }> {
  const lines: LogLine[] = [];
  let managersCreated = 0;
  const code = await runCheckpointCli(['list'], {
    log: (message, level = 'info') => lines.push({ message, level }),
    createManager: () => {
      managersCreated += 1;
      return {
        listVersions: async () => [],
        getActive: async () => null,
      } as unknown as CheckpointCliManager;
    },
  });
  return { code, lines, managersCreated };
}

describe('runCheckpointCli config opt-in gate', () => {
  it('without a vector.config.ts: prints the opt-in error and runs nothing', async () => {
    const { code, lines, managersCreated } = await runList();

    expect(code).toBe(1);
    expect(managersCreated).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe('error');
    expect(lines[0]?.message).toContain('--experimental');
  });

  it('with a vector.config.ts that throws at import: prints the load error, not the opt-in error', async () => {
    await writeFile(join(dir, 'vector.config.ts'), "throw new Error('DATABASE_URL is not set');\n");

    const { code, lines, managersCreated } = await runList();

    expect(code).toBe(1);
    expect(managersCreated).toBe(0);
    expect(lines).toEqual([
      {
        message: `Error: Failed to load config from ${join(dir, 'vector.config.ts')}: DATABASE_URL is not set`,
        level: 'error',
      },
    ]);
  });

  it('with experimental.checkpoints in vector.config.ts: runs the command', async () => {
    await writeFile(join(dir, 'vector.config.ts'), 'export default { experimental: { checkpoints: true } };\n');

    const { code, lines, managersCreated } = await runList();

    expect(code).toBe(0);
    expect(managersCreated).toBe(1);
    expect(lines.some((line) => line.message.includes('No checkpoints found.'))).toBe(true);
  });
});
