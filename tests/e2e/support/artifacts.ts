// Small helpers shared by the e2e files that check what `vector generate`, `vector build` and
// `vector compile` produce.
import { expect } from 'bun:test';
import { existsSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir, type VectorProject } from '../../harness';

const BUILD_HELP = Bun.spawnSync([process.execPath, 'build', '--help']).stdout.toString();
/** Whether this Bun has the AOT compiler (`bun build --compile --aot`). */
export const AOT = BUILD_HELP.includes('--aot');
/** Whether this Bun supports `--bytecode-order` and `BUN_BYTECODE_ORDER_OUT` (added after 1.4.0). */
export const BYTECODE_ORDER = BUILD_HELP.includes('--bytecode-order');
/** The suffix of the executables `vector build` and `vector compile` write. */
export const EXE = process.platform === 'win32' ? '.exe' : '';

/** A route module with an exposed `GET <path>` that answers `{ path }`. */
export const route = (path: string) => `import { route } from 'vector-framework';
export const handler = route({ method: 'GET', path: '${path}', expose: true }, () => ({ path: '${path}' }));
`;

/** A package wrapping the static runtime that says when it is loaded, for `--vector-import my-vector`. */
export const MY_VECTOR = {
  'node_modules/my-vector/package.json': JSON.stringify({ name: 'my-vector', type: 'module', main: 'index.ts' }),
  'node_modules/my-vector/index.ts': `console.log('[test] my-vector loaded');\nexport * from 'vector-framework/static';\n`,
};

/** `GET /codegen` answers `{ evaluated: 42 }`, or `{ refused: 'EvalError' }` when code generation from strings is disallowed. */
export const CODEGEN_PROBE = {
  'routes/codegen.ts': `export default async () => {
  try {
    return Response.json({ evaluated: new Function('return 40 + 2')() });
  } catch (error) {
    return Response.json({ refused: (error as Error).name });
  }
};
`,
};

/** Run `vector <args>` in the project and resolve with its output; reject with it unless it exits 0. */
export async function vector(project: VectorProject, args: string[]): Promise<string> {
  const result = await project.vector(args);
  if (result.code !== 0) {
    throw new Error(`vector ${args.join(' ')} exited ${result.code}:\n${result.output}`);
  }
  return result.output;
}

export async function json(url: string, path: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(`${url}${path}`, init);
  expect(res.status).toBe(200);
  return res.json();
}

export async function status(url: string, path: string): Promise<number> {
  const res = await fetch(`${url}${path}`);
  await res.body?.cancel();
  return res.status;
}

/**
 * Move `artifact` into a fresh directory of its own, then remove the project, so what runs depends on
 * nothing the project had on disk (config, routes, node_modules). Resolves with the moved path. The
 * directory goes with `await using`, or after the test if it times out.
 */
export async function detach(project: VectorProject, artifact: string): Promise<{ path: string } & AsyncDisposable> {
  const dir = await tempDir('vec-artifact-');
  const path = join(dir.path, `artifact${artifact.endsWith('.js') ? '.js' : EXE}`);
  await rename(join(project.dir, artifact), path);
  await project.remove();
  expect(existsSync(project.dir)).toBe(false);
  return { path, [Symbol.asyncDispose]: dir.remove };
}
