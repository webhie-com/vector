import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import ts from 'typescript';
import { createEmbeddedAssetsPlugin } from './embedded-assets-plugin';

interface BundleTarget {
  entrypoint: string;
  outfile: string;
  external?: string[];
  preserveLiteralGraphqlRequire?: boolean;
}

const targets: readonly BundleTarget[] = [
  { entrypoint: 'src/index.ts', outfile: 'dist/index.mjs' },
  { entrypoint: 'src/static.ts', outfile: 'dist/static.js' },
  { entrypoint: 'src/checkpoint/index.ts', outfile: 'dist/checkpoint/index.js' },
  { entrypoint: 'src/errors/index.ts', outfile: 'dist/errors/index.js' },
  { entrypoint: 'src/types/index.ts', outfile: 'dist/types/index.js' },
  { entrypoint: 'src/cache/redis.ts', outfile: 'dist/cache/redis.js' },
  {
    entrypoint: 'src/graphql/index.ts',
    outfile: 'dist/graphql/index.mjs',
    external: ['graphql'],
    preserveLiteralGraphqlRequire: true,
  },
];

function hasIdentifierReference(source: string, identifier: string): boolean {
  const sf = ts.createSourceFile('bundle.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    if (ts.isIdentifier(node) && node.text === identifier) {
      const parent = node.parent;
      const isNonRefName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isGetAccessorDeclaration(parent) && parent.name === node) ||
        (ts.isSetAccessorDeclaration(parent) && parent.name === node) ||
        (ts.isLabeledStatement(parent) && parent.label === node);
      if (!isNonRefName) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * `Bun.build(..., { format: 'esm', external: ['graphql'] })` lowers bare
 * `require('graphql')` into `var <alias>=import.meta.require; ... <alias>("graphql")`,
 * which prevents downstream `Bun.build` and `bun build --compile` from statically
 * linking `"graphql"` into a single shared module realm with consumer imports.
 * Rewriting the lowered alias call back to literal `require("graphql")` preserves
 * both lazy try/catch missing-peer detection and single-realm bundling.
 */
function rewriteGraphqlPeerRequire(outfile: string): void {
  let code = readFileSync(outfile, 'utf8');

  // Strip the `// @bun` pre-transpiled pragma so direct Bun ESM imports of
  // `dist/graphql/index.mjs` still lower literal `require("graphql")` at load
  // time instead of throwing `ReferenceError: require is not defined`, while
  // downstream `Bun.build` and `bun build --compile` statically link `"graphql"`
  // into a single shared module realm.
  code = code.replace(/^\/\/\s*@bun\r?\n/, '');

  // Direct `import.meta.require("graphql")` if emitted without an alias.
  code = code.replace(/\bimport\.meta\.require\s*\(\s*["']graphql["']\s*\)/g, 'require("graphql")');

  // Aliased `var <alias>=import.meta.require` (standalone or comma-joined).
  const aliasDeclRegex = /(?:^|[;,\n]\s*|\b(?:var|let|const)\s+)([A-Za-z_$][\w$]*)\s*=\s*import\.meta\.require\b/g;
  const aliases = new Set<string>();
  for (const match of code.matchAll(aliasDeclRegex)) {
    const alias = match[1];
    if (alias) {
      aliases.add(alias);
    }
  }

  for (const alias of aliases) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const callRegex = new RegExp(`(?<![.\\w$])${escaped}\\s*\\(\\s*["']graphql["']\\s*\\)`, 'g');
    code = code.replace(callRegex, 'require("graphql")');

    // Remove the alias declaration if the alias is no longer referenced anywhere else
    // (using AST identifier lookup so minified 2-letter aliases like `at`/`in`/`of`
    // inside string or template literals do not cause false positives).
    const declOnlyStripped = code
      .replace(
        new RegExp(`\\b(?:var|let|const)\\s+${escaped}\\s*=\\s*import\\.meta\\.require\\s*(?=[;\\n]|$);?`, 'g'),
        ''
      )
      .replace(new RegExp(`(\\b(?:var|let|const)\\s+)${escaped}\\s*=\\s*import\\.meta\\.require\\s*,`, 'g'), '$1')
      .replace(new RegExp(`,\\s*${escaped}\\s*=\\s*import\\.meta\\.require(?=[,;\\n]|$)`, 'g'), '');
    if (!hasIdentifierReference(declOnlyStripped, alias)) {
      code = declOnlyStripped;
    }
  }

  if (!code.includes('require("graphql")')) {
    throw new Error(`[build:bundle] Expected literal require("graphql") in ${outfile} after post-processing.`);
  }
  if (code.includes('import.meta.require')) {
    throw new Error(`[build:bundle] Unexpected remaining import.meta.require in ${outfile} after post-processing.`);
  }
  if (/from\s*["']graphql["']/.test(code)) {
    throw new Error(`[build:bundle] Unexpected static runtime import from "graphql" in ${outfile}.`);
  }

  writeFileSync(outfile, code, 'utf8');
}

const embeddedAssetsPlugin = createEmbeddedAssetsPlugin();

await Promise.all(
  targets.map(async ({ entrypoint, outfile, external, preserveLiteralGraphqlRequire }) => {
    const outdir = dirname(outfile);
    mkdirSync(outdir, { recursive: true });

    const result = await Bun.build({
      entrypoints: [entrypoint],
      target: 'bun',
      format: 'esm',
      minify: true,
      outdir,
      naming: basename(outfile),
      plugins: [embeddedAssetsPlugin],
      ...(external ? { external } : {}),
    });

    if (!result.success) {
      const details = result.logs.map((log) => log.message).join('\n');
      throw new Error(`[build:bundle] Failed to bundle ${entrypoint} -> ${outfile}:\n${details}`);
    }

    if (preserveLiteralGraphqlRequire) {
      rewriteGraphqlPeerRequire(outfile);
    }

    console.log(`[build:bundle] wrote ${outfile}.`);
  })
);
