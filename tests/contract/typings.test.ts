import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getConsumer, peekConsumer, releaseConsumer } from './setup';

const BUNDLER_CONSUMER_TS = `
import { APIError, createResponse, depRoute, isRouteGroup, ROUTE_GROUP_KIND, routeGroup, startVector } from 'vector-framework';
import { createCheckpointGateway, type ManagedCheckpointGateway } from 'vector-framework/checkpoint';
import { isVectorError, VectorError } from 'vector-framework/errors';
import {
  isRouteGroup as staticIsRouteGroup,
  ROUTE_GROUP_KIND as STATIC_ROUTE_GROUP_KIND,
  route as staticRoute,
  routeGroup as staticRouteGroup,
  startVector as startStaticVector,
} from 'vector-framework/static';
import type {
  RouteDefinition,
  RouteGroupDefinition,
  StandardSchemaV1,
  StaticRouteInput,
  VectorConfigSchema,
  VectorContext,
} from 'vector-framework/types';

const definition: RouteDefinition = {
  options: { method: 'GET', path: '/contract' },
  handler: (context: VectorContext) => {
    // @ts-expect-error VectorContext has no index signature (VEC-71)
    void context.path;
    return createResponse(200, { url: context.request.url });
  },
};

const deprecated: RouteDefinition = {
  options: { method: 'POST', path: '/contract', deprecated: true },
  handler: () => {
    throw APIError.conflict('conflict');
  },
};

const error: VectorError = new VectorError('boom', 'CONTRACT_BOOM', 500);
const staticDef = staticRoute({ method: 'GET', path: '/static' }, () => ({ ok: true }));
const validatedInputSchema: StandardSchemaV1<{ body: { name: string } }> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (v: unknown) => ({ value: v as { body: { name: string } } }),
  },
};
const staticValidatedDef = staticRoute(
  {
    method: 'POST',
    path: '/validated',
    schema: { input: validatedInputSchema },
  },
  (ctx) => {
    const name: string = ctx.validatedInput.body.name;
    return { name };
  }
);
const staticConfig: VectorConfigSchema = {
  port: '3000',
  cors: true,
  after: [(res) => res],
  auth: async () => ({ id: 'u1' }),
};
const staticGroup: RouteGroupDefinition = staticRouteGroup([staticDef, staticValidatedDef]);
const mainGroup: RouteGroupDefinition = routeGroup([staticDef, staticValidatedDef]);
const checkedGroup = isRouteGroup(mainGroup) && staticIsRouteGroup(staticGroup) && ROUTE_GROUP_KIND === STATIC_ROUTE_GROUP_KIND;
const staticRoutes: readonly StaticRouteInput[] = [
  staticDef,
  staticValidatedDef,
  staticGroup,
  mainGroup,
  { defaultPath: '/p', module: { staticDef, staticGroup } },
];
const checkpointGw: ManagedCheckpointGateway = createCheckpointGateway({ storageDir: './.vector/checkpoints' });
const startStatic = () => startStaticVector({ config: staticConfig, routes: staticRoutes, checkpointGateway: checkpointGw });
const startStaticWithFactory = () =>
  startStaticVector({ config: staticConfig, routes: staticRoutes, checkpointGateway: createCheckpointGateway });
const startDynamicWithStatic = () =>
  startVector({ config: staticConfig, routes: staticRoutes, checkpointGateway: checkpointGw });

export {
  checkedGroup,
  checkpointGw,
  definition,
  deprecated,
  error,
  isVectorError,
  startDynamicWithStatic,
  startStatic,
  startStaticWithFactory,
  startVector,
};
`;

const NODE16_MTS = `
import { createResponse } from 'vector-framework';
import { createCheckpointGateway } from 'vector-framework/checkpoint';
import { isVectorError } from 'vector-framework/errors';
import { startVector as startStaticVector } from 'vector-framework/static';
import type { CheckpointGatewayLike, RouteDefinition, VectorContext } from 'vector-framework/types';

export const definition: RouteDefinition = {
  options: { method: 'GET', path: '/contract' },
  handler: (context: VectorContext) => createResponse(200, { method: context.request.method }),
};
export const checked = isVectorError(new Error('x'));
export const checkpointGateway: CheckpointGatewayLike = createCheckpointGateway({ storageDir: './.vector/checkpoints' });
export { createCheckpointGateway, startStaticVector };
`;

