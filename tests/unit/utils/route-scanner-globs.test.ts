import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RouteScanner } from '../../../src/dev/route-scanner';

const ROUTE_FILE = "export default async () => new Response('ok');\n";

describe('RouteScanner exclusion globs (VEC-33)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vector-scanner-globs-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeRoute(relativePath: string): string {
    const fullPath = join(root, relativePath);
    mkdirSync(join(fullPath, '..'), { recursive: true });
    writeFileSync(fullPath, ROUTE_FILE);
    return fullPath;
  }

  async function scanPaths(scanExclude?: string[]): Promise<string[]> {
    const scanner = new RouteScanner(root, scanExclude);
    const routes = await scanner.scan();
    return routes.map((route) => route.options.path).sort();
  }

  it('excludes a top-level __tests__ directory but keeps __tests__x', async () => {
    writeRoute('index.ts');
    writeRoute('__tests__/helper.ts');
    writeRoute('__mocks__/router.ts');
    writeRoute('__tests__x/keep.ts');
    writeRoute('a/__tests__/b.ts');
    writeRoute('a/keep.ts');

    const paths = await scanPaths();

    expect(paths).toEqual(['/__tests__x/keep', '/a/keep', '/index']);
  });

  it('escapes glob metacharacters so *.ts does not match axts and specials match literally', async () => {
    writeRoute('a+b.ts');
    writeRoute('(a).ts');

    const paths = await scanPaths();

    expect(paths).toEqual(['/(a)', '/a+b']);
  });

  it('keeps built-in excludes when custom scanExclude is provided', async () => {
    writeRoute('index.ts');
    writeRoute('generated/g.ts');
    writeRoute('helpers/h.ts');
    writeRoute('excluded/e.ts');
    writeRoute('__tests__/t.ts');

    const paths = await scanPaths(['**/generated/**']);

    expect(paths).toEqual(['/index']);
  });

  it('terminates on a symlink loop (root/link -> root) and yields only /real', async () => {
    writeRoute('real/file.ts');
    symlinkSync(root, join(root, 'link'), 'dir');

    const paths = await scanPaths();

    expect(paths).toEqual(['/real/file']);
  });
});
