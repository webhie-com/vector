import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface ExplainAccessCounts {
  byName: number;
  tested: number;
  free: number;
  testedSlotOnly: number;
  provenWithoutAnyTest: number;
  needNoFix: number;
}

export interface ExplainCallCounts {
  unknown: number;
  guarded: number;
  proven: number;
}

export interface ExplainSummary {
  accesses: ExplainAccessCounts;
  dependencyAccesses: ExplainAccessCounts;
  calls: ExplainCallCounts;
  causes: number;
}

export interface ExplainCause {
  rank: number;
  level: string;
  runs: string;
  reason: string;
  why: string;
  file: string;
  line: number;
  column: number;
  inDependency: boolean;
  message: string;
  source?: string;
  fix?: string;
}

export interface ExplainJsonReport {
  summary: ExplainSummary | null;
  causes: ExplainCause[];
}

export interface GuardEntry {
  aot: string;
  file: string;
  line: number;
  col: number;
  function: string;
  failure: 'rejoins' | 'leaves' | string;
  copies: number;
  type: string;
}

export interface GuardsJsonReport {
  guards: GuardEntry[];
  frameworkGuards: GuardEntry[];
  frameworkRejoins: number;
  frameworkLeaves: number;
}

export interface GuardsTextSummary {
  totalGuards: number;
  noGuardsMessage: boolean;
}

export interface TypeMismatchEntry {
  raw: string;
  id?: string;
  kind?: string;
  file: string;
  line?: number;
  column?: number;
  fn?: string;
  expected?: string;
  actual?: string;
  fromFile?: string;
}

export interface AotHygieneThresholds {
  /** Max `changed-shape` / `mutation` causes inside Vector's `dist/*.aot.ts`. */
  maxFrameworkChangedShapeCauses: number;
  /** Max `exposed-object` / `passed-to-untyped-code` causes inside Vector's `dist/*.aot.ts`. */
  maxFrameworkExposedObjectCauses: number;
  /** Max function-wide `"leaves"` guards inside Vector's `dist/*.aot.ts`. */
  maxFrameworkLeavingGuards: number;
  /** Max runtime `[aot] type-mismatch` entries originating inside Vector's framework code. */
  maxFrameworkTypeMismatches: number;
}

export interface AotHygieneMetrics {
  totalExplainCauses: number;
  frameworkExplainCauses: number;
  frameworkChangedShapeCauses: number;
  frameworkExposedObjectCauses: number;
  totalGuards: number;
  frameworkGuards: number;
  frameworkRejoiningGuards: number;
  frameworkLeavingGuards: number;
  totalRuntimeTypeMismatches: number;
  frameworkRuntimeTypeMismatches: number;
  explainSummary: ExplainSummary | null;
}

export interface AotHygieneEvaluation {
  ok: boolean;
  metrics: AotHygieneMetrics;
  violations: string[];
}

export interface AotCheckCliOptions {
  build: boolean;
  reportPath?: string;
  runAotTests: boolean;
  requireTypeMismatchLog: boolean;
}

export interface AotCheckReport {
  bunVersion: string;
  bunRevision: string;
  typeMismatchLogMode: 'enabled' | 'unsupported-by-bun';
  aotExportResolved: boolean;
  resolvedVectorInputs: string[];
  guardsTextSummary: GuardsTextSummary;
  evaluation: AotHygieneEvaluation;
  frameworkTypeMismatches: TypeMismatchEntry[];
  aotUnitTests: {
    ran: boolean;
    suites: readonly string[];
    exitCode: number | null;
  };
}

/**
 * Baseline regression thresholds for Vector's packed `dist/static.aot.ts`
 * under the standard VEC-69 fixture (measured on Bun 1.5.0-canary.1:
 * 26 `changed-shape`, 8 `exposed-object`, 19 `"leaves"` guards, 0 runtime
 * type mismatches). Small headroom absorbs minor compiler heuristics changes
 * while still catching real regressions.
 */
export const DEFAULT_AOT_THRESHOLDS: Readonly<AotHygieneThresholds> = {
  maxFrameworkChangedShapeCauses: 30,
  maxFrameworkExposedObjectCauses: 12,
  maxFrameworkLeavingGuards: 25,
  maxFrameworkTypeMismatches: 0,
};

/**
 * Unit test suites that have zero dynamic disk imports (`RouteScanner` /
 * `ConfigLoader` temp files) and run cleanly under `bun test --aot`.
 */
export const AOT_CLEAN_UNIT_TEST_SUITES: readonly string[] = [
  'tests/unit/auth',
  'tests/unit/cache',
  'tests/unit/middleware',
  'tests/unit/openapi',
];

const SPAWN_TIMEOUT_MS = 120_000;
const SERVER_START_TIMEOUT_MS = 15_000;
const SERVER_SHUTDOWN_GRACE_MS = 3_000;

const CHANGED_SHAPE_REASONS = new Set(['changed-shape', 'mutation']);
const EXPOSED_OBJECT_REASONS = new Set(['exposed-object', 'passed-to-untyped-code']);

const GUARDS_COUNT_RE = /([\d,]+)\s+type guards?\s+can fail at run time/i;
const NO_GUARDS_RE = /No type guard can fail at run time/i;
const STRUCTURED_MISMATCH_RE =
  /\[aot\]\s+type-mismatch\s+(\S+)\s+(\S+)\s+(\S+?):(\d+):(\d+)(?:\s+\(([^)]*)\))?:\s*expected\s+(.+?),\s*got\s+([^;]+)(?:;.*?from\s+(\S+?)(?::\d+(?::\d+)?)?(?:\s|$))?/i;
