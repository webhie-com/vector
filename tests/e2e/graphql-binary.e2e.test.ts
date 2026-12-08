// VEC-119: `graphql()` route groups in what `vector generate`, `vector build` and `vector compile`
// produce: one `graphql` module realm without `--external graphql`, execution with code
// generation from strings disallowed, and no Explorer UI in a production binary. Written from
// docs/graphql.md (Options Reference, Zero-CDN GraphQL Query Explorer, Standalone Binaries and
// Checkpoints), against the BUILT CLI (`bun run build`).
//
// The schema is built with the project's own `graphql` import and handed to `vector-framework/graphql`:
// with two copies of graphql in the artifact, graphql-js rejects a schema from the other copy.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { startBinary, type VectorProject, vectorProject } from '../harness';
import { makeTempDir } from '../helpers/tmp';

const TEST_TIMEOUT_MS = 120_000;
const AOT = Bun.spawnSync([process.execPath, 'build', '--help']).stdout.toString().includes('--aot');
const EXE = process.platform === 'win32' ? '.exe' : '';
const MARKER = 'graphql-binary-route-marker';

const FILES = {
  'vector.config.ts': `export default { port: 0, hostname: '127.0.0.1' };\n`,
  'routes/graphql.ts': `import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { graphql } from 'vector-framework/graphql';

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      hello: {
        type: GraphQLString,
        args: { name: { type: GraphQLString } },
        resolve: (_source, args: { name?: string }) => 'Hello, ' + (args.name ?? 'world') + '!',
      },
      marker: { type: GraphQLString, resolve: () => '${MARKER}' },
    },
  }),
});

export const api = graphql({ schema });
`,
  // `new Function` succeeds unless code generation from strings is disallowed.
  'routes/codegen.ts': `export default async () => {
  try {
    return Response.json({ evaluated: new Function('return 40 + 2')() });
  } catch (error) {
    return Response.json({ refused: (error as Error).name });
  }
};
`,
};

async function graphqlProject(): Promise<VectorProject> {
  return vectorProject({ files: FILES, link: ['graphql'] });
}

async function vector(project: VectorProject, args: string[]): Promise<void> {
  const result = await project.vector(args);
  if (result.code !== 0) {
    throw new Error(`vector ${args.join(' ')} exited ${result.code}:\n${result.output}`);
  }
}