const NODE16_CTS = `
import { APIError, createResponse, startVector } from 'vector-framework';
import { createCheckpointGateway } from 'vector-framework/checkpoint';
import { VectorError } from 'vector-framework/errors';
import { startVector as startStaticVector } from 'vector-framework/static';
import type { RouteDefinition } from 'vector-framework/types';

const definition: RouteDefinition = {
  options: { method: 'GET', path: '/contract' },
  handler: () => createResponse(200, { ok: true }),
};
const apiError: Response = APIError.notFound('nope');
const vectorError: VectorError = new VectorError('boom', 'CONTRACT_BOOM', 500);
const checkpointGateway = createCheckpointGateway({ storageDir: './.vector/checkpoints' });

export { apiError, checkpointGateway, createCheckpointGateway, definition, startStaticVector, startVector, vectorError };
`;

const DECLARATION_CONSUMER_TS = `
import {
  APIError,
  type ApiOptions,
  type CheckpointCompileMode,
  type CheckpointConfig,
  type CreateResponseOptions,
  createResponse,
  depRoute,
  type ExtendedApiOptions,
  isRouteGroup,
  type ManagedCheckpointGateway,
  type RedisCacheHandler,
  type ResponseCookie,
  type ResponseCookiePriority,
  type ResponseCookieSameSite,
  type ResponseHeadersInit,
  ROUTE_GROUP_KIND,
  type RouteGroupDefinition,
  route,
  routeGroup,
  startVector,
  type StandardSchemaV1,
  type StaticRouteInput,
  UncacheableResult,
  type VectorConfig,
  type VectorConfigSchema,
  type VectorContext,
  type VectorTypes,
} from 'vector-framework';
import { createRedisCache } from 'vector-framework/cache/redis';
import { createCheckpointGateway } from 'vector-framework/checkpoint';
import { isVectorError, mapErrorToResponse, VectorError } from 'vector-framework/errors';
import { startVector as startStaticVector } from 'vector-framework/static';
import type {
  CheckpointCompileMode as SubpathCheckpointCompileMode,
  CheckpointConfig as SubpathCheckpointConfig,
  RouteGroupDefinition as SubpathRouteGroupDefinition,
} from 'vector-framework/types';

export interface AppTypes extends VectorTypes {
  auth: { id: string; role: 'admin' | 'member' };
  metadata: { traceId: string };
}

export const defaultRoute = route(
  {
    method: 'GET',
    path: '/items',
    metadata: { scope: 'public' },
    cache: { ttl: 30, key: (ctx) => ctx.params.id ?? 'all' },
  },
  (ctx) => createResponse(200, { id: ctx.params.id, state: ctx.state })
);

export const typedRoute = route<AppTypes>(
  {
    method: 'GET',
    path: '/me',
    metadata: { traceId: 'trace-1' },
    cache: { ttl: 60, key: (ctx) => \`\${typeof ctx.authUser === 'object' ? ctx.authUser.role : 'anon'}:\${ctx.metadata.traceId}\` },
  },
  (ctx) => ({ user: ctx.authUser, metadata: ctx.metadata, state: ctx.state })
);

export const deprecatedRoute = depRoute<AppTypes>(
  { method: 'DELETE', path: '/me/legacy', metadata: { traceId: 'legacy' } },
  () => APIError.gone('removed')
);

export const apiOptions: ApiOptions<AppTypes> = {
  metadata: { traceId: 'opt' },
  cache: { ttl: 15, key: (ctx) => (typeof ctx.authUser === 'object' ? ctx.authUser.id : 'anon') },
};

export const extendedApiOptions: ExtendedApiOptions<AppTypes> = {
  method: 'POST',
  path: '/orders',
  ...apiOptions,
};

export const cookieSameSite: ResponseCookieSameSite = 'Strict';
export const cookiePriority: ResponseCookiePriority = 'High';
export const responseHeaders: ResponseHeadersInit = { 'x-request-id': 'req-1' };
export const cookie: ResponseCookie = {
  name: 'sid',
  value: 'abc',
  sameSite: cookieSameSite,
  priority: cookiePriority,
};

export const makeResponse = (options?: CreateResponseOptions) =>
  createResponse(200, { ok: true }, { headers: responseHeaders, cookies: [cookie], ...options });

export const checkpointCompileMode: CheckpointCompileMode = 'aot';
export const subpathCheckpointCompileMode: SubpathCheckpointCompileMode = checkpointCompileMode;

export const checkpointConfig: CheckpointConfig = {
  enabled: true,
  storageDir: './.vector/checkpoints',
  forwardTimeoutMs: 5000,
  compileMode: checkpointCompileMode,
};

export const subpathCheckpointConfig: SubpathCheckpointConfig = checkpointConfig;
export const vectorConfig: VectorConfig<AppTypes> = { checkpoint: checkpointConfig };
export const vectorConfigSchema: VectorConfigSchema<AppTypes> = { checkpoint: checkpointConfig };

const typedInputSchema: StandardSchemaV1<{ body: { amount: number } }> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (v: unknown) => ({ value: v as { body: { amount: number } } }),
  },
};
export const typedValidatedRoute = route<AppTypes, { input: StandardSchemaV1<{ body: { amount: number } }> }>(
  {
    method: 'POST',
    path: '/typed-validated',
    schema: { input: typedInputSchema },
  },
  (ctx) => {
    const amount: number = ctx.validatedInput.body.amount;
    return { role: typeof ctx.authUser === 'object' ? ctx.authUser.role : undefined, amount };
  }
);
export const typedRouteGroup: RouteGroupDefinition<AppTypes> = routeGroup<AppTypes>([typedRoute, typedValidatedRoute]);
export const subpathTypedRouteGroup: SubpathRouteGroupDefinition<AppTypes> = typedRouteGroup;
export const groupKind = ROUTE_GROUP_KIND;
export const checkGroup = (value: unknown) => isRouteGroup(value);
export const startApp = () =>
  startVector<AppTypes>({ config: vectorConfig, routes: [typedRoute, typedValidatedRoute, typedRouteGroup] });
export const staticRouteList: readonly StaticRouteInput<AppTypes>[] = [
  typedRoute,
  typedValidatedRoute,
  typedRouteGroup,
  { defaultPath: '/typed', module: { typedRoute, typedRouteGroup } },
];
export const startStaticApp = () =>
  startStaticVector<AppTypes>({
    config: vectorConfigSchema,
    routes: staticRouteList,
    checkpointGateway: createCheckpointGateway,
  });
export const managedGateway = createCheckpointGateway(checkpointConfig);
export const typedManagedGateway: ManagedCheckpointGateway = managedGateway;
export const getRouteOptions = () => typedRoute.options;
export const getCheckpointConfig = () => vectorConfig.checkpoint;
export const getCookieSameSite = () => cookie.sameSite;
export const getCookiePriority = () => cookie.priority;
export const getResponseHeaders = (opts: CreateResponseOptions) => opts.headers;
export const redisCache = createRedisCache({ keyPrefix: 'decl:' });
export const typedRedisCache: RedisCacheHandler = redisCache;
export const uncacheable = new UncacheableResult(createResponse(200, 'ok'));
export const vectorError = new VectorError('boom', 'DECL_BOOM', 500);
export const mapErr = (error: unknown) => mapErrorToResponse(error);
export const checkErr = (error: unknown) => isVectorError(error);

export function inspectContext<T extends VectorTypes>(ctx: VectorContext<T>) {
  return { auth: ctx.authUser, metadata: ctx.metadata, state: ctx.state };
}
`;