const FALLBACK_MISMATCH_RE = /\[aot\]\s+type-mismatch\b/i;

function normalizePath(filePath: string): string {
  let normalized = filePath.trim().replace(/\\/g, '/');
  if (normalized.startsWith('file://')) {
    normalized = normalized.slice('file://'.length);
    if (/^\/[A-Za-z]:\//.test(normalized)) {
      normalized = normalized.slice(1);
    }
  }
  return normalized;
}

function normalizeSpawnExitCode(proc: { success: boolean; exitCode: number | null }): number {
  return proc.success && proc.exitCode === 0 ? 0 : (proc.exitCode ?? -1);
}

function formatSpawnFailure(
  label: string,
  proc: { exitCode: number | null; signalCode?: string | number | null }
): string {
  const signalSuffix =
    proc.signalCode !== null && proc.signalCode !== undefined ? `, signal ${String(proc.signalCode)}` : '';
  return `${label} failed (exit ${String(proc.exitCode)}${signalSuffix})`;
}

/**
 * Returns `true` when `filePath` points into Vector's published package
 * (`vector-framework/dist/...` or `node_modules/vector-framework/...`), and
 * `false` for user app code or third-party dependencies like `zod`/`valibot`.
 */
export function isVectorFrameworkPath(filePath: string): boolean {
  const normalized = normalizePath(filePath).trim();
  if (normalized.length === 0) {
    return false;
  }
  return (
    /(?:^|\/)node_modules\/vector-framework\//.test(normalized) ||
    /(?:^|\/)vector-framework\/dist\//.test(normalized) ||
    /^dist\/.+\.aot\.ts$/.test(normalized)
  );
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function parseAccessCounts(raw: unknown): ExplainAccessCounts {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    byName: asNumber(obj.byName),
    tested: asNumber(obj.tested),
    free: asNumber(obj.free),
    testedSlotOnly: asNumber(obj.testedSlotOnly),
    provenWithoutAnyTest: asNumber(obj.provenWithoutAnyTest),
    needNoFix: asNumber(obj.needNoFix),
  };
}

function parseCallCounts(raw: unknown): ExplainCallCounts {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    unknown: asNumber(obj.unknown),
    guarded: asNumber(obj.guarded),
    proven: asNumber(obj.proven),
  };
}

/**
 * Parses NDJSON output from `bun check --aot --explain=json` or
 * `bun compile --explain=json`, ignoring non-JSON progress/header lines.
 */
export function parseExplainJson(output: string): ExplainJsonReport {
  let summary: ExplainSummary | null = null;
  const causes: ExplainCause[] = [];

  for (const rawLine of output.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (typeof parsed !== 'object' || parsed === null) {
      continue;
    }

    const record = parsed as Record<string, unknown>;
    if (
      typeof record.accesses === 'object' &&
      record.accesses !== null &&
      typeof record.calls === 'object' &&
      record.calls !== null
    ) {
      summary = {
        accesses: parseAccessCounts(record.accesses),
        dependencyAccesses: parseAccessCounts(record.dependencyAccesses),
        calls: parseCallCounts(record.calls),
        causes: asNumber(record.causes),
      };
      continue;
    }

    if (typeof record.rank === 'number' || (typeof record.reason === 'string' && typeof record.file === 'string')) {
      causes.push({
        rank: asNumber(record.rank),
        level: asString(record.level),
        runs: asString(record.runs),
        reason: asString(record.reason),
        why: asString(record.why),
        file: asString(record.file),
        line: asNumber(record.line),
        column: asNumber(record.column),
        inDependency: record.inDependency === true,
        message: asString(record.message),
        source: typeof record.source === 'string' ? record.source : undefined,
        fix: typeof record.fix === 'string' ? record.fix : undefined,
      });
    }
  }

  return { summary, causes };
}

/**
 * Parses NDJSON output from `bun compile --explain=guards-json`.
 */
export function parseGuardsJson(output: string): GuardsJsonReport {
  const guards: GuardEntry[] = [];

  for (const rawLine of output.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (typeof parsed !== 'object' || parsed === null) {
      continue;
    }

    const record = parsed as Record<string, unknown>;
    if (record.aot !== 'type-check') {
      continue;
    }

    guards.push({
      aot: asString(record.aot),
      file: asString(record.file),
      line: asNumber(record.line),
      col: asNumber(record.col),
      function: asString(record.function),
      failure: asString(record.failure),
      copies: asNumber(record.copies, 1),
      type: asString(record.type),
    });
  }

  const frameworkGuards = guards.filter((entry) => isVectorFrameworkPath(entry.file));
  let frameworkRejoins = 0;
  let frameworkLeaves = 0;
  for (const entry of frameworkGuards) {
    if (entry.failure === 'leaves') {
      frameworkLeaves += 1;
    } else {
      frameworkRejoins += 1;
    }
  }

  return {
    guards,
    frameworkGuards,
    frameworkRejoins,
    frameworkLeaves,
  };
}

/**
 * Parses the summary line emitted by `bun check --aot --explain=guards`.
 */
