/**
 * VEC-16 micro-benchmark: `VectorRouter.handle()` throughput on the JS routing path.
 *
 * Scenarios (all requests fall through Bun's native table or bypass it entirely by
 * calling `handle()` directly, so every stage of the JS path runs):
 *   a. trailing-slash static route (`/health/` registered as `/health`)
 *   b. param route without native params (`/users/:id` -> `/users/42`)
 *   c. 404 with 50 registered routes
 *
 * Not part of CI. Run on the base commit and after the change to record the delta:
 *   bun run bench/router-fallback.ts
 */
import { AuthManager } from '../src/auth/protected';
import { CacheManager } from '../src/cache/manager';
import { VectorRouter } from '../src/core/router';
import { MiddlewareManager } from '../src/middleware/manager';

interface Scenario {
  name: string;
  build: () => { router: VectorRouter; url: string };
}

const WARMUP_ITERATIONS = 20_000;
const MEASURED_ITERATIONS = 200_000;

function createRouter(): VectorRouter {
  return new VectorRouter(new MiddlewareManager(), new AuthManager(), new CacheManager());
}

const scenarios: Scenario[] = [
  {
    name: 'a. trailing-slash static route',
    build: () => {
      const router = createRouter();
      router.route({ method: 'GET', path: '/health', expose: true }, async () => 'ok');
      return { router, url: 'http://localhost/health/' };
    },
  },
  {
    name: 'b. param route, no native params',
    build: () => {
      const router = createRouter();
      router.route({ method: 'GET', path: '/users/:id', expose: true }, async () => 'ok');
      return { router, url: 'http://localhost/users/42' };
    },
  },
  {
    name: 'c. 404 with 50 registered routes',
    build: () => {
      const router = createRouter();
      for (let i = 0; i < 50; i += 1) {
        router.route({ method: 'GET', path: `/resource/${String(i)}`, expose: true }, async () => 'ok');
      }
      return { router, url: 'http://localhost/missing' };
    },
  },
];

async function runScenario(scenario: Scenario): Promise<{ opsPerSec: number; avgUs: number }> {
  const { router, url } = scenario.build();
  const request = new Request(url);

  for (let i = 0; i < WARMUP_ITERATIONS; i += 1) {
    await router.handle(request);
  }

  const start = performance.now();
  for (let i = 0; i < MEASURED_ITERATIONS; i += 1) {
    await router.handle(request);
  }
  const elapsedMs = performance.now() - start;

  return {
    opsPerSec: Math.round((MEASURED_ITERATIONS / elapsedMs) * 1000),
    avgUs: (elapsedMs * 1000) / MEASURED_ITERATIONS,
  };
}

async function main(): Promise<void> {
  console.log(
    `router-fallback benchmark (${String(MEASURED_ITERATIONS)} iterations, ${String(WARMUP_ITERATIONS)} warmup)\n`
  );
  const results: { name: string; opsPerSec: number; avgUs: number }[] = [];

  for (const scenario of scenarios) {
    const result = await runScenario(scenario);
    results.push({ name: scenario.name, ...result });
  }

  const nameWidth = Math.max(...results.map((r) => r.name.length));
  console.log('scenario'.padEnd(nameWidth), 'ops/sec'.padStart(12), 'avg µs'.padStart(10));
  for (const result of results) {
    console.log(
      result.name.padEnd(nameWidth),
      String(result.opsPerSec).padStart(12),
      result.avgUs.toFixed(2).padStart(10)
    );
  }
}

await main();
