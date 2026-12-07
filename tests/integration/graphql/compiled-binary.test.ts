import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCompileCli } from '../../../src/cli/generate-build';
import { makeTempDir } from '../../helpers/tmp';

const REPO_ROOT = join(import.meta.dir, '../../..');
const SRC_STATIC_ENTRY = join(REPO_ROOT, 'src', 'static.ts');
const SRC_GRAPHQL_ENTRY = join(REPO_ROOT, 'src', 'graphql', 'index.ts');
const REPO_NODE_MODULES = join(REPO_ROOT, 'node_modules');

function reserveFreePort(): number {
  const probe = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('ok'),
  });
  const port = probe.port;
  void probe.stop(true);
  if (!port) {
    throw new Error('Could not allocate an ephemeral port');
  }
  return port;
}

async function waitForBinaryReady(
  proc: ReturnType<typeof Bun.spawn>,
  baseUrl: string,
  timeoutMs = 15_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Compiled GraphQL binary exited prematurely with code ${proc.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/__ready__`);
      await res.body?.cancel();
      return;
    } catch {
      // Listener not bound yet
    }
    await Bun.sleep(40);
  }
  throw new Error(`Compiled GraphQL binary did not become ready on ${baseUrl} within ${timeoutMs}ms`);
}

async function createGraphQLCompileProject(projectDir: string, port: number): Promise<void> {
  const routesDir = join(projectDir, 'src', 'routes');
  await mkdir(routesDir, { recursive: true });
  await symlink(REPO_NODE_MODULES, join(projectDir, 'node_modules'), 'dir');

  await writeFile(
    join(projectDir, 'vector.config.ts'),
    `
    export default {
      port: process.env.PORT ? Number(process.env.PORT) : ${port},
      hostname: '127.0.0.1',
      routesDir: './src/routes',
      openapi: false,
    };
    `
  );

  await writeFile(
    join(routesDir, 'graphql.ts'),
    `
    import { GraphQLNonNull, GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
    import { z } from 'zod';
    import {
      createSchema,
      defineLoaders,
      gqlId,
      graphql,
      listOf,
      nullable,
      object,
      query,
    } from ${JSON.stringify(SRC_GRAPHQL_ENTRY)};

    z.config({ jitless: true });

    const users = new Map([
      ['u1', { id: 'u1', name: 'Alice' }],
      ['u2', { id: 'u2', name: 'Bob' }],
    ]);

    const posts = [
      { id: 'p1', title: 'Compiled Post 1', authorId: 'u1' },
      { id: 'p2', title: 'Compiled Post 2', authorId: 'u2' },
      { id: 'p3', title: 'Compiled Post 3', authorId: 'u1' },
    ];

    const userBatchLog: string[][] = [];

    const loaders = defineLoaders({
      userById: async (ids: readonly string[]) => {
        userBatchLog.push([...ids]);
        await Promise.resolve();
        return ids.map((id) => users.get(id) ?? null);
      },
    });

    type AppLoaders = ReturnType<typeof loaders.create>;

    const Author = object({
      name: 'Author',
      schema: z.object({
        id: gqlId(z.string()),
        name: z.string(),
      }),
    });

    const Post = object({
      name: 'Post',
      schema: z.object({
        id: gqlId(z.string()),
        title: z.string(),
        authorId: gqlId(z.string()),
      }),
      fields: {
        author: {
          schema: { output: nullable(Author) },
          handler: ({ parent, ctx }) => (ctx.loaders as AppLoaders).userById.load(parent.authorId),
        },
      },
    });

    const codeFirstSchema = createSchema({
      loaders,
      objects: [Author, Post],
      query: {
        posts: query({
          schema: { output: listOf(Post) },
          handler: () => posts,
        }),
        batchCount: query({
          schema: { output: z.number().int() },
          handler: () => userBatchLog.length,
        }),
      },
    });

    export const api = graphql({
      path: '/graphql',
      schema: codeFirstSchema,
      auth: false,
      explorer: { path: '/graphql/explorer', auth: false },
    });

    const rawSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          rawPing: {
            type: new GraphQLNonNull(GraphQLString),
            args: { label: { type: GraphQLString } },
            resolve: (_parent, args: { label?: unknown }) =>
              \`raw-compiled:\${typeof args.label === 'string' ? args.label : 'ok'}\`,
          },
        },
      }),
    });

    export const rawApi = graphql({
      path: '/graphql-raw',
      schema: rawSchema,
      auth: false,
      explorer: 'development',
    });
    `
  );
}

describe('GraphQL standalone compiled binary integration (vector compile)', () => {
  it('compiles code-first createSchema + raw GraphQLSchema without --external graphql and serves from an isolated directory', async () => {
    const projectDir = await makeTempDir('vec-gql-compile-src-');
    const isolatedDir = await makeTempDir('vec-gql-compile-run-');
    let proc: ReturnType<typeof Bun.spawn> | null = null;

    try {
      const port = reserveFreePort();
      await createGraphQLCompileProject(projectDir, port);

      const binaryOut = join(projectDir, 'dist', process.platform === 'win32' ? 'gql-server.exe' : 'gql-server');

      // Compile with `vector compile` WITHOUT `--external graphql` to prove C1 single-realm bundling.
      const exitCode = await runCompileCli(['--outfile', binaryOut, '--vector-import', SRC_STATIC_ENTRY], {
        cwd: projectDir,
        log: () => {},
      });
      expect(exitCode).toBe(0);
      expect(existsSync(binaryOut)).toBe(true);

      // Move binary to an isolated temp directory with ZERO node_modules and ZERO source files,
      // then delete the original project directory before booting.
      const isolatedBinary = join(isolatedDir, process.platform === 'win32' ? 'gql-app.exe' : 'gql-app');
      await rename(binaryOut, isolatedBinary);
      await rm(projectDir, { recursive: true, force: true });

      const cleanEnv: Record<string, string | undefined> = {
        ...process.env,
        PORT: String(port),
      };
      delete cleanEnv.NODE_ENV;

      proc = Bun.spawn([isolatedBinary], {
        cwd: isolatedDir,
        env: cleanEnv,
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const baseUrl = `http://127.0.0.1:${port}`;
      await waitForBinaryReady(proc, baseUrl);

      // 1. POST /graphql (code-first createSchema + defineLoaders) returns 200 with batched data
      const gqlRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ posts { id title author { id name } } }' }),
      });
      expect(gqlRes.status).toBe(200);
      expect(await gqlRes.json()).toEqual({
        data: {
          posts: [
            { id: 'p1', title: 'Compiled Post 1', author: { id: 'u1', name: 'Alice' } },
            { id: 'p2', title: 'Compiled Post 2', author: { id: 'u2', name: 'Bob' } },
            { id: 'p3', title: 'Compiled Post 3', author: { id: 'u1', name: 'Alice' } },
          ],
        },
      });

      const batchRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ batchCount }' }),
      });
      expect(batchRes.status).toBe(200);
      expect(await batchRes.json()).toEqual({ data: { batchCount: 1 } });

      // 2. POST /graphql-raw (raw GraphQLSchema) returns 200 in the same single-realm binary
      const rawRes = await fetch(`${baseUrl}/graphql-raw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ rawPing(label: "standalone") }' }),
      });
      expect(rawRes.status).toBe(200);
      expect(await rawRes.json()).toEqual({
        data: { rawPing: 'raw-compiled:standalone' },
      });

      // 3. Explorer is disabled in the compiled prod binary
      const htmlAcceptRes = await fetch(`${baseUrl}/graphql-raw`, {
        headers: { accept: 'text/html' },
      });
      expect(htmlAcceptRes.status).toBe(406);

      const distinctExplorerRes = await fetch(`${baseUrl}/graphql/explorer`, {
        headers: { accept: 'text/html' },
      });
      expect(distinctExplorerRes.status).toBe(404);

      const assetRes = await fetch(`${baseUrl}/graphql/_explorer/0123456789abcdef/explorer.js`);
      expect(assetRes.status).toBe(404);

      // Introspection is also disabled by default in production compiled binary
      const introRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
      });
      expect(introRes.status).toBe(400);
      const introBody = (await introRes.json()) as {
        errors?: Array<{ extensions?: { code?: string } }>;
      };
      expect(introBody.errors?.[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');
    } finally {
      if (proc) {
        try {
          proc.kill('SIGTERM');
          await proc.exited;
        } catch {
          // Process already terminated
        }
      }
      await rm(projectDir, { recursive: true, force: true }).catch(() => {});
      await rm(isolatedDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 90_000);
});
