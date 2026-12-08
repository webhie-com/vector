import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkCoverageFiles, isTypeOnlyModule, isTypeOnlySource } from '../../../scripts/check-coverage-files';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

describe('isTypeOnlyModule', () => {
  test('treats src/types/index.ts as runtime-emitting because it exports enums', () => {
    expect(isTypeOnlyModule('src/types/index.ts', REPO_ROOT)).toBe(false);
  });

  test('treats genuinely type-only modules as type-only', () => {
    expect(isTypeOnlyModule('src/types/standard-schema.ts', REPO_ROOT)).toBe(true);
    expect(isTypeOnlyModule('src/checkpoint/artifacts/types.ts', REPO_ROOT)).toBe(true);
  });

  test('distinguishes runtime exports from type-only exports', () => {
    expect(isTypeOnlySource('export enum AuthKind { HttpBearer = "HttpBearer" }')).toBe(false);
    expect(isTypeOnlySource('export interface Foo { id: string }\nexport type Bar = string;\n')).toBe(true);
    expect(isTypeOnlySource('export type { Foo } from "./foo";\n')).toBe(true);
    expect(isTypeOnlySource('export { Foo } from "./foo";\n')).toBe(false);
  });
});

describe('checkCoverageFiles', () => {
  test('flags uncovered runtime enum files under src/types while skipping type-only files', () => {
    const root = mkdtempSync(join(tmpdir(), 'vector-check-coverage-'));
    try {
      mkdirSync(join(root, 'src', 'types'), { recursive: true });
      mkdirSync(join(root, 'coverage', 'unit'), { recursive: true });

      writeFileSync(join(root, 'src', 'types', 'index.ts'), 'export enum Mode { A = "a" }\n', 'utf8');
      writeFileSync(join(root, 'src', 'types', 'shapes.ts'), 'export interface Shape { ok: boolean }\n', 'utf8');
      writeFileSync(join(root, 'coverage', 'unit', 'lcov.info'), '', 'utf8');

      const missingResult = checkCoverageFiles({ root });
      expect(missingResult.error).toBeUndefined();
      expect(missingResult.missing).toEqual(['src/types/index.ts']);

      writeFileSync(join(root, 'coverage', 'unit', 'lcov.info'), 'SF:src/types/index.ts\nend_of_record\n', 'utf8');
      const coveredResult = checkCoverageFiles({ root });
      expect(coveredResult.error).toBeUndefined();
      expect(coveredResult.missing).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
