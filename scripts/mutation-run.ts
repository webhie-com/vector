import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import {
  applyTimeoutRecheckResults,
  buildBaselineFromReport,
  collectTimeoutMutateSpecs,
  DEFAULT_BASELINE_PATH,
  DEFAULT_REPORT_PATH,
  evaluateBaselineGate,
  evaluateChangedLinesGate,
  filterReportToFiles,
  formatMutateSpecs,
  formatSurvivor,
  isHitLimitTimeout,
  type LineRange,
  loadCriticalModules,
  type MutationBaseline,
  type MutationReport,
  mergeMutationReports,
  parseBaseline,
  parseChangedLineRanges,
  parseMutationReport,
  partitionModulesIntoShards,
} from './check-mutation-gate';

/**
 * Stryker mutation testing runner & orchestrator (VEC-127).
 *
 * Usage:
 *   bun run test:mutation                                 # full run on critical modules + timeout recheck
 *   bun run test:mutation -- --gate                       # full run + baseline gate check
 *   bun run test:mutation -- --update-baseline            # full run + rewrite tests/mutation-baseline.json
 *   bun run test:mutation -- --mutate src/auth/protected.ts
 *   bun run test:mutation -- --changed-lines [base-ref]   # PR mode: mutate only changed critical lines, fail on any survivor
 *   bun run test:mutation -- --shard 1/4                  # Nightly shard mode
 *   bun run test:mutation -- --merge reports/mutation/shards [--gate]
 */

const DEFAULT_INCREMENTAL_PATH = 'reports/mutation/stryker-incremental.json';
const DEFAULT_HTML_PATH = 'reports/mutation/mutation.html';

interface RunnerOptions {
  changedLines: boolean;
  baseRef?: string;
  shard?: { index: number; total: number };
  mergeDir?: string;
  mutate?: string;
  force: boolean;
  concurrency?: number;
  recheckTimeouts: boolean;
  gate: boolean;
  updateBaseline: boolean;
  reportPath: string;
  htmlPath: string;
  incrementalPath: string;
  baselinePath: string;
}

function parseArgs(argv: string[]): RunnerOptions {
  const opts: RunnerOptions = {
    changedLines: false,
    force: false,
    recheckTimeouts: true,
    gate: false,
    updateBaseline: false,
    reportPath: DEFAULT_REPORT_PATH,
    htmlPath: DEFAULT_HTML_PATH,
    incrementalPath: DEFAULT_INCREMENTAL_PATH,
    baselinePath: DEFAULT_BASELINE_PATH,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--changed-lines') {
      opts.changedLines = true;
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        opts.baseRef = argv[++i];
      }
    } else if (arg.startsWith('--changed-lines=')) {
      opts.changedLines = true;
      const value = arg.slice('--changed-lines='.length).trim();
      if (value) opts.baseRef = value;
    } else if (arg === '--base' && i + 1 < argv.length) {
      opts.baseRef = argv[++i];
    } else if (arg.startsWith('--base=')) {
      opts.baseRef = arg.slice('--base='.length);
    } else if (arg === '--shard' && i + 1 < argv.length) {
      opts.shard = parseShardSpec(argv[++i] as string);
    } else if (arg.startsWith('--shard=')) {
      opts.shard = parseShardSpec(arg.slice('--shard='.length));
    } else if (arg === '--merge' && i + 1 < argv.length) {
      opts.mergeDir = argv[++i];
    } else if (arg.startsWith('--merge=')) {
      opts.mergeDir = arg.slice('--merge='.length);
    } else if ((arg === '--mutate' || arg === '-m') && i + 1 < argv.length) {
      opts.mutate = argv[++i];
    } else if (arg.startsWith('--mutate=')) {
      opts.mutate = arg.slice('--mutate='.length);
    } else if ((arg === '--concurrency' || arg === '-c') && i + 1 < argv.length) {
      opts.concurrency = Number.parseInt(argv[++i] as string, 10);
    } else if (arg.startsWith('--concurrency=')) {
      opts.concurrency = Number.parseInt(arg.slice('--concurrency='.length), 10);
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--no-recheck-timeouts') {
      opts.recheckTimeouts = false;
    } else if (arg === '--gate') {
      opts.gate = true;
    } else if (arg === '--update-baseline') {
      opts.updateBaseline = true;
    } else if (arg === '--report' && i + 1 < argv.length) {
      opts.reportPath = argv[++i] as string;
    } else if (arg.startsWith('--report=')) {
      opts.reportPath = arg.slice('--report='.length);
    } else if (arg === '--baseline' && i + 1 < argv.length) {
      opts.baselinePath = argv[++i] as string;
    } else if (arg.startsWith('--baseline=')) {
      opts.baselinePath = arg.slice('--baseline='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.concurrency !== undefined && (!Number.isInteger(opts.concurrency) || opts.concurrency < 1)) {
    throw new Error(`Invalid --concurrency value: ${opts.concurrency}`);
  }

  return opts;
}

