#!/usr/bin/env bun
import { main } from './main';

// Thin shim (VEC-41): argument parsing and dispatch live in `main()`, which is
// unit-testable with injected dependencies; this file only wires up Bun's
// argv and the process exit code. The `import.meta.main` guard keeps the
// module side-effect-free when imported (e.g. by the coverage run), so the
// file itself appears in `coverage/unit/lcov.info`.
const args = typeof Bun !== 'undefined' ? Bun.argv.slice(2) : process.argv.slice(2);
const isMain = import.meta.main;

if (isMain) {
  process.exit(await main(args));
}