async function runTsc(
  projectDir: string,
  extraArgs: string[] = ['--noEmit']
): Promise<{ exitCode: number; output: string }> {
  const consumer = await peekConsumer();
  const tscScript = join(consumer.root, 'node_modules', 'typescript', 'bin', 'tsc');
  const result = Bun.spawnSync(['node', tscScript, ...extraArgs, '--project', projectDir], {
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

  it('emits consumer .d.ts cleanly under declaration: true with zero TS4023 errors', async () => {
    const consumer = await peekConsumer();
    const projectDir = join(consumer.root, 'typings-declaration');
    const outDir = join(projectDir, 'types-out');
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, 'consumer.ts'), DECLARATION_CONSUMER_TS);
    await writeFile(
      join(projectDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'esnext',
            module: 'esnext',
            moduleResolution: 'bundler',
            strict: true,
            declaration: true,
            emitDeclarationOnly: true,
            outDir: './types-out',
            skipLibCheck: true,
            types: ['bun'],
          },
          include: ['consumer.ts'],
        },
        null,
        2
      )
    );

    const { exitCode, output } = await runTsc(projectDir, []);
    if (exitCode !== 0) {
      throw new Error(`tsc (declaration) exited ${exitCode}:\n${output}`);
    }
    expect(exitCode).toBe(0);
    expect(output).not.toContain('TS4023');

    const emittedDts = await Bun.file(join(outDir, 'consumer.d.ts')).text();
    expect(emittedDts).toContain('export declare const defaultRoute');
    expect(emittedDts).toContain('export declare const typedRoute');
    expect(emittedDts).toContain('export declare const getRouteOptions');
    expect(emittedDts).toContain('export declare const getCheckpointConfig');
    expect(emittedDts).toContain(
      'export declare const redisCache: import("vector-framework/cache/redis").RedisCacheHandler'
    );
    expect(emittedDts).toContain('export declare const typedRedisCache: RedisCacheHandler');
    expect(emittedDts).toContain(
      'export declare const managedGateway: import("vector-framework/checkpoint").ManagedCheckpointGateway'
    );
    expect(emittedDts).toContain('export declare const typedManagedGateway: ManagedCheckpointGateway');
  }, 60_000);
});