function parseShardSpec(spec: string): { index: number; total: number } {
  const match = /^(\d+)\/(\d+)$/.exec(spec.trim());
  if (!match?.[1] || !match[2]) {
    throw new Error(`Invalid --shard "${spec}" (expected <index>/<total>, 1-based, e.g. 1/4)`);
  }
  const index = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  if (total < 1 || index < 1 || index > total) {
    throw new Error(`Invalid --shard "${spec}": index must be between 1 and ${total}`);
  }
  return { index, total };
}

function runStryker(strykerArgs: string[], envOverrides: Record<string, string | undefined>, rootDir: string): number {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.VECTOR_MUTATION_RUN = '1';
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }

  const strykerBin = resolve(rootDir, 'node_modules/.bin/stryker');
  const command = existsSync(strykerBin)
    ? [strykerBin, 'run', ...strykerArgs]
    : ['bunx', 'stryker', 'run', ...strykerArgs];

  const proc = Bun.spawnSync(command, {
    cwd: rootDir,
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  return proc.exitCode;
}

function ensureJsonReporterEnv(): string | undefined {
  const configured = process.env.STRYKER_REPORTERS;
  if (!configured) {
    return undefined;
  }
  const reporters = configured
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (!reporters.includes('json')) {
    reporters.push('json');
  }
  return reporters.join(',');
}

function recheckTimeoutsIfNeeded(
  reportPath: string,
  htmlPath: string | undefined,
  incrementalPath: string | undefined,
  rootDir: string,
  filterRanges?: Map<string, LineRange[]>
): void {
  const absReport = resolve(rootDir, reportPath);
  if (!existsSync(absReport)) {
    throw new Error(`Cannot recheck timeouts: mutation report not found at ${reportPath}`);
  }

  const baseReport = parseMutationReport(JSON.parse(readFileSync(absReport, 'utf8')));
  let hitLimitCount = 0;
  for (const fileData of Object.values(baseReport.files)) {
    for (const mutant of fileData.mutants) {
      if (isHitLimitTimeout(mutant)) hitLimitCount += 1;
    }
  }
  const timeoutSpecs = collectTimeoutMutateSpecs(baseReport, filterRanges);
  if (timeoutSpecs.length === 0) {
    console.log(
      `\nTimeout recheck: 0 wall-clock Timeout mutants to recheck (${hitLimitCount} deterministic Hit-limit infinite loop(s) skipped).`
    );
    return;
  }

  console.log(
    `\nTimeout recheck: re-running ${timeoutSpecs.length} wall-clock timed-out range(s) at concurrency=1 (${hitLimitCount} deterministic Hit-limit infinite loop(s) skipped)...`
  );
  const tempRecheckReport = join(dirname(absReport), `.recheck-timeouts-${process.pid}.json`);
  try {
    const code = runStryker(
      ['-m', timeoutSpecs.join(','), '--concurrency', '1', '--timeoutMS', '20000', '--timeoutFactor', '4'],
      {
        STRYKER_CONCURRENCY: '1',
        STRYKER_INCREMENTAL: 'false',
        STRYKER_REPORTERS: 'json',
        STRYKER_JSON_REPORT: tempRecheckReport,
      },
      rootDir
    );
    if (code !== 0) {
      throw new Error(`Timeout recheck Stryker run exited with code ${code}`);
    }
    if (!existsSync(tempRecheckReport)) {
      throw new Error(`Timeout recheck did not produce ${tempRecheckReport}`);
    }

    const recheckReport = parseMutationReport(JSON.parse(readFileSync(tempRecheckReport, 'utf8')));
    const stats = applyTimeoutRecheckResults(baseReport, recheckReport);
    writeFileSync(absReport, JSON.stringify(baseReport), 'utf8');

    if (stats.updated > 0 && htmlPath) {
      writeMergedHtmlReport(baseReport, htmlPath, rootDir);
    }

    if (incrementalPath) {
      const absInc = resolve(rootDir, incrementalPath);
      if (existsSync(absInc)) {
        const incReport = parseMutationReport(JSON.parse(readFileSync(absInc, 'utf8')));
        applyTimeoutRecheckResults(incReport, recheckReport);
        writeFileSync(absInc, JSON.stringify(incReport), 'utf8');
      }
    }

    console.log(
      `Timeout recheck complete: checked=${stats.checked}, updated=${stats.updated} ` +
        `(killed=${stats.becameKilled}, survived=${stats.becameSurvived}, confirmedTimeout=${stats.confirmedTimeouts}, other=${stats.other})`
    );
  } finally {
    if (existsSync(tempRecheckReport)) {
      rmSync(tempRecheckReport, { force: true });
    }
  }
}

function escapeHtmlJson(json: string): string {
  return json.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

function writeMergedHtmlReport(report: MutationReport, htmlPath: string, rootDir: string): void {
  const absHtml = resolve(rootDir, htmlPath);
  mkdirSync(dirname(absHtml), { recursive: true });
  const require = createRequire(import.meta.url);
  let scriptContent: string;
  try {
    const bundlePath = require.resolve('mutation-testing-elements/dist/mutation-test-elements.js');
    scriptContent = readFileSync(bundlePath, 'utf8');
  } catch {
    return;
  }

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Mutation testing report</title>
  <script>${scriptContent}</script>
</head>
<body>
  <mutation-test-report-app titlePostfix="Stryker"></mutation-test-report-app>
  <script>
    const app = document.querySelector('mutation-test-report-app');
    app.report = ${escapeHtmlJson(JSON.stringify(report))};
  </script>
</body>
</html>`;
  writeFileSync(absHtml, html, 'utf8');
}

function runChangedLinesMode(opts: RunnerOptions, rootDir: string): number {
  const criticalFiles = loadCriticalModules(rootDir);
  const criticalSet = new Set(criticalFiles);

  const diffArgs = opts.baseRef
    ? ['diff', '-U0', '--no-color', '--no-renames', '--diff-filter=AM', `${opts.baseRef}...HEAD`]
    : ['diff', '-U0', '--no-color', '--no-renames', '--diff-filter=AM', 'HEAD'];

  const diffProc = Bun.spawnSync(['git', ...diffArgs], {
    cwd: rootDir,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (diffProc.exitCode !== 0) {
    const stderr = diffProc.stderr.toString().trim();
    throw new Error(`git ${diffArgs.join(' ')} failed (exit ${diffProc.exitCode}): ${stderr}`);
  }

  const diffText = diffProc.stdout.toString();
  const changedRanges = parseChangedLineRanges(diffText, criticalSet);
  const mutateSpecs = formatMutateSpecs(changedRanges);

  if (mutateSpecs.length === 0) {
    console.log('No changed lines in critical modules; skipping mutation testing.');
    return 0;
  }

  console.log(`Changed lines in critical modules (${mutateSpecs.length} range(s)):`);
  for (const spec of mutateSpecs) {
    console.log(`  - ${spec}`);
  }

  // Scope the incremental cache to only the changed files so PR reports and clear-text output
  // stay focused on the changed files instead of echoing untouched critical modules.
  const absBaseIncremental = resolve(rootDir, opts.incrementalPath);
  const absReport = resolve(rootDir, opts.reportPath);
  mkdirSync(dirname(absReport), { recursive: true });
  rmSync(absReport, { force: true });
  let scopedIncrementalPath: string | undefined;
  if (!opts.force && existsSync(absBaseIncremental)) {
    scopedIncrementalPath = join(dirname(absReport), `.pr-incremental-${process.pid}.json`);
    const baseInc = parseMutationReport(JSON.parse(readFileSync(absBaseIncremental, 'utf8')));
    const scopedInc = filterReportToFiles(baseInc, new Set(changedRanges.keys()));
    writeFileSync(scopedIncrementalPath, JSON.stringify(scopedInc), 'utf8');
  }

  const strykerArgs = ['-m', mutateSpecs.join(',')];
  if (opts.force) strykerArgs.push('--force');
  if (opts.concurrency !== undefined) strykerArgs.push('--concurrency', String(opts.concurrency));

  const reportersEnv = ensureJsonReporterEnv();

  try {
    const code = runStryker(
      strykerArgs,
      {
        STRYKER_CONCURRENCY: opts.concurrency !== undefined ? String(opts.concurrency) : undefined,
        STRYKER_JSON_REPORT: opts.reportPath,
        STRYKER_HTML_REPORT: opts.htmlPath,
        STRYKER_INCREMENTAL_FILE: scopedIncrementalPath ?? opts.incrementalPath,
        ...(reportersEnv !== undefined ? { STRYKER_REPORTERS: reportersEnv } : {}),
      },
      rootDir
    );
    if (code !== 0) {
      return code;
    }

    if (!existsSync(absReport)) {
      console.error(
        `PR mutation gate FAILED: Stryker exited 0 but did not write expected report at ${opts.reportPath}.`
      );
      return 1;
    }

    if (opts.recheckTimeouts) {
      recheckTimeoutsIfNeeded(opts.reportPath, opts.htmlPath, undefined, rootDir, changedRanges);
    }

    const report = parseMutationReport(JSON.parse(readFileSync(absReport, 'utf8')));
    const gateResult = evaluateChangedLinesGate(report, {
      changedRanges,
      criticalFiles: criticalSet,
    });

    if (!gateResult.passed) {
      console.error(`\nPR mutation gate FAILED (${gateResult.failures.length} issue(s) in changed lines):`);
      for (const failure of gateResult.failures) {
        console.error(`  - ${failure}`);
      }
      return 1;
    }

    console.log('\nPR mutation gate PASSED (0 unsuppressed survivors in changed lines).');
    return 0;
  } finally {
    if (scopedIncrementalPath && existsSync(scopedIncrementalPath)) {
      rmSync(scopedIncrementalPath, { force: true });
    }
  }
}

function runShardMode(opts: RunnerOptions, rootDir: string): number {
  const shard = opts.shard;
  if (!shard) {
    throw new Error('runShardMode called without shard option');
  }
  const criticalFiles = loadCriticalModules(rootDir);
  const weighted = criticalFiles.map((file) => {
    const content = readFileSync(resolve(rootDir, file), 'utf8');
    return { file, weight: content.split('\n').length };
  });
  const shards = partitionModulesIntoShards(weighted, shard.total);
  const myFiles = shards[shard.index - 1] ?? [];
  if (myFiles.length === 0) {
    console.log(`Shard ${shard.index}/${shard.total} has 0 assigned files; exiting cleanly.`);
    return 0;
  }

  const shardDir = resolve(rootDir, 'reports/mutation/shards');
  mkdirSync(shardDir, { recursive: true });
  const shardReport = `reports/mutation/shards/shard-${shard.index}.json`;
  const shardHtml = `reports/mutation/shards/shard-${shard.index}.html`;
  const shardIncremental = `reports/mutation/shards/incremental-${shard.index}.json`;

  // Seed shard incremental file with ONLY this shard's files from the restored main cache
  // so Stryker does not copy untouched modules from other shards into this shard's reports.
  const myFileSet = new Set(myFiles);
  const absBaseIncremental = resolve(rootDir, opts.incrementalPath);
  const absShardIncremental = resolve(rootDir, shardIncremental);
  if (!opts.force && existsSync(absBaseIncremental)) {
    const baseInc = parseMutationReport(JSON.parse(readFileSync(absBaseIncremental, 'utf8')));
    const scopedInc = filterReportToFiles(baseInc, myFileSet);
    writeFileSync(absShardIncremental, JSON.stringify(scopedInc), 'utf8');
  }

  console.log(`Running shard ${shard.index}/${shard.total} (${myFiles.length} file(s)):`);
  for (const file of myFiles) {
    console.log(`  - ${file}`);
  }

  const strykerArgs = ['-m', myFiles.join(',')];
  if (opts.force) strykerArgs.push('--force');
  if (opts.concurrency !== undefined) strykerArgs.push('--concurrency', String(opts.concurrency));

  const absShardReport = resolve(rootDir, shardReport);
  rmSync(absShardReport, { force: true });
  const reportersEnv = ensureJsonReporterEnv();

  const code = runStryker(
    strykerArgs,
    {
      STRYKER_CONCURRENCY: opts.concurrency !== undefined ? String(opts.concurrency) : undefined,
      STRYKER_JSON_REPORT: shardReport,
      STRYKER_HTML_REPORT: shardHtml,
      STRYKER_INCREMENTAL_FILE: shardIncremental,
      ...(reportersEnv !== undefined ? { STRYKER_REPORTERS: reportersEnv } : {}),
    },
    rootDir
  );
  if (code !== 0) {
    return code;
  }

  if (!existsSync(absShardReport)) {
    console.error(`Shard ${shard.index}/${shard.total} FAILED: Stryker exited 0 but did not write ${shardReport}.`);
    return 1;
  }

  if (opts.recheckTimeouts) {
    recheckTimeoutsIfNeeded(shardReport, shardHtml, shardIncremental, rootDir);
  }

  // Defense-in-depth: ensure shard outputs contain exclusively this shard's assigned modules.
  const rep = parseMutationReport(JSON.parse(readFileSync(absShardReport, 'utf8')));
  writeFileSync(absShardReport, JSON.stringify(filterReportToFiles(rep, myFileSet)), 'utf8');
  if (existsSync(absShardIncremental)) {
    const inc = parseMutationReport(JSON.parse(readFileSync(absShardIncremental, 'utf8')));
    writeFileSync(absShardIncremental, JSON.stringify(filterReportToFiles(inc, myFileSet)), 'utf8');
  }

  return 0;
}

function runMergeMode(opts: RunnerOptions, rootDir: string): number {
  const mergeDir = resolve(rootDir, opts.mergeDir as string);
  if (!existsSync(mergeDir)) {
    throw new Error(`Shard directory not found: ${mergeDir}`);
  }

  const entries = readdirSync(mergeDir).sort((a, b) => a.localeCompare(b));
  const shardFiles = entries.filter((name) => /^shard-\d+\.json$/.test(name));
  if (shardFiles.length === 0) {
    throw new Error(`No shard-*.json files found in ${mergeDir}`);
  }

  const shardReports = shardFiles.map((name) =>
    parseMutationReport(JSON.parse(readFileSync(join(mergeDir, name), 'utf8')))
  );
  const merged = mergeMutationReports(shardReports);
  const absReport = resolve(rootDir, opts.reportPath);
  mkdirSync(dirname(absReport), { recursive: true });
  writeFileSync(absReport, JSON.stringify(merged), 'utf8');
  writeMergedHtmlReport(merged, opts.htmlPath, rootDir);
  console.log(
    `Merged ${shardFiles.length} shard report(s) into ${opts.reportPath} (${Object.keys(merged.files).length} files).`
  );

  const incFiles = entries.filter((name) => /^incremental-\d+\.json$/.test(name));
  if (incFiles.length > 0) {
    const incReports = incFiles.map((name) =>
      parseMutationReport(JSON.parse(readFileSync(join(mergeDir, name), 'utf8')))
    );
    const mergedInc = mergeMutationReports(incReports);
    const absInc = resolve(rootDir, opts.incrementalPath);
    mkdirSync(dirname(absInc), { recursive: true });
    writeFileSync(absInc, JSON.stringify(mergedInc), 'utf8');
    console.log(`Merged ${incFiles.length} incremental cache(s) into ${opts.incrementalPath}.`);
  }

  if (opts.gate) {
    return runBaselineGateCheck(merged, opts, rootDir);
  }
  return 0;
}

function runBaselineGateCheck(report: MutationReport, opts: RunnerOptions, rootDir: string): number {
  const criticalFiles = loadCriticalModules(rootDir);
  const baseline = parseBaseline(JSON.parse(readFileSync(resolve(rootDir, opts.baselinePath), 'utf8')));
  const result = evaluateBaselineGate(report, baseline, criticalFiles);

  if (result.notes.length > 0) {
    console.log('\nAbove baseline:');
    for (const note of result.notes) {
      console.log(`  + ${note}`);
    }
  }

  const failingSummaries = result.summaries.filter((s) => result.failingModules.has(s.file) && s.survivors.length > 0);
  if (failingSummaries.length > 0) {
    console.log('\nSurviving mutants in failing modules:');
    for (const summary of failingSummaries) {
      for (const survivor of summary.survivors) {
        console.log(`  - ${formatSurvivor(survivor)}`);
      }
    }
  }

  if (!result.passed) {
    console.error(`\nMutation gate FAILED (${result.failures.length} issue(s)):`);
    for (const failure of result.failures) {
      console.error(`  - ${failure}`);
    }
    return 1;
  }

  console.log(
    `\nMutation gate PASSED (${result.summaries.length} critical modules within ${result.tolerance.toFixed(2)} pt tolerance).`
  );
  return 0;
}

function runFullMode(opts: RunnerOptions, rootDir: string): number {
  const strykerArgs: string[] = [];
  if (opts.mutate) {
    strykerArgs.push('-m', opts.mutate);
  }
  if (opts.force) {
    strykerArgs.push('--force');
  }
  if (opts.concurrency !== undefined) {
    strykerArgs.push('--concurrency', String(opts.concurrency));
  }

  const absReport = resolve(rootDir, opts.reportPath);
  mkdirSync(dirname(absReport), { recursive: true });
  rmSync(absReport, { force: true });
  const reportersEnv = ensureJsonReporterEnv();

  const code = runStryker(
    strykerArgs,
    {
      STRYKER_CONCURRENCY: opts.concurrency !== undefined ? String(opts.concurrency) : undefined,
      STRYKER_JSON_REPORT: opts.reportPath,
      STRYKER_HTML_REPORT: opts.htmlPath,
      STRYKER_INCREMENTAL_FILE: opts.incrementalPath,
      ...(reportersEnv !== undefined ? { STRYKER_REPORTERS: reportersEnv } : {}),
    },
    rootDir
  );
  if (code !== 0) {
    return code;
  }

  if (!existsSync(absReport)) {
    console.error(`Mutation run FAILED: Stryker exited 0 but did not write expected report at ${opts.reportPath}.`);
    return 1;
  }

  if (opts.recheckTimeouts) {
    recheckTimeoutsIfNeeded(opts.reportPath, opts.htmlPath, opts.incrementalPath, rootDir);
  }

  const report = parseMutationReport(JSON.parse(readFileSync(absReport, 'utf8')));

  if (opts.updateBaseline) {
    const criticalFiles = loadCriticalModules(rootDir);
    const absBaseline = resolve(rootDir, opts.baselinePath);
    let existing: MutationBaseline | undefined;
    if (existsSync(absBaseline)) {
      existing = parseBaseline(JSON.parse(readFileSync(absBaseline, 'utf8')));
    }
    const baseline = buildBaselineFromReport(report, criticalFiles, existing);
    writeFileSync(absBaseline, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
    console.log(`\nUpdated ${opts.baselinePath} for ${criticalFiles.length} critical modules.`);
  }

  if (opts.gate) {
    return runBaselineGateCheck(report, opts, rootDir);
  }

  return 0;
}

function main(): number {
  const opts = parseArgs(process.argv.slice(2));
  const rootDir = process.cwd();

  if (opts.mergeDir) {
    return runMergeMode(opts, rootDir);
  }
  if (opts.changedLines) {
    return runChangedLinesMode(opts, rootDir);
  }
  if (opts.shard) {
    return runShardMode(opts, rootDir);
  }
  return runFullMode(opts, rootDir);
}

if (import.meta.main) {
  try {
    process.exit(main());
  } catch (error) {
    console.error(`mutation-run: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
