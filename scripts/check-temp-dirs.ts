// VEC-131: tests make their temp directories as `vec-*` under the OS temp directory
// (`os.tmpdir()`: $TMPDIR, else /tmp) and must remove them. CI takes a snapshot of those entries
// before the test steps and checks them afterwards, failing when a run left new ones behind.
// Entries that were there before (an earlier run's, another process's) never count.
//
//   bun run scripts/check-temp-dirs.ts snapshot <file>   record the current entries in <file>
//   bun run scripts/check-temp-dirs.ts check <file>      exit 1 when there are entries not in <file>
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const TEMP_DIR_PREFIX = 'vec-';

/** The `vec-*` entries in `dir`, sorted. */
export function listTempEntries(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.startsWith(TEMP_DIR_PREFIX))
    .sort();
}

/** Entries in `after` that were not in `before`. */
export function newTempEntries(before: readonly string[], after: readonly string[]): string[] {
  const existing = new Set(before);
  return after.filter((name) => !existing.has(name));
}

export function main(argv: readonly string[], dir: string = tmpdir()): number {
  const [mode, file] = argv;
  if ((mode !== 'snapshot' && mode !== 'check') || !file) {
    console.error('Usage: bun run scripts/check-temp-dirs.ts snapshot|check <file>');
    return 2;
  }
  const current = listTempEntries(dir);
  if (mode === 'snapshot') {
    writeFileSync(file, `${JSON.stringify(current)}\n`);
    console.log(`${current.length} ${TEMP_DIR_PREFIX}* entries in ${dir}`);
    return 0;
  }
  const before = JSON.parse(readFileSync(file, 'utf8')) as string[];
  const leaked = newTempEntries(before, current);
  console.log(
    `${TEMP_DIR_PREFIX}* entries in ${dir}: ${before.length} before, ${current.length} after, ${leaked.length} new`
  );
  if (leaked.length > 0) {
    console.error(`Tests left ${leaked.length} new ${TEMP_DIR_PREFIX}* entries behind; remove them in the test:`);
    for (const name of leaked) {
      console.error(`  ${join(dir, name)}`);
    }
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