export function parseGuardsTextSummary(output: string): GuardsTextSummary {
  if (NO_GUARDS_RE.test(output)) {
    return { totalGuards: 0, noGuardsMessage: true };
  }

  const match = GUARDS_COUNT_RE.exec(output);
  if (match?.[1]) {
    const parsedCount = Number(match[1].replace(/,/g, ''));
    return {
      totalGuards: Number.isFinite(parsedCount) ? parsedCount : 0,
      noGuardsMessage: false,
    };
  }

  return { totalGuards: 0, noGuardsMessage: false };
}

/**
 * Parses runtime `[aot] type-mismatch ...` log lines emitted when a compiled
 * binary runs with `--aot-log-type-mismatches` enabled.
 */
export function parseTypeMismatchLogs(output: string): TypeMismatchEntry[] {
  const entries: TypeMismatchEntry[] = [];

  for (const rawLine of output.split('\n')) {
    const trimmed = rawLine.trim();
    if (!FALLBACK_MISMATCH_RE.test(trimmed)) {
      continue;
    }

    const match = STRUCTURED_MISMATCH_RE.exec(trimmed);
    if (match) {
      entries.push({
        raw: trimmed,
        id: match[1],
        kind: match[2],
        file: match[3] ?? '',
        line: Number(match[4]),
        column: Number(match[5]),
        fn: match[6] || undefined,
        expected: match[7]?.trim(),
        actual: match[8]?.trim(),
        fromFile: match[9] || undefined,
      });
      continue;
    }

    const fallbackFileMatch = /(\S+?\.[cm]?[jt]sx?):\d+:\d+/.exec(trimmed);
    entries.push({
      raw: trimmed,
      file: fallbackFileMatch?.[1] ?? '',
    });
  }

  return entries;
}

/**
 * Returns type-mismatch entries whose failing guard site lies inside Vector's
 * own framework modules (excluding user code and third-party validators).
 */
export function filterFrameworkMismatches(entries: readonly TypeMismatchEntry[]): TypeMismatchEntry[] {
  return entries.filter((entry) => isVectorFrameworkPath(entry.file));
}

/**
 * Evaluates all AOT hygiene gates against parsed compiler & runtime reports.
 */
export function evaluateAotHygiene(params: {
  checkExitCode: number;
  compileExitCode: number;
  aotExportResolved: boolean;
  explainReport: ExplainJsonReport;
  guardsReport: GuardsJsonReport;
  runtimeTypeMismatches: readonly TypeMismatchEntry[];
  thresholds?: Partial<AotHygieneThresholds>;
}): AotHygieneEvaluation {
  const thresholds: AotHygieneThresholds = {
    ...DEFAULT_AOT_THRESHOLDS,
    ...params.thresholds,
  };

  const frameworkCauses = params.explainReport.causes.filter((cause) => isVectorFrameworkPath(cause.file));
  const frameworkChangedShapeCauses = frameworkCauses.filter(
    (cause) => CHANGED_SHAPE_REASONS.has(cause.why) || CHANGED_SHAPE_REASONS.has(cause.reason)
  ).length;
  const frameworkExposedObjectCauses = frameworkCauses.filter(
    (cause) => EXPOSED_OBJECT_REASONS.has(cause.why) || EXPOSED_OBJECT_REASONS.has(cause.reason)
  ).length;

  const frameworkMismatches = filterFrameworkMismatches(params.runtimeTypeMismatches);

  const metrics: AotHygieneMetrics = {
    totalExplainCauses: params.explainReport.causes.length,
    frameworkExplainCauses: frameworkCauses.length,
    frameworkChangedShapeCauses,
    frameworkExposedObjectCauses,
    totalGuards: params.guardsReport.guards.length,
    frameworkGuards: params.guardsReport.frameworkGuards.length,
    frameworkRejoiningGuards: params.guardsReport.frameworkRejoins,
    frameworkLeavingGuards: params.guardsReport.frameworkLeaves,
    totalRuntimeTypeMismatches: params.runtimeTypeMismatches.length,
    frameworkRuntimeTypeMismatches: frameworkMismatches.length,
    explainSummary: params.explainReport.summary,
  };

  const violations: string[] = [];

  if (params.checkExitCode !== 0) {
    violations.push(`bun check --aot failed with exit code ${String(params.checkExitCode)}`);
  }
  if (params.compileExitCode !== 0) {
    violations.push(`bun compile failed with exit code ${String(params.compileExitCode)}`);
  }
  if (params.explainReport.summary === null && params.explainReport.causes.length === 0) {
    violations.push('bun check --aot --explain=json produced empty or unparseable JSON output');
  }
  if (!params.aotExportResolved) {
    violations.push('bun compile metafile did not resolve vector-framework/dist/static.aot.ts via "aot" export');
  }
  if (frameworkChangedShapeCauses > thresholds.maxFrameworkChangedShapeCauses) {
    violations.push(
      `Vector changed-shape/mutation causes regressed: ${String(frameworkChangedShapeCauses)} > ${String(thresholds.maxFrameworkChangedShapeCauses)}`
    );
  }
  if (frameworkExposedObjectCauses > thresholds.maxFrameworkExposedObjectCauses) {
    violations.push(
      `Vector exposed-object/passed-to-untyped-code causes regressed: ${String(frameworkExposedObjectCauses)} > ${String(thresholds.maxFrameworkExposedObjectCauses)}`
    );
  }
  if (params.guardsReport.frameworkLeaves > thresholds.maxFrameworkLeavingGuards) {
    violations.push(
      `Vector function-leaving guards regressed: ${String(params.guardsReport.frameworkLeaves)} > ${String(thresholds.maxFrameworkLeavingGuards)}`
    );
  }
  if (frameworkMismatches.length > thresholds.maxFrameworkTypeMismatches) {
    violations.push(
      `Vector runtime type mismatches exceeded threshold: ${String(frameworkMismatches.length)} > ${String(thresholds.maxFrameworkTypeMismatches)}`
    );
  }

  return {
    ok: violations.length === 0,
    metrics,
    violations,
  };
}

