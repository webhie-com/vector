import { mkdir } from 'node:fs/promises';
import { parse } from 'graphql';
import { z } from 'zod';
import { APIError, route, startVector } from '../src';
import {
  analyzeDocumentLimits,
  createSchema,
  type DefaultGraphQLSchemaContext,
  defineLoaders,
  gqlId,
  graphql,
  type Loaders,
  listOf,
  type ObjectDef,
  object,
  query,
  resolveGraphQLLimits,
} from '../src/graphql';
import {
  type FixtureUser,
  fixturePublicUsers,
  fixtureSchema,
  fixtureUsers,
  fixtureUsersById,
  getRestUser,
  getRestUsers,
} from '../tests/e2e/support/test-graphql-routes';
import type { WorkerConfig, WorkerResult } from './benchmark-worker';

const DURATION_MS = Number(process.env.BENCH_DURATION_MS || 2000);
const WARMUP_MS = Number(process.env.BENCH_WARMUP_MS || 500);
const TOTAL_CONCURRENCY = Number(process.env.BENCH_CONCURRENCY || 24);
const NPLUS1_WARMUP_REQS = 3;
const NPLUS1_MEASURED_REQS = 20;
const NPLUS1_USER_LIMIT = 20;

const TRIVIAL_QUERY = '{ user(id: "1") { id name email } }';
const TRIVIAL_GET_ENDPOINT = `/graphql?query=${encodeURIComponent(TRIVIAL_QUERY)}`;
const LIST_500_QUERY = '{ users(limit: 500) { id name email } }';
const UNCACHED_QUERY_TEMPLATE = '# req-__UNIQUE__\n{ user(id: "1") { id name email } }';
const NPLUS1_QUERY = `{ users(limit: ${NPLUS1_USER_LIMIT}) { id name friends { id name } } }`;

const GRAPHQL_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  accept: 'application/graphql-response+json',
};

const GRAPHQL_GET_HEADERS: Record<string, string> = {
  accept: 'application/graphql-response+json',
};

const REST_POST_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
};

const fixturePublicUsersById = new Map(fixturePublicUsers.map((user) => [user.id, user]));

// Matching JSON POST REST baseline with the same 1 MiB bodyLimit as GraphQL's default limits.bodyBytes.
const postRestUser = route(
  {
    method: 'POST',
    path: '/rest/user',
    expose: true,
    bodyLimit: 1_048_576,
  },
  (ctx) => {
    const body = ctx.content as { id?: string } | undefined;
    const id = typeof body?.id === 'string' ? body.id : '';
    const user = fixturePublicUsersById.get(id);
    if (!user) {
      throw APIError.notFound('User not found');
    }
    return user;
  }
);

interface ScenarioMetrics {
  id: string;
  name: string;
  rps: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  elapsedMs: number;
}

interface NPlus1ModeMetrics {
  mode: 'batched' | 'unbatched';
  requests: number;
  totalBackendCalls: number;
  backendCallsPerRequest: number;
  avgMs: number;
  p50Ms: number;
  p99Ms: number;
}

class SimulatedAsyncStore {
  private tail: Promise<void> = Promise.resolve();
  public queryCount = 0;

  reset(): void {
    this.queryCount = 0;
  }

  /**
   * Simulates a 1 ms async backend round-trip serialized through a connection so
   * N+1 round-trips realistically accumulate latency as well as query count.
   */
  async fetchUsersByIds(ids: readonly string[]): Promise<(FixtureUser | null)[]> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      this.queryCount += 1;
      await Bun.sleep(1);
      return ids.map((id) => fixtureUsersById.get(id) ?? null);
    } finally {
      release();
    }
  }
}

