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
import { join } from 'node:path';
import { startBinary, type VectorProject, vectorProject } from '../harness';
import { AOT, CODEGEN_PROBE, detach, EXE, json, vector } from './support/artifacts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const TEST_TIMEOUT_MS = 120_000;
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
// A second endpoint whose Explorer has its own path.
export const admin = graphql({ schema, path: '/admin/graphql', explorer: { path: '/admin/explorer' } });
`,
  ...CODEGEN_PROBE,
};

// A code-first schema next to the raw one: createSchema() with Zod types and a request-scoped loader.
const CODE_FIRST_FILES = {
  'routes/catalog.ts': `import { z } from 'zod';
import { createSchema, defineLoaders, gqlId, graphql, listOf, nullable, object, query } from 'vector-framework/graphql';

z.config({ jitless: true });

const users = new Map([
  ['u1', { id: 'u1', name: 'Alice' }],
  ['u2', { id: 'u2', name: 'Bob' }],
]);
const posts = [
  { id: 'p1', authorId: 'u1' },
  { id: 'p2', authorId: 'u2' },
  { id: 'p3', authorId: 'u1' },
];
let batches = 0;
const loaders = defineLoaders({
  userById: async (ids: readonly string[]) => {
    batches += 1;
    return ids.map((id) => users.get(id) ?? null);
  },
});
type AppLoaders = ReturnType<typeof loaders.create>;

const Author = object({ name: 'Author', schema: z.object({ id: gqlId(z.string()), name: z.string() }) });
const Post = object({
  name: 'Post',
  schema: z.object({ id: gqlId(z.string()), authorId: gqlId(z.string()) }),
  fields: {
    author: {
      schema: { output: nullable(Author) },
      handler: ({ parent, ctx }) => (ctx.loaders as AppLoaders).userById.load(parent.authorId),
    },
  },
});

export const catalog = graphql({
  path: '/catalog',
  schema: createSchema({
    loaders,
    objects: [Author, Post],
    query: {
      posts: query({ schema: { output: listOf(Post) }, handler: () => posts }),
      batches: query({ schema: { output: z.number().int() }, handler: () => batches }),
    },
  }),
});
`,
};

async function graphqlProject(): Promise<VectorProject> {
  return vectorProject({ files: FILES, link: ['graphql'] });
}

/** Answers a query over HTTP, as a client would. */
async function query(url: string, source: string, path = '/graphql'): Promise<unknown> {
  const res = await fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
    body: JSON.stringify({ query: source }),
  });
  expect(res.status).toBe(200);
  return res.json();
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
      const project = await vectorProject({ files: { ...FILES, ...CODE_FIRST_FILES }, link: ['graphql', 'zod'] });
      await vector(project, ['compile', '-o', 'out/app']);
      await using artifact = await detach(project, 'out/app');

      await using app = await startBinary(artifact.path);
      expect(await query(app.url, '{ hello marker }')).toEqual({ data: { hello: 'Hello, world!', marker: MARKER } });
      // The code-first schema in the same binary; its loader fetches the three posts' authors in one batch.
      expect(await query(app.url, '{ posts { id author { name } } }', '/catalog')).toEqual({
        data: {
          posts: [
            { id: 'p1', author: { name: 'Alice' } },
            { id: 'p2', author: { name: 'Bob' } },
            { id: 'p3', author: { name: 'Alice' } },
          ],
        },
      });
      expect(await query(app.url, '{ batches }', '/catalog')).toEqual({ data: { batches: 1 } });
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
      expect(await json(app.url, '/codegen')).toEqual({ refused: 'EvalError' });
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
      expect(await json(app.url, '/codegen')).toEqual({ refused: 'EvalError' });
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
  /** Slices unique to an Explorer UI file (excluding shared Tailwind CSS / Vector SVG logo bytes in OpenAPI docs). */
  function slices(path: string, sharedOpenApiBlobs: readonly Buffer[]): Buffer[] {
    const bytes = readFileSync(path);
    const unique: Buffer[] = [];
    for (let pct = 10; pct <= 90 && unique.length < 3; pct += 5) {
      const start = Math.floor((bytes.length * pct) / 100);
      const slice = bytes.subarray(start, start + 64);
      if (slice.length === 64 && !sharedOpenApiBlobs.some((blob) => blob.includes(slice))) {
        unique.push(slice);
      }
    }
    expect(unique.length, `expected unique Explorer slices in ${path}`).toBeGreaterThanOrEqual(3);
    return unique;
  }

  // @behaviour GQL-EXPL-016
  test(
    'a production vector compile binary contains none of the Explorer UI files and serves no Explorer',
    async () => {
      const project = await graphqlProject();
      await vector(project, ['compile', '-o', 'out/app']);
      // Run detached, as for GQL-BIN-001. Detaching is not what keeps the Explorer away: the binary
      // resolves its files relative to its embedded code, not the project. They stay away because a
      // production compile bundles none of them, which the byte search below checks.
      await using artifact = await detach(project, `out/app${EXE}`);
      // The Explorer UI files the package ships, which the server reads from disk when it serves the Explorer.
      const pkg = join(REPO_ROOT, 'dist', 'graphql');
      const explorerFiles = ['ui/explorer.html', 'assets/explorer.js', 'assets/explorer.css'].map((file) =>
        join(pkg, file)
      );
      const sharedOpenApiBlobs = [
        'openapi/ui/docs.html',
        'openapi/assets/docs.css',
        'openapi/assets/logo_dark.svg',
        'openapi/assets/logo_white.svg',
      ].map((file) => readFileSync(join(REPO_ROOT, 'dist', file)));
      const binary = readFileSync(artifact.path);

      // Control: the search finds bytes that are in the binary, such as a string from the route.
      expect(binary.includes(Buffer.from(MARKER))).toBe(true);
      for (const file of explorerFiles) {
        for (const slice of slices(file, sharedOpenApiBlobs)) {
          expect(binary.includes(slice), `${file} bytes in the binary`).toBe(false);
        }
      }

      await using app = await startBinary(artifact.path, { env: { NODE_ENV: 'production' } });
      // An HTML GET on the endpoint is not acceptable (406) instead of serving the Explorer page.
      const page = await fetch(`${app.url}/graphql`, { headers: { accept: 'text/html' } });
      expect(page.status).toBe(406);
      expect(page.headers.get('content-type') ?? '').not.toContain('text/html');
      await page.body?.cancel();
      // A distinct explorer.path, and the asset URLs the package's Explorer page links to, answer 404.
      const { renderGraphQLExplorer } = (await import(join(pkg, 'index.mjs'))) as {
        renderGraphQLExplorer: (options: { endpoint: string }) => string;
      };
      const assets = [
        ...renderGraphQLExplorer({ endpoint: '/graphql' }).matchAll(
          /\/graphql\/_explorer\/[0-9a-f]{16}\/explorer\.(?:js|css)/g
        ),
      ].map(([url]) => url);
      expect(assets).toHaveLength(2);
      for (const path of ['/admin/explorer', ...assets]) {
        const res = await fetch(`${app.url}${path}`, { headers: { accept: 'text/html' } });
        expect(res.status, path).toBe(404);
        await res.body?.cancel();
      }
      // Introspection is off outside development.
      const introspection = await fetch(`${app.url}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
        body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
      });
      expect(introspection.status).toBe(400);
      expect(await introspection.json()).toMatchObject({
        errors: [{ extensions: { code: 'INTROSPECTION_DISABLED' } }],
      });
      expect(await query(app.url, '{ hello }')).toEqual({ data: { hello: 'Hello, world!' } });
    },
    TEST_TIMEOUT_MS
  );
});