/** Answers a query over HTTP, as a client would. */
async function query(url: string, source: string): Promise<unknown> {
  const res = await fetch(`${url}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
    body: JSON.stringify({ query: source }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

/** Move `artifact` out of the project into a directory of its own, then remove the project. */
async function detach(project: VectorProject, artifact: string): Promise<{ path: string } & AsyncDisposable> {
  const dir = await makeTempDir('vec-artifact-');
  const path = join(dir, `artifact${artifact.endsWith('.js') ? '.js' : EXE}`);
  await rename(join(project.dir, artifact), path);
  await project.remove();
  return { path, [Symbol.asyncDispose]: () => rm(dir, { recursive: true, force: true }) };
}

describe('graphql() groups in generated and built artifacts', () => {
  // @behaviour GQL-ROUTE-003
  test.each([
    ['generate --entry', ['generate', '--entry'], 'entry'],
    ['build', ['build', '-o', 'out/app'], 'binary'],
    ['compile', ['compile', '-o', 'out/app'], 'binary'],
  ] as const)(
    'vector %s picks up the graphql() group and the artifact serves it',
    async (_name, args, kind) => {
      await using project = await graphqlProject();
      await vector(project, [...args]);

      await using app =
        kind === 'entry'
          ? await startBinary(process.execPath, { args: ['.vector/entry.generated.ts'], cwd: project.dir })
          : await startBinary(join(project.dir, 'out', 'app'));
      expect(await query(app.url, '{ hello(name: "artifact") }')).toEqual({ data: { hello: 'Hello, artifact!' } });
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour GQL-BIN-001
  test(
    'vector compile without --external graphql bundles one graphql realm: the binary serves GraphQL with no node_modules',
    async () => {
      const project = await graphqlProject();
      await vector(project, ['compile', '-o', 'out/app']);
      await using artifact = await detach(project, 'out/app');

      await using app = await startBinary(artifact.path);
      expect(await query(app.url, '{ hello marker }')).toEqual({ data: { hello: 'Hello, world!', marker: MARKER } });
    },
    TEST_TIMEOUT_MS
  );
});

describe('GraphQL with code generation from strings disallowed', () => {
  // The bundle runs under Bun's runtime flag; the codegen route shows the flag is in force.
  // @behaviour GQL-BIN-002
  test(
    'a vector build --no-compile bundle run with bun --disallow-code-generation-from-strings executes queries',
    async () => {
      const project = await graphqlProject();
      await vector(project, ['build', '--no-compile', '-o', 'out/server.js']);
      await using artifact = await detach(project, 'out/server.js');

      await using app = await startBinary(process.execPath, {
        args: ['--disallow-code-generation-from-strings', artifact.path],
      });
      expect(await (await fetch(`${app.url}/codegen`)).json()).toEqual({ refused: 'EvalError' });
      expect(await query(app.url, '{ hello(name: "hardened") }')).toEqual({ data: { hello: 'Hello, hardened!' } });
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour GQL-BIN-002
  test.skipIf(!AOT)(
    'a binary built with --disallow-code-generation-from-strings executes queries',
    async () => {
      await using project = await graphqlProject();
      await vector(project, ['build', '--disallow-code-generation-from-strings', '-o', 'out/app']);

      await using app = await startBinary(join(project.dir, 'out', 'app'));
      expect(await (await fetch(`${app.url}/codegen`)).json()).toEqual({ refused: 'EvalError' });
      expect(await query(app.url, '{ hello }')).toEqual({ data: { hello: 'Hello, world!' } });
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour GQL-BIN-003
  test.skipIf(!AOT)(
    'the default compiled executor works in a vector compile --aot binary',
    async () => {
      await using project = await graphqlProject();
      await vector(project, ['compile', '--aot', '-o', 'out/app']);

      await using app = await startBinary(join(project.dir, 'out', 'app'));
      expect(await query(app.url, '{ hello marker }')).toEqual({ data: { hello: 'Hello, world!', marker: MARKER } });
    },
    TEST_TIMEOUT_MS
  );
});

describe('the Explorer and production binaries', () => {
  /** Slices from the middle of a file: long enough to be unique to it, short enough to survive as-is. */
  function slices(path: string): Buffer[] {
    const bytes = readFileSync(path);
    return [0.25, 0.5, 0.75].map((at) => {
      const start = Math.floor(bytes.length * at);
      return bytes.subarray(start, start + 64);
    });
  }

  // @behaviour GQL-EXPL-016
  test(
    'a production vector compile binary contains none of the Explorer UI files and serves no Explorer',
    async () => {
      await using project = await graphqlProject();
      await vector(project, ['compile', '-o', 'out/app']);
      // The Explorer UI files the package ships, which the server reads from disk when it serves the Explorer.
      const pkg = join(project.dir, 'node_modules', 'vector-framework', 'dist', 'graphql');
      const explorerFiles = ['ui/explorer.html', 'assets/explorer.js', 'assets/explorer.css'].map((file) =>
        join(pkg, file)
      );
      const binary = readFileSync(join(project.dir, 'out', 'app'));

      // Control: the search finds bytes that are in the binary, such as a string from the route.
      expect(binary.includes(Buffer.from(MARKER))).toBe(true);
      for (const file of explorerFiles) {
        for (const slice of slices(file)) {
          expect(binary.includes(slice), `${file} bytes in the binary`).toBe(false);
        }
      }

      await using app = await startBinary(join(project.dir, 'out', 'app'), { env: { NODE_ENV: 'production' } });
      const res = await fetch(`${app.url}/graphql`, { headers: { accept: 'text/html' } });
      expect(res.headers.get('content-type') ?? '').not.toContain('text/html');
      await res.body?.cancel();
      expect(await query(app.url, '{ hello }')).toEqual({ data: { hello: 'Hello, world!' } });
    },
    TEST_TIMEOUT_MS
  );
});