function buildNPlus1Schemas(batchedStore: SimulatedAsyncStore, unbatchedStore: SimulatedAsyncStore) {
  const UserSchema = z.object({
    id: gqlId(z.string()),
    name: z.string(),
    email: z.string(),
    friendIds: z.array(z.string()),
  });

  const batchedLoaders = defineLoaders({
    userById: async (ids: readonly string[]) => batchedStore.fetchUsersByIds(ids),
  });

  type BatchedLoaders = Loaders<typeof batchedLoaders.defs>;
  type BatchedContext = DefaultGraphQLSchemaContext<BatchedLoaders>;

  const BatchedUser: ObjectDef<FixtureUser, BatchedContext> = object<typeof UserSchema, BatchedContext>({
    name: 'User',
    schema: UserSchema,
    fields: {
      friendIds: { expose: false },
      friends: {
        schema: { output: listOf(() => BatchedUser) },
        handler: async ({ parent, ctx }) => {
          const loaded = await ctx.loaders.userById.loadMany(parent.friendIds);
          return loaded.filter((u): u is FixtureUser => u !== null);
        },
      },
    },
  });

  const batchedSchema = createSchema<BatchedLoaders, BatchedContext>({
    loaders: batchedLoaders,
    objects: [BatchedUser],
    query: {
      users: query({
        schema: {
          input: z.object({ limit: z.number().int().min(1).max(500).nullish() }),
          output: listOf(BatchedUser),
        },
        handler: ({ args }) => fixtureUsers.slice(0, args.limit ?? NPLUS1_USER_LIMIT),
      }),
    },
  });

  const UnbatchedUser: ObjectDef<FixtureUser> = object({
    name: 'User',
    schema: UserSchema,
    fields: {
      friendIds: { expose: false },
      friends: {
        schema: { output: listOf(() => UnbatchedUser) },
        handler: async ({ parent }) => {
          const loaded = await unbatchedStore.fetchUsersByIds(parent.friendIds);
          return loaded.filter((u): u is FixtureUser => u !== null);
        },
      },
    },
  });

  const unbatchedSchema = createSchema({
    objects: [UnbatchedUser],
    query: {
      users: query({
        schema: {
          input: z.object({ limit: z.number().int().min(1).max(500).nullish() }),
          output: listOf(UnbatchedUser),
        },
        handler: ({ args }) => fixtureUsers.slice(0, args.limit ?? NPLUS1_USER_LIMIT),
      }),
    },
  });

  return { batchedSchema, unbatchedSchema };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function average(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i] ?? 0;
  }
  return sum / values.length;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

// VEC-51: the document-limits pass runs on every request, so a ~4 KB valid document must analyze
// in under 50 µs. The unit test only keeps a loose ceiling, because a busy CI runner can't hold a
// microsecond budget (VEC-131).
const LIMITS_ANALYSIS_BUDGET_US = 50;

/** The lowest batch average of `analyzeDocumentLimits` on a ~4 KB valid document, in µs per call. */
function measureLimitsAnalysis(): { bytes: number; minAvgUs: number } {
  const blocks = Array.from({ length: 80 }, () => 'node { id name child { id name ...LeafFrag } }');
  const source = `
      query LargeValidDocument {
        ${blocks.join('\n        ')}
        hello
      }
      fragment LeafFrag on Node {
        id
        name
        child { id name }
      }
    `;
  const document = parse(source);
  const limits = resolveGraphQLLimits();
  if (analyzeDocumentLimits(document, limits).length > 0) {
    throw new Error('The VEC-51 document must pass the default limits');
  }
  // Warm up (JIT tier-up), then keep the fastest of several batches so one preemption or GC pause
  // doesn't count; a real regression slows every batch.
  for (let i = 0; i < 1000; i += 1) {
    analyzeDocumentLimits(document, limits);
  }
  let minAvgUs = Number.POSITIVE_INFINITY;
  for (let batch = 0; batch < 5; batch += 1) {
    const start = performance.now();
    for (let i = 0; i < 400; i += 1) {
      analyzeDocumentLimits(document, limits);
    }
    minAvgUs = Math.min(minAvgUs, ((performance.now() - start) * 1000) / 400);
  }
  return { bytes: Buffer.byteLength(source, 'utf8'), minAvgUs };
}

async function runWorkers(
  workerCount: number,
  concurrencyPerWorker: number,
  config: Omit<WorkerConfig, 'concurrency' | 'workerId'>
): Promise<{ results: WorkerResult[]; wallElapsedMs: number }> {
  const start = performance.now();
  const workerPromises = Array.from({ length: workerCount }, (_, idx) => {
    const worker = new Worker(new URL('./benchmark-worker.ts', import.meta.url).href);
    return new Promise<WorkerResult>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<WorkerResult>) => {
        resolve(event.data);
        worker.terminate();
      };
      worker.onerror = (event: ErrorEvent) => {
        worker.terminate();
        reject(event.error instanceof Error ? event.error : new Error(event.message || 'Benchmark worker crashed'));
      };
      worker.onmessageerror = () => {
        worker.terminate();
        reject(new Error('Benchmark worker message deserialization failed'));
      };
      const payload: WorkerConfig = {
        ...config,
        concurrency: concurrencyPerWorker,
        workerId: idx,
      };
      worker.postMessage(payload);
    });
  });

  const results = await Promise.all(workerPromises);
  const wallElapsedMs = performance.now() - start;
  return { results, wallElapsedMs };
}