export function parseCliArgs(argv: readonly string[]): AotCheckCliOptions {
  const options: AotCheckCliOptions = {
    build: false,
    runAotTests: false,
    requireTypeMismatchLog: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--build') {
      options.build = true;
      continue;
    }
    if (token === '--run-aot-tests') {
      options.runAotTests = true;
      continue;
    }
    if (token === '--require-type-mismatch-log') {
      options.requireTypeMismatchLog = true;
      continue;
    }
    if (token === '--report') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Option --report requires a file path');
      }
      options.reportPath = next;
      i += 1;
      continue;
    }
    if (token.startsWith('--report=')) {
      const value = token.slice('--report='.length);
      if (value.length === 0) {
        throw new Error('Option --report requires a non-empty file path');
      }
      options.reportPath = value;
      continue;
    }
    throw new Error(`Unknown option: ${token}`);
  }

  return options;
}

const FIXTURE_APP_SOURCE = `import * as v from 'valibot';
import { z } from 'zod';
import { APIError, route, startVector } from 'vector-framework/static';
import type { VectorConfigSchema, VectorTypes } from 'vector-framework/static';

z.config({ jitless: true });

interface AppAuth {
  userId: string;
  role: string;
}

interface AppState {
  requestId?: string;
  startedAt?: number;
}

interface AppTypes extends VectorTypes {
  auth: AppAuth;
  state: AppState;
}

const healthRoute = route<AppTypes>({ method: 'GET', path: '/health' }, (ctx) => ({
  status: 'ok',
  requestId: ctx.state.requestId ?? '',
}));

const userRoute = route<AppTypes>({ method: 'GET', path: '/users/:id' }, (ctx) => ({
  id: ctx.params.id ?? '',
  requestId: ctx.state.requestId ?? '',
}));

const CreateItemSchema = {
  input: v.object({
    body: v.object({
      name: v.pipe(v.string(), v.minLength(1)),
      quantity: v.pipe(v.number(), v.integer(), v.minValue(1)),
    }),
  }),
};

const createItemRoute = route<AppTypes, typeof CreateItemSchema>(
  { method: 'POST', path: '/items', schema: CreateItemSchema },
  (ctx) => ({
    created: true,
    name: ctx.validatedInput.body.name,
    quantity: ctx.validatedInput.body.quantity,
    requestId: ctx.state.requestId ?? '',
  })
);

const ZodEchoSchema = {
  input: z.object({
    body: z.object({
      label: z.string().min(1),
    }),
  }),
};

const zodEchoRoute = route<AppTypes, typeof ZodEchoSchema>(
  { method: 'POST', path: '/echo', schema: ZodEchoSchema },
  (ctx) => ({
    label: ctx.validatedInput.body.label,
    requestId: ctx.state.requestId ?? '',
  })
);

const meRoute = route<AppTypes>({ method: 'GET', path: '/me', auth: true }, (ctx) => {
  const user = ctx.authUser;
  if (!user || user === true) {
    throw APIError.unauthorized('Missing user');
  }
  return {
    userId: user.userId,
    role: user.role,
    requestId: ctx.state.requestId ?? '',
  };
});

const config: VectorConfigSchema<AppTypes> = {
  hostname: '127.0.0.1',
  port: 0,
  before: [
    (ctx) => {
      ctx.state.requestId = ctx.request.headers.get('x-request-id') ?? 'req-default';
      ctx.state.startedAt = Date.now();
    },
  ],
  after: [
    (response, ctx) => {
      if (ctx.state.requestId) {
        response.headers.set('x-request-id', ctx.state.requestId);
      }
      return response;
    },
  ],
  auth: (ctx) => {
    const token = ctx.request.headers.get('authorization');
    if (token !== 'Bearer secret-token') {
      throw APIError.unauthorized('Invalid token');
    }
    return { userId: 'u-1', role: 'admin' };
  },
};

const app = await startVector<AppTypes>({
  config,
  routes: [healthRoute, userRoute, createItemRoute, zodEchoRoute, meRoute],
});

console.log('LISTENING:' + String(app.config.port));
process.on('SIGTERM', async () => {
  await app.stop();
  process.exit(0);
});
`;

function supportsTypeMismatchLogFlag(bunExecPath: string): boolean {
  for (const subcommand of ['compile', 'build'] as const) {
    const help = Bun.spawnSync([bunExecPath, subcommand, '--help'], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15_000,
    });
    const combined = `${help.stdout.toString()}\n${help.stderr.toString()}`;
    if (combined.includes('--aot-log-type-mismatches')) {
      return true;
    }
  }
  return false;
}

function assertCondition(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`[check:aot] Fixture assertion failed: ${message}`);
  }
}