async function verifyEndpointOnce(
  baseUrl: string,
  endpoint: string,
  opts: { method?: string; body?: string; headers?: Record<string, string>; isGraphQL: boolean }
): Promise<void> {
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method: opts.method ?? 'GET',
    ...(opts.headers ? { headers: opts.headers } : {}),
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  });
  if (res.status !== 200) {
    const text = await res.text();
    throw new Error(`Sanity check failed for ${opts.method ?? 'GET'} ${endpoint}: status ${res.status} — ${text}`);
  }
  const parsed = (await res.json()) as { data?: unknown; errors?: unknown[] };
  if (opts.isGraphQL && (parsed.errors?.length || parsed.data === undefined)) {
    throw new Error(`GraphQL sanity check returned errors for ${endpoint}: ${JSON.stringify(parsed)}`);
  }
}

async function runThroughputScenario(params: {
  id: string;
  name: string;
  baseUrl: string;
  endpoint: string;
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  uniqueToken?: string;
  isGraphQL: boolean;
  workerCount: number;
  concurrencyPerWorker: number;
}): Promise<ScenarioMetrics> {
  const sanityBody =
    params.uniqueToken && params.body ? params.body.replace(params.uniqueToken, 'sanity_0') : params.body;
  await verifyEndpointOnce(params.baseUrl, params.endpoint, {
    method: params.method,
    body: sanityBody,
    headers: params.headers,
    isGraphQL: params.isGraphQL,
  });

  const warmupBody =
    params.uniqueToken && params.body
      ? params.body.replace(params.uniqueToken, `warmup_${params.uniqueToken}`)
      : params.body;
  const measuredBody =
    params.uniqueToken && params.body
      ? params.body.replace(params.uniqueToken, `run_${params.uniqueToken}`)
      : params.body;

  // Warmup phase (populates JIT, TCP connections, LRU document cache, and compiled plans).
  await runWorkers(params.workerCount, params.concurrencyPerWorker, {
    baseUrl: params.baseUrl,
    duration: WARMUP_MS,
    endpoints: [params.endpoint],
    method: params.method,
    body: warmupBody,
    headers: params.headers,
    uniqueToken: params.uniqueToken,
  });

  // Measured phase (distinct uniqueToken prefix prevents any LRU hits from warmup keys).
  const { results, wallElapsedMs } = await runWorkers(params.workerCount, params.concurrencyPerWorker, {
    baseUrl: params.baseUrl,
    duration: DURATION_MS,
    endpoints: [params.endpoint],
    method: params.method,
    body: measuredBody,
    headers: params.headers,
    uniqueToken: params.uniqueToken,
  });

  const totalRequests = results.reduce((sum, r) => sum + r.total, 0);
  const successfulRequests = results.reduce((sum, r) => sum + r.success, 0);
  const failedRequests = results.reduce((sum, r) => sum + r.failed, 0);
  const allTimes = results.flatMap((r) => r.responseTimes).sort((a, b) => a - b);
  const rps = wallElapsedMs > 0 ? totalRequests / (wallElapsedMs / 1000) : 0;

  return {
    id: params.id,
    name: params.name,
    rps: round3(rps),
    avgMs: round3(average(allTimes)),
    p50Ms: round3(percentile(allTimes, 50)),
    p95Ms: round3(percentile(allTimes, 95)),
    p99Ms: round3(percentile(allTimes, 99)),
    totalRequests,
    successfulRequests,
    failedRequests,
    elapsedMs: round3(wallElapsedMs),
  };
}

async function runNPlus1Mode(
  baseUrl: string,
  endpoint: string,
  mode: 'batched' | 'unbatched',
  store: SimulatedAsyncStore
): Promise<NPlus1ModeMetrics> {
  const payload = JSON.stringify({ query: NPLUS1_QUERY });

  for (let i = 0; i < NPLUS1_WARMUP_REQS; i += 1) {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: GRAPHQL_HEADERS,
      body: payload,
    });
    if (res.status !== 200) {
      throw new Error(`N+1 warmup failed for ${endpoint}: status ${res.status}`);
    }
    const json = (await res.json()) as { data?: { users?: unknown[] }; errors?: unknown[] };
    if (json.errors?.length || json.data?.users?.length !== NPLUS1_USER_LIMIT) {
      throw new Error(`N+1 warmup payload mismatch for ${endpoint}: ${JSON.stringify(json)}`);
    }
  }

  store.reset();
  const times: number[] = [];

  for (let i = 0; i < NPLUS1_MEASURED_REQS; i += 1) {
    const start = performance.now();
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: GRAPHQL_HEADERS,
      body: payload,
    });
    await res.arrayBuffer();
    if (res.status !== 200) {
      throw new Error(`N+1 request failed for ${endpoint}: status ${res.status}`);
    }
    times.push(performance.now() - start);
  }

  const sorted = [...times].sort((a, b) => a - b);
  return {
    mode,
    requests: NPLUS1_MEASURED_REQS,
    totalBackendCalls: store.queryCount,
    backendCallsPerRequest: round3(store.queryCount / NPLUS1_MEASURED_REQS),
    avgMs: round3(average(times)),
    p50Ms: round3(percentile(sorted, 50)),
    p99Ms: round3(percentile(sorted, 99)),
  };
}

function printThroughputTable(title: string, rows: readonly ScenarioMetrics[]): void {
  console.log(`\n${'═'.repeat(104)}`);
  console.log(` ${title}`);
  console.log('═'.repeat(104));
  const header = `${'Scenario'.padEnd(48)} ${'Req/s'.padStart(10)} ${'Avg ms'.padStart(9)} ${'P50 ms'.padStart(9)} ${'P99 ms'.padStart(9)} ${'Reqs'.padStart(8)} ${'Err'.padStart(5)}`;
  console.log(header);
  console.log('─'.repeat(104));
  for (const row of rows) {
    console.log(
      `${row.name.padEnd(48)} ${row.rps.toFixed(0).padStart(10)} ${row.avgMs.toFixed(2).padStart(9)} ${row.p50Ms.toFixed(2).padStart(9)} ${row.p99Ms.toFixed(2).padStart(9)} ${String(row.totalRequests).padStart(8)} ${String(row.failedRequests).padStart(5)}`
    );
  }
  console.log('─'.repeat(104));
}