async function drainStreamToBuffer(stream: ReadableStream<Uint8Array>, chunks: string[]): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const result = await reader.read();
      if (result.value) {
        chunks.push(decoder.decode(result.value, { stream: true }));
      }
      if (result.done) {
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function waitForListeningPort(
  proc: ReturnType<typeof Bun.spawn>,
  stdoutChunks: string[],
  stderrChunks: string[],
  drainPromises: Promise<unknown>,
  timeoutMs = SERVER_START_TIMEOUT_MS
): Promise<number> {
  let exitedCode: number | null = null;
  let hasExited = false;
  void proc.exited.then((code) => {
    exitedCode = code;
    hasExited = true;
  });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const combined = stdoutChunks.join('');
    const match = /LISTENING:(\d+)/.exec(combined);
    if (match?.[1]) {
      return Number(match[1]);
    }
    if (hasExited) {
      await drainPromises;
      const postExitMatch = /LISTENING:(\d+)/.exec(stdoutChunks.join(''));
      if (postExitMatch?.[1]) {
        return Number(postExitMatch[1]);
      }
      throw new Error(
        `[check:aot] Compiled fixture binary exited before listening (exit ${String(exitedCode)}, signal ${String(proc.signalCode)}).\nSTDOUT:\n${stdoutChunks.join('')}\nSTDERR:\n${stderrChunks.join('')}`
      );
    }
    await Bun.sleep(25);
  }
  throw new Error(
    `[check:aot] Timed out waiting for compiled fixture binary to listen.\nSTDOUT:\n${stdoutChunks.join('')}\nSTDERR:\n${stderrChunks.join('')}`
  );
}

async function exerciseCompiledFixture(
  binaryPath: string,
  isolatedRunDir: string
): Promise<{ stdout: string; stderr: string }> {
  const copiedBinary = join(isolatedRunDir, process.platform === 'win32' ? 'aot-fixture.exe' : 'aot-fixture');
  await Bun.write(copiedBinary, Bun.file(binaryPath));
  await chmod(copiedBinary, 0o755);

  const proc = Bun.spawn([copiedBinary], {
    cwd: isolatedRunDir,
    env: { ...process.env, NODE_ENV: 'production' },
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdoutDrain = drainStreamToBuffer(proc.stdout as ReadableStream<Uint8Array>, stdoutChunks);
  const stderrDrain = drainStreamToBuffer(proc.stderr as ReadableStream<Uint8Array>, stderrChunks);
  const allDrained = Promise.all([stdoutDrain, stderrDrain]);

  try {
    const port = await waitForListeningPort(proc, stdoutChunks, stderrChunks, allDrained);
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    // 1. Static route + ctx.state middleware propagation
    const healthRes = await fetch(`${baseUrl}/health`, {
      headers: { 'x-request-id': 'req-health' },
    });
    assertCondition(healthRes.status === 200, `GET /health expected 200, got ${String(healthRes.status)}`);
    assertCondition(
      healthRes.headers.get('x-request-id') === 'req-health',
      `GET /health x-request-id header mismatch: ${String(healthRes.headers.get('x-request-id'))}`
    );
    const healthBody = (await healthRes.json()) as { status?: string; requestId?: string };
    assertCondition(
      healthBody.status === 'ok' && healthBody.requestId === 'req-health',
      `GET /health body mismatch: ${JSON.stringify(healthBody)}`
    );

    // 2. Parameterized route
    const userRes = await fetch(`${baseUrl}/users/42`, {
      headers: { 'x-request-id': 'req-user' },
    });
    assertCondition(userRes.status === 200, `GET /users/42 expected 200, got ${String(userRes.status)}`);
    assertCondition(
      userRes.headers.get('x-request-id') === 'req-user',
      `GET /users/42 x-request-id header mismatch: ${String(userRes.headers.get('x-request-id'))}`
    );
    const userBody = (await userRes.json()) as { id?: string; requestId?: string };
    assertCondition(
      userBody.id === '42' && userBody.requestId === 'req-user',
      `GET /users/42 body mismatch: ${JSON.stringify(userBody)}`
    );

    // 3. Validated POST route (Valibot Standard Schema) — valid + invalid
    const validItemRes = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'req-item' },
      body: JSON.stringify({ name: 'widget', quantity: 3 }),
    });
    assertCondition(validItemRes.status === 200, `POST /items valid expected 200, got ${String(validItemRes.status)}`);
    const validItemBody = (await validItemRes.json()) as {
      created?: boolean;
      name?: string;
      quantity?: number;
      requestId?: string;
    };
    assertCondition(
      validItemBody.created === true &&
        validItemBody.name === 'widget' &&
        validItemBody.quantity === 3 &&
        validItemBody.requestId === 'req-item',
      `POST /items valid body mismatch: ${JSON.stringify(validItemBody)}`
    );

    const invalidItemRes = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'req-item-bad' },
      body: JSON.stringify({ name: '', quantity: 0 }),
    });
    assertCondition(
      invalidItemRes.status === 422,
      `POST /items invalid expected 422, got ${String(invalidItemRes.status)}`
    );
    const invalidItemBody = (await invalidItemRes.json()) as { error?: boolean; source?: string };
    assertCondition(
      invalidItemBody.error === true && invalidItemBody.source === 'validation',
      `POST /items invalid body mismatch: ${JSON.stringify(invalidItemBody)}`
    );

    // 4. Validated POST route (Zod v4 with jitless: true) — valid + invalid
    const validEchoRes = await fetch(`${baseUrl}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'req-echo' },
      body: JSON.stringify({ label: 'jitless-zod' }),
    });
    assertCondition(validEchoRes.status === 200, `POST /echo valid expected 200, got ${String(validEchoRes.status)}`);
    const validEchoBody = (await validEchoRes.json()) as { label?: string; requestId?: string };
    assertCondition(
      validEchoBody.label === 'jitless-zod' && validEchoBody.requestId === 'req-echo',
      `POST /echo valid body mismatch: ${JSON.stringify(validEchoBody)}`
    );

    const invalidEchoRes = await fetch(`${baseUrl}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: '' }),
    });
    assertCondition(
      invalidEchoRes.status === 422,
      `POST /echo invalid expected 422, got ${String(invalidEchoRes.status)}`
    );

    // 5. Authenticated route — 401 without token, 200 with valid Bearer token
    const unauthRes = await fetch(`${baseUrl}/me`);
    assertCondition(unauthRes.status === 401, `GET /me unauthenticated expected 401, got ${String(unauthRes.status)}`);

    const authRes = await fetch(`${baseUrl}/me`, {
      headers: {
        authorization: 'Bearer secret-token',
        'x-request-id': 'req-me',
      },
    });
    assertCondition(authRes.status === 200, `GET /me authenticated expected 200, got ${String(authRes.status)}`);
    assertCondition(
      authRes.headers.get('x-request-id') === 'req-me',
      `GET /me x-request-id header mismatch: ${String(authRes.headers.get('x-request-id'))}`
    );
    const authBody = (await authRes.json()) as { userId?: string; role?: string; requestId?: string };
    assertCondition(
      authBody.userId === 'u-1' && authBody.role === 'admin' && authBody.requestId === 'req-me',
      `GET /me body mismatch: ${JSON.stringify(authBody)}`
    );
  } finally {
    proc.kill('SIGTERM');
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const exitedInTime = await Promise.race([
      proc.exited.then(() => true),
      new Promise<boolean>((resolveTimeout) => {
        killTimer = setTimeout(() => resolveTimeout(false), SERVER_SHUTDOWN_GRACE_MS);
      }),
    ]);
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
    }
    if (!exitedInTime) {
      proc.kill('SIGKILL');
      await proc.exited;
    }
    await allDrained;
  }

  return {
    stdout: stdoutChunks.join(''),
    stderr: stderrChunks.join(''),
  };
}

export async function runAotCheck(options: AotCheckCliOptions, repoRoot = resolve('.')): Promise<AotCheckReport> {
  const bunExecPath = process.execPath;

  if (options.build) {
    console.log('[check:aot] Running bun run build:lib...');
    const build = Bun.spawnSync([bunExecPath, 'run', 'build:lib'], {
      cwd: repoRoot,
      stdout: 'inherit',
      stderr: 'inherit',
      timeout: SPAWN_TIMEOUT_MS,
    });
    if (!build.success || build.exitCode !== 0) {
      throw new Error(`[check:aot] ${formatSpawnFailure('bun run build:lib', build)}`);
    }
  }

  if (!existsSync(join(repoRoot, 'dist', 'static.aot.ts'))) {
    throw new Error('[check:aot] dist/static.aot.ts not found. Run `bun run build:lib` first (or pass `--build`).');
  }

  const tempRoot = await mkdtemp(join(tmpdir(), 'vec-check-aot-'));

  try {
    const packDir = join(tempRoot, 'pack');
    const fixtureRoot = join(tempRoot, 'fixture');
    const isolatedRunDir = join(tempRoot, 'isolated-run');
    const nodeModules = join(fixtureRoot, 'node_modules');
    const vectorPkgDir = join(nodeModules, 'vector-framework');

    await mkdir(packDir, { recursive: true });
    await mkdir(vectorPkgDir, { recursive: true });
    await mkdir(isolatedRunDir, { recursive: true });

    // 1. Pack vector-framework with `bun pm pack` (no npm dependency) and extract into isolated fixture.
    const pack = Bun.spawnSync([bunExecPath, 'pm', 'pack', '--destination', packDir], {
      cwd: repoRoot,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: SPAWN_TIMEOUT_MS,
    });
    if (!pack.success || pack.exitCode !== 0) {
      throw new Error(`[check:aot] ${formatSpawnFailure('bun pm pack', pack)}:\n${pack.stderr.toString()}`);
    }

    const tarballs = (await readdir(packDir)).filter((name) => name.endsWith('.tgz'));
    const tarballName = tarballs[0];
    if (!tarballName) {
      throw new Error(`[check:aot] bun pm pack produced no tarball in ${packDir}`);
    }

    const extract = Bun.spawnSync(
      ['tar', '-xzf', join(packDir, tarballName), '--strip-components=1', '-C', vectorPkgDir],
      {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: SPAWN_TIMEOUT_MS,
      }
    );
    if (!extract.success || extract.exitCode !== 0) {
      throw new Error(`[check:aot] ${formatSpawnFailure('tar extraction', extract)}:\n${extract.stderr.toString()}`);
    }

    // Offline devDependencies symlinked from repo node_modules.
    for (const dep of ['@types/bun', 'bun-types', 'valibot', 'zod']) {
      const source = join(repoRoot, 'node_modules', dep);
      if (!existsSync(source)) {
        continue;
      }
      const dest = join(nodeModules, dep);
      await mkdir(dirname(dest), { recursive: true });
      await symlink(source, dest);
    }

    await writeFile(
      join(fixtureRoot, 'package.json'),
      JSON.stringify({ name: 'vector-aot-hygiene-fixture', type: 'module', private: true }, null, 2)
    );
    await writeFile(
      join(fixtureRoot, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            lib: ['ES2022'],
            moduleResolution: 'bundler',
            strict: true,
            noUncheckedIndexedAccess: true,
            types: ['bun'],
          },
        },
        null,
        2
      )
    );

    const appFile = join(fixtureRoot, 'app.ts');
    await writeFile(appFile, FIXTURE_APP_SOURCE, 'utf8');

    // 2. Run `bun check --aot --explain=guards`
    console.log('[check:aot] Running bun check --aot --explain=guards...');
    const checkGuards = Bun.spawnSync([bunExecPath, 'check', '--aot', '--explain=guards', appFile], {
      cwd: fixtureRoot,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: SPAWN_TIMEOUT_MS,
    });
    const checkGuardsCombined = `${checkGuards.stdout.toString()}\n${checkGuards.stderr.toString()}`;
    const guardsTextSummary = parseGuardsTextSummary(checkGuardsCombined);
    const checkGuardsExitCode = normalizeSpawnExitCode(checkGuards);
    if (checkGuardsExitCode !== 0) {
      console.error(`[check:aot] ${formatSpawnFailure('bun check --aot --explain=guards', checkGuards)}`);
      console.error(checkGuardsCombined);
    }

    // 3. Run `bun check --aot --explain=json` for structured slow-path analysis
    console.log('[check:aot] Running bun check --aot --explain=json...');
    const checkJson = Bun.spawnSync([bunExecPath, 'check', '--aot', '--explain=json', appFile], {
      cwd: fixtureRoot,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: SPAWN_TIMEOUT_MS,
    });
    const checkJsonExitCode = normalizeSpawnExitCode(checkJson);
    if (checkJsonExitCode !== 0) {
      console.error(`[check:aot] ${formatSpawnFailure('bun check --aot --explain=json', checkJson)}`);
      console.error(`${checkJson.stdout.toString()}\n${checkJson.stderr.toString()}`);
    }
    const explainReport = parseExplainJson(checkJson.stdout.toString());

    // 4. Probe `--aot-log-type-mismatches` support on the active Bun binary
    const mismatchFlagSupported = supportsTypeMismatchLogFlag(bunExecPath);
    if (options.requireTypeMismatchLog && !mismatchFlagSupported) {
      throw new Error(
        `[check:aot] --require-type-mismatch-log was set, but Bun ${Bun.version} (${Bun.revision}) does not support --aot-log-type-mismatches.`
      );
    }

    // 5. Compile standalone binary with `bun compile --explain` + `--metafile` (+ `--aot-log-type-mismatches` when supported)
    const binaryOut = join(fixtureRoot, process.platform === 'win32' ? 'fixture.exe' : 'fixture');
    const metafilePath = join(fixtureRoot, 'meta.json');
    const compileArgs = [
      bunExecPath,
      'compile',
      '--explain',
      `--metafile=${metafilePath}`,
      '--outfile',
      binaryOut,
      ...(mismatchFlagSupported ? ['--aot-log-type-mismatches'] : []),
      appFile,
    ];
    console.log(
      `[check:aot] Running bun compile --explain${mismatchFlagSupported ? ' --aot-log-type-mismatches' : ''}...`
    );
    const compileProc = Bun.spawnSync(compileArgs, {
      cwd: fixtureRoot,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: SPAWN_TIMEOUT_MS,
    });
    const compileProcExitCode = normalizeSpawnExitCode(compileProc);
    if (compileProcExitCode !== 0) {
      console.error(`[check:aot] ${formatSpawnFailure('bun compile --explain', compileProc)}`);
      console.error(`${compileProc.stdout.toString()}\n${compileProc.stderr.toString()}`);
    }

    let resolvedVectorInputs: string[] = [];
    let aotExportResolved = false;
    if (existsSync(metafilePath)) {
      const meta = (await Bun.file(metafilePath).json()) as { inputs?: Record<string, unknown> };
      const allInputs = Object.keys(meta.inputs ?? {});
      resolvedVectorInputs = allInputs.filter((inputPath) => isVectorFrameworkPath(inputPath));
      const normalizedVectorInputs = resolvedVectorInputs.map((inputPath) => normalizePath(inputPath));
      aotExportResolved =
        normalizedVectorInputs.some((p) => p.endsWith('vector-framework/dist/static.aot.ts')) &&
        !normalizedVectorInputs.some(
          (p) => p.endsWith('vector-framework/dist/static.js') || p.endsWith('vector-framework/dist/static.cjs')
        );
    }

    // 6. Collect structured guard counts via `bun compile --explain=guards-json`
    console.log('[check:aot] Running bun compile --explain=guards-json...');
    const guardsBinaryOut = join(fixtureRoot, process.platform === 'win32' ? 'fixture-guards.exe' : 'fixture-guards');
    const guardsJsonProc = Bun.spawnSync(
      [bunExecPath, 'compile', '--explain=guards-json', '--outfile', guardsBinaryOut, appFile],
      {
        cwd: fixtureRoot,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: SPAWN_TIMEOUT_MS,
      }
    );
    const guardsJsonExitCode = normalizeSpawnExitCode(guardsJsonProc);
    if (guardsJsonExitCode !== 0) {
      console.error(`[check:aot] ${formatSpawnFailure('bun compile --explain=guards-json', guardsJsonProc)}`);
      console.error(`${guardsJsonProc.stdout.toString()}\n${guardsJsonProc.stderr.toString()}`);
    }
    const guardsReport = parseGuardsJson(guardsJsonProc.stdout.toString());

    // 7. Boot compiled binary in isolated empty directory and exercise all fixture routes
    let runtimeTypeMismatches: TypeMismatchEntry[] = [];
    if (compileProcExitCode === 0 && existsSync(binaryOut)) {
      console.log('[check:aot] Booting compiled binary and exercising all fixture routes...');
      const runOutput = await exerciseCompiledFixture(binaryOut, isolatedRunDir);
      runtimeTypeMismatches = parseTypeMismatchLogs(`${runOutput.stdout}\n${runOutput.stderr}`);
    }

    // 8. Optionally run AOT-clean unit test suites under `bun test --aot`
    let aotUnitTestsExitCode: number | null = null;
    let aotUnitTestsFailure: string | null = null;
    if (options.runAotTests) {
      console.log(`[check:aot] Running bun test --aot on ${AOT_CLEAN_UNIT_TEST_SUITES.join(', ')}...`);
      const aotTests = Bun.spawnSync([bunExecPath, 'test', '--aot', ...AOT_CLEAN_UNIT_TEST_SUITES], {
        cwd: repoRoot,
        stdout: 'inherit',
        stderr: 'inherit',
        timeout: SPAWN_TIMEOUT_MS,
      });
      aotUnitTestsExitCode = normalizeSpawnExitCode(aotTests);
      if (!aotTests.success || aotTests.exitCode !== 0) {
        aotUnitTestsFailure = formatSpawnFailure('bun test --aot', aotTests);
      }
    }

    const evaluation = evaluateAotHygiene({
      checkExitCode: checkGuardsExitCode !== 0 ? checkGuardsExitCode : checkJsonExitCode,
      compileExitCode: compileProcExitCode !== 0 ? compileProcExitCode : guardsJsonExitCode,
      aotExportResolved,
      explainReport,
      guardsReport,
      runtimeTypeMismatches,
    });

    if (aotUnitTestsFailure !== null) {
      evaluation.violations.push(aotUnitTestsFailure);
      evaluation.ok = false;
    }

    const report: AotCheckReport = {
      bunVersion: Bun.version,
      bunRevision: Bun.revision,
      typeMismatchLogMode: mismatchFlagSupported ? 'enabled' : 'unsupported-by-bun',
      aotExportResolved,
      resolvedVectorInputs,
      guardsTextSummary,
      evaluation,
      frameworkTypeMismatches: filterFrameworkMismatches(runtimeTypeMismatches),
      aotUnitTests: {
        ran: options.runAotTests,
        suites: AOT_CLEAN_UNIT_TEST_SUITES,
        exitCode: aotUnitTestsExitCode,
      },
    };

    if (options.reportPath) {
      const resolvedReportPath = resolve(repoRoot, options.reportPath);
      await mkdir(dirname(resolvedReportPath), { recursive: true });
      await writeFile(resolvedReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`[check:aot] Wrote report to ${options.reportPath}`);
    }

    const { metrics } = evaluation;
    console.log(
      [
        `[check:aot] Bun ${report.bunVersion} (${report.bunRevision.slice(0, 9)}) | type-mismatch log: ${report.typeMismatchLogMode}`,
        `[check:aot] Resolved Vector "aot" export: ${String(report.aotExportResolved)} (${report.resolvedVectorInputs.join(', ') || 'none'})`,
        `[check:aot] Guards: ${String(metrics.totalGuards)} total, ${String(metrics.frameworkGuards)} in Vector (${String(metrics.frameworkRejoiningGuards)} rejoins, ${String(metrics.frameworkLeavingGuards)} leaves <= ${String(DEFAULT_AOT_THRESHOLDS.maxFrameworkLeavingGuards)})`,
        `[check:aot] Explain causes: ${String(metrics.totalExplainCauses)} total, ${String(metrics.frameworkExplainCauses)} in Vector (changed-shape=${String(metrics.frameworkChangedShapeCauses)} <= ${String(DEFAULT_AOT_THRESHOLDS.maxFrameworkChangedShapeCauses)}, exposed-object=${String(metrics.frameworkExposedObjectCauses)} <= ${String(DEFAULT_AOT_THRESHOLDS.maxFrameworkExposedObjectCauses)})`,
        `[check:aot] Runtime type mismatches: ${String(metrics.totalRuntimeTypeMismatches)} total, ${String(metrics.frameworkRuntimeTypeMismatches)} in Vector (limit ${String(DEFAULT_AOT_THRESHOLDS.maxFrameworkTypeMismatches)})`,
      ].join('\n')
    );

    return report;
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    const report = await runAotCheck(cliOptions);
    if (!report.evaluation.ok) {
      console.error('[check:aot] FAILED:');
      for (const violation of report.evaluation.violations) {
        console.error(`  - ${violation}`);
      }
      process.exit(1);
    }
    console.log('[check:aot] PASSED.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