async function main(): Promise<void> {
  const batchedStore = new SimulatedAsyncStore();
  const unbatchedStore = new SimulatedAsyncStore();
  const { batchedSchema, unbatchedSchema } = buildNPlus1Schemas(batchedStore, unbatchedStore);

  const compiledApi = graphql({
    path: '/graphql',
    schema: fixtureSchema,
    compiledExecution: true,
    explorer: false,
    introspection: true,
  });

  const plainApi = graphql({
    path: '/graphql-plain',
    schema: fixtureSchema,
    compiledExecution: false,
    explorer: false,
    introspection: true,
  });

  const batchedNPlus1Api = graphql({
    path: '/graphql-nplus1-batched',
    schema: batchedSchema,
    compiledExecution: true,
    explorer: false,
    introspection: false,
  });

  const unbatchedNPlus1Api = graphql({
    path: '/graphql-nplus1-unbatched',
    schema: unbatchedSchema,
    compiledExecution: true,
    explorer: false,
    introspection: false,
  });

  const app = await startVector({
    config: {
      port: 0,
      hostname: '127.0.0.1',
      development: false,
      openapi: false,
    },
    routes: [compiledApi, plainApi, batchedNPlus1Api, unbatchedNPlus1Api, getRestUser, postRestUser, getRestUsers],
  });

  const baseUrl = `http://127.0.0.1:${app.config.port}`;
  const hardwareCores = navigator.hardwareConcurrency || 4;
  const workerCount = Math.min(4, Math.max(2, hardwareCores - 1));
  const concurrencyPerWorker = Math.max(1, Math.ceil(TOTAL_CONCURRENCY / workerCount));

  console.log('GraphQL Performance Benchmark Suite');
  console.log(
    `Server: ${baseUrl} | Workers: ${workerCount} × ${concurrencyPerWorker} conns | Warmup: ${WARMUP_MS}ms | Duration: ${DURATION_MS}ms`
  );

  try {
    // Scenario 5a: REST GET baseline (GET /rest/user/1)
    const restGetBaseline = await runThroughputScenario({
      id: 'rest-get-baseline',
      name: '5a. REST GET baseline (GET /rest/user/1)',
      baseUrl,
      endpoint: '/rest/user/1',
      isGraphQL: false,
      workerCount,
      concurrencyPerWorker,
    });

    // Scenario 5b: REST POST baseline (POST /rest/user with matching 1 MiB bodyLimit)
    const restPostBaseline = await runThroughputScenario({
      id: 'rest-post-baseline',
      name: '5b. REST POST baseline (POST /rest/user)',
      baseUrl,
      endpoint: '/rest/user',
      method: 'POST',
      headers: REST_POST_HEADERS,
      body: JSON.stringify({ id: '1' }),
      isGraphQL: false,
      workerCount,
      concurrencyPerWorker,
    });

    // Scenario 1a: Cached compiled plan over GET (apples-to-apples vs GET /rest/user/1)
    const compiledGetTrivial = await runThroughputScenario({
      id: 'graphql-compiled-get-trivial',
      name: '1a. GraphQL compiled GET (cached trivial)',
      baseUrl,
      endpoint: TRIVIAL_GET_ENDPOINT,
      headers: GRAPHQL_GET_HEADERS,
      isGraphQL: true,
      workerCount,
      concurrencyPerWorker,
    });

    // Scenario 1b: Cached compiled plan over POST (apples-to-apples vs POST /rest/user)
    const compiledPostTrivial = await runThroughputScenario({
      id: 'graphql-compiled-post-trivial',
      name: '1b. GraphQL compiled POST (cached trivial)',
      baseUrl,
      endpoint: '/graphql',
      method: 'POST',
      headers: GRAPHQL_HEADERS,
      body: JSON.stringify({ query: TRIVIAL_QUERY }),
      isGraphQL: true,
      workerCount,
      concurrencyPerWorker,
    });

    // Scenario 2: Cached plain graphql-js (compiledExecution: false) — same trivial query
    const plainTrivial = await runThroughputScenario({
      id: 'graphql-plain-trivial',
      name: '2. GraphQL plain graphql-js POST (cached)',
      baseUrl,
      endpoint: '/graphql-plain',
      method: 'POST',
      headers: GRAPHQL_HEADERS,
      body: JSON.stringify({ query: TRIVIAL_QUERY }),
      isGraphQL: true,
      workerCount,
      concurrencyPerWorker,
    });

    // Scenario 3a: 500-row list payload — compiledExecution: true
    const compiledList500 = await runThroughputScenario({
      id: 'graphql-compiled-list-500',
      name: '3a. GraphQL compiled (500-row list)',
      baseUrl,
      endpoint: '/graphql',
      method: 'POST',
      headers: GRAPHQL_HEADERS,
      body: JSON.stringify({ query: LIST_500_QUERY }),
      isGraphQL: true,
      workerCount,
      concurrencyPerWorker,
    });

    // Scenario 3b: 500-row list payload — compiledExecution: false (plain graphql-js)
    const plainList500 = await runThroughputScenario({
      id: 'graphql-plain-list-500',
      name: '3b. GraphQL plain graphql-js (500-row list)',
      baseUrl,
      endpoint: '/graphql-plain',
      method: 'POST',
      headers: GRAPHQL_HEADERS,
      body: JSON.stringify({ query: LIST_500_QUERY }),
      isGraphQL: true,
      workerCount,
      concurrencyPerWorker,
    });

    // Scenario 3c: 500-row list payload — REST baseline (GET /rest/users?limit=500)
    const restList500 = await runThroughputScenario({
      id: 'rest-list-500',
      name: '3c. REST baseline (GET /rest/users?limit=500)',
      baseUrl,
      endpoint: '/rest/users?limit=500',
      isGraphQL: false,
      workerCount,
      concurrencyPerWorker,
    });

    // Scenario 4: Uncached query (unique comment per request so LRU misses every time)
    const uncachedQuery = await runThroughputScenario({
      id: 'graphql-uncached',
      name: '4. GraphQL uncached (LRU miss per req)',
      baseUrl,
      endpoint: '/graphql',
      method: 'POST',
      headers: GRAPHQL_HEADERS,
      body: JSON.stringify({ query: UNCACHED_QUERY_TEMPLATE }),
      uniqueToken: '__UNIQUE__',
      isGraphQL: true,
      workerCount,
      concurrencyPerWorker,
    });

    // Scenario 6: N+1 vs defineLoaders (20 users + relational friends with 1 ms async backend)
    const nplus1Batched = await runNPlus1Mode(baseUrl, '/graphql-nplus1-batched', 'batched', batchedStore);
    const nplus1Unbatched = await runNPlus1Mode(baseUrl, '/graphql-nplus1-unbatched', 'unbatched', unbatchedStore);

    const allThroughputScenarios = [
      compiledGetTrivial,
      compiledPostTrivial,
      plainTrivial,
      compiledList500,
      plainList500,
      restList500,
      uncachedQuery,
      restGetBaseline,
      restPostBaseline,
    ];

    printThroughputTable('GraphQL vs REST Throughput & Latency', allThroughputScenarios);

    const compiledGetVsRestGetOverhead =
      compiledGetTrivial.rps > 0 ? restGetBaseline.rps / compiledGetTrivial.rps : Number.POSITIVE_INFINITY;
    const compiledPostVsRestPostOverhead =
      compiledPostTrivial.rps > 0 ? restPostBaseline.rps / compiledPostTrivial.rps : Number.POSITIVE_INFINITY;
    const compiledVsPlainListSpeedup = plainList500.rps > 0 ? compiledList500.rps / plainList500.rps : 0;
    const nplus1LatencySpeedup = nplus1Batched.avgMs > 0 ? nplus1Unbatched.avgMs / nplus1Batched.avgMs : 0;
    const nplus1QueryReduction =
      nplus1Batched.backendCallsPerRequest > 0
        ? nplus1Unbatched.backendCallsPerRequest / nplus1Batched.backendCallsPerRequest
        : 0;

    console.log(`\n${'═'.repeat(104)}`);
    console.log(' 6. N+1 vs defineLoaders (20 users + relational friends, 1 ms simulated async backend)');
    console.log('═'.repeat(104));
    console.log(
      `${'Mode'.padEnd(32)} ${'Calls/Req'.padStart(12)} ${'Total Calls'.padStart(13)} ${'Avg ms'.padStart(10)} ${'P50 ms'.padStart(10)} ${'P99 ms'.padStart(10)}`
    );
    console.log('─'.repeat(104));
    for (const row of [nplus1Batched, nplus1Unbatched]) {
      const label = row.mode === 'batched' ? 'defineLoaders (batched)' : 'Unbatched (N+1)';
      console.log(
        `${label.padEnd(32)} ${row.backendCallsPerRequest.toFixed(1).padStart(12)} ${String(row.totalBackendCalls).padStart(13)} ${row.avgMs.toFixed(2).padStart(10)} ${row.p50Ms.toFixed(2).padStart(10)} ${row.p99Ms.toFixed(2).padStart(10)}`
      );
    }
    console.log('─'.repeat(104));
    console.log(
      `  Batch reduction: ${nplus1QueryReduction.toFixed(1)}× fewer backend calls | Latency speedup: ${nplus1LatencySpeedup.toFixed(2)}× faster`
    );

    const limitsAnalysis = measureLimitsAnalysis();

    const guards = [
      {
        name: `analyzeDocumentLimits on a 4 KB document < ${LIMITS_ANALYSIS_BUDGET_US} µs per call (VEC-51)`,
        passed: limitsAnalysis.bytes >= 4000 && limitsAnalysis.minAvgUs < LIMITS_ANALYSIS_BUDGET_US,
        detail: `${limitsAnalysis.bytes} bytes: min batch average ${limitsAnalysis.minAvgUs.toFixed(2)} µs/call`,
      },
      {
        name: 'Cached trivial GraphQL GET (compiled) overhead <= 3x REST GET baseline',
        passed: compiledGetTrivial.rps >= restGetBaseline.rps / 3,
        detail: `compiled GET=${compiledGetTrivial.rps.toFixed(0)} req/s vs REST GET=${restGetBaseline.rps.toFixed(0)} req/s (overhead=${compiledGetVsRestGetOverhead.toFixed(2)}x, limit<=3.00x)`,
      },
      {
        name: 'Cached trivial GraphQL POST (compiled) overhead <= 3x REST POST baseline',
        passed: compiledPostTrivial.rps >= restPostBaseline.rps / 3,
        detail: `compiled POST=${compiledPostTrivial.rps.toFixed(0)} req/s vs REST POST=${restPostBaseline.rps.toFixed(0)} req/s (overhead=${compiledPostVsRestPostOverhead.toFixed(2)}x, limit<=3.00x)`,
      },
      {
        name: 'Compiled plan >= plain graphql-js execute() on 500-row list payload',
        passed: compiledList500.rps >= plainList500.rps,
        detail: `compiled=${compiledList500.rps.toFixed(0)} req/s vs plain=${plainList500.rps.toFixed(0)} req/s (speedup=${compiledVsPlainListSpeedup.toFixed(2)}x)`,
      },
      {
        name: 'Zero HTTP request errors across all throughput scenarios',
        passed: allThroughputScenarios.every((s) => s.failedRequests === 0),
        detail: `failed=${allThroughputScenarios.reduce((sum, s) => sum + s.failedRequests, 0)}`,
      },
      {
        name: 'defineLoaders collapses 20-user N+1 friends into 1 batch call per request',
        passed:
          nplus1Batched.backendCallsPerRequest === 1 &&
          nplus1Unbatched.backendCallsPerRequest === NPLUS1_USER_LIMIT &&
          nplus1LatencySpeedup > 1,
        detail: `batched=${nplus1Batched.backendCallsPerRequest} call/req (${nplus1Batched.avgMs.toFixed(2)}ms) vs unbatched=${nplus1Unbatched.backendCallsPerRequest} calls/req (${nplus1Unbatched.avgMs.toFixed(2)}ms)`,
      },
    ];

    console.log(`\n${'═'.repeat(104)}`);
    console.log(' Regression Guards');
    console.log('═'.repeat(104));
    for (const guard of guards) {
      const marker = guard.passed ? 'PASS' : 'FAIL';
      console.log(`  [${marker}] ${guard.name}`);
      console.log(`         ${guard.detail}`);
    }

    const report = {
      timestamp: new Date().toISOString(),
      config: {
        durationMs: DURATION_MS,
        warmupMs: WARMUP_MS,
        workerCount,
        concurrencyPerWorker,
        totalConcurrency: workerCount * concurrencyPerWorker,
        nplus1UserLimit: NPLUS1_USER_LIMIT,
        nplus1MeasuredRequests: NPLUS1_MEASURED_REQS,
      },
      scenarios: {
        compiledGetTrivial,
        compiledPostTrivial,
        plainTrivial,
        compiledList500,
        plainList500,
        restList500,
        uncachedQuery,
        restGetBaseline,
        restPostBaseline,
      },
      nplus1: {
        batched: nplus1Batched,
        unbatched: nplus1Unbatched,
        queryReductionFactor: round3(nplus1QueryReduction),
        latencySpeedup: round3(nplus1LatencySpeedup),
      },
      limitsAnalysis: { bytes: limitsAnalysis.bytes, minAvgUs: round3(limitsAnalysis.minAvgUs) },
      comparisons: {
        compiledGetVsRestGetOverhead: round3(compiledGetVsRestGetOverhead),
        compiledPostVsRestPostOverhead: round3(compiledPostVsRestPostOverhead),
        compiledList500VsPlainSpeedup: round3(compiledVsPlainListSpeedup),
      },
      guards,
    };

    await mkdir('benchmark-results', { recursive: true });
    await Bun.write('benchmark-results/graphql.json', JSON.stringify(report, null, 2));
    console.log('\nSaved results to benchmark-results/graphql.json');

    const failedGuards = guards.filter((g) => !g.passed);
    if (failedGuards.length > 0) {
      console.error(`\n❌ ${failedGuards.length} regression guard(s) failed!`);
      process.exitCode = 1;
    } else {
      console.log('\n✅ All GraphQL benchmark regression guards passed.');
    }
  } finally {
    await app.shutdown();
  }
}

if (import.meta.main) {
  await main();
}
