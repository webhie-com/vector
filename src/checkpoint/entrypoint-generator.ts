import { existsSync, promises as fs, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileExcludePatterns, toRegExp } from '../utils/glob-matcher';
import { logger } from '../utils/logger';
import { toFileUrl } from '../utils/path';
import { collectDeclaredRoutes } from './child-runtime';
import type { CheckpointRouteRecord } from './types';

export interface EntrypointGeneratorOptions {
  version: string;
  outputDir: string;
  routesDir: string;
  socketPath: string;
  routeExcludePatterns?: string[];
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Resolved once at publish time: the source file when running from the repository, or the
 * prebuilt sibling of `dist/cli.js` when running from the published package (same pattern
 * as the VEC-4 decompress worker), so `Bun.build` inlines it into `checkpoint.js`.
 */
function resolveChildRuntimePath(): string {
  const moduleUrl = (import.meta as { url: string }).url;
  const candidates = ['./child-runtime.ts', './checkpoint-child-runtime.js'] as const;
  for (const candidate of candidates) {
    const resolved = fileURLToPath(new URL(candidate, moduleUrl));
    if (existsSync(resolved)) {
      return resolved;
    }
  }
  return fileURLToPath(new URL(candidates[0], moduleUrl));
}

export class CheckpointEntrypointGenerator {
  private discoveredRoutes: CheckpointRouteRecord[] = [];

  async generate(options: EntrypointGeneratorOptions): Promise<string> {
    const excludeRegexps = compileExcludePatterns(options.routeExcludePatterns).map(toRegExp);
    const routeFiles = await this.scanRouteFiles(options.routesDir, excludeRegexps);
    const source = await this.buildSource(routeFiles, options);

    const outputPath = join(options.outputDir, 'entrypoint.ts');
    await fs.writeFile(outputPath, source, 'utf-8');
    return outputPath;
  }

  getDiscoveredRoutes(): CheckpointRouteRecord[] {
    return this.discoveredRoutes;
  }

  private async scanRouteFiles(routesDir: string, excludeRegexps: RegExp[]): Promise<string[]> {
    if (!existsSync(routesDir)) {
      return [];
    }

    let rootRealPath: string;
    try {
      rootRealPath = await fs.realpath(routesDir);
    } catch {
      return [];
    }

    const files: string[] = [];
    // Seed the visited set with the scan root so a symlink back into the tree
    // (root/link -> root) terminates instead of recursing forever or hitting ELOOP.
    await this.walkDir(routesDir, routesDir, files, new Set([rootRealPath]), excludeRegexps);
    return files;
  }

  private isExcluded(routesDir: string, filePath: string, excludeRegexps: RegExp[]): boolean {
    const relativePath = relative(routesDir, filePath).split(sep).join('/');
    const filename = relativePath.split('/').pop() || '';

    // Test every ancestor directory prefix (`__tests__`, `a/__tests__`, ...) alongside
    // the full relative path and filename, matching RouteScanner's exclusion semantics.
    const segments = relativePath.split('/');
    const candidates: string[] = [relativePath, filename];
    let prefix = '';
    for (const segment of segments) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      candidates.push(prefix);
    }

    return excludeRegexps.some((regex) => candidates.some((candidate) => regex.test(candidate)));
  }

  private async walkDir(
    routesDir: string,
    dir: string,
    files: string[],
    seen: Set<string>,
    excludeRegexps: RegExp[]
  ): Promise<void> {
    const entries = (await fs.readdir(dir)).sort(compareCodePoints);

    for (const entry of entries) {
      const fullPath = join(dir, entry);
      let stats;
      try {
        stats = await fs.stat(fullPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ELOOP') {
          continue;
        }
        throw error;
      }

      if (stats.isDirectory()) {
        if (this.isExcluded(routesDir, fullPath, excludeRegexps)) {
          continue;
        }
        let real: string;
        try {
          real = await fs.realpath(fullPath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ELOOP') {
            continue;
          }
          throw error;
        }
        if (seen.has(real)) {
          continue;
        }
        seen.add(real);
        await this.walkDir(routesDir, fullPath, files, seen, excludeRegexps);
      } else if (entry.endsWith('.ts') || entry.endsWith('.js')) {
        if (this.isExcluded(routesDir, fullPath, excludeRegexps)) {
          continue;
        }
        files.push(fullPath);
      }
    }
  }

  private async buildSource(routeFiles: string[], options: EntrypointGeneratorOptions): Promise<string> {
    this.discoveredRoutes = [];

    const imports: string[] = [];
    const registrations: string[] = [];
    const childRuntimePath = resolveChildRuntimePath();

    for (const [i, file] of routeFiles.entries()) {
      const varName = `routeModule_${i}`;
      const importSpecifier = this.toImportSpecifier(file, options.outputDir);
      imports.push(`import * as ${varName} from ${JSON.stringify(importSpecifier)};`);
      registrations.push(`registerCheckpointModule(routeTable, ${varName});`);

      // Record only the declared routes that `registerCheckpointModule()` actually registers
      // (default-export functions and helper modules are skipped by the child runtime).
      try {
        const module = await import(toFileUrl(file));
        const declared = collectDeclaredRoutes(module);
        for (const route of declared) {
          this.discoveredRoutes.push({ method: route.method.toUpperCase(), path: route.path });
        }
      } catch (error) {
        logger.warn(
          `[CheckpointEntrypointGenerator] Failed to import ${file} for manifest routes: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    return `// Checkpoint entrypoint — auto-generated for version ${JSON.stringify(options.version)}
// DO NOT EDIT: This file is generated by Vector checkpoint publish.

${imports.join('\n')}
import { chmodSync } from 'node:fs';
import {
  checkpointForbiddenResponse,
  createCheckpointRouter,
  isCheckpointRequestAuthorized,
  readCheckpointDevelopmentMode,
  readCheckpointMaxRequestBodySize,
  readCheckpointSecret,
  registerCheckpointModule,
} from ${JSON.stringify(childRuntimePath)};

const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET ?? ${JSON.stringify(options.socketPath)};
const checkpointVersion = ${JSON.stringify(options.version)};

// Read the per-spawn secret ONCE at startup (after static route module imports evaluate)
// and delete it from process.env (CKPT-10): request handlers cannot read it from process.env
// (though module-scope import code runs before deletion), and every request (health check
// included) must carry a matching \`x-vector-checkpoint-auth\` header or receive 403.
const checkpointSecret = readCheckpointSecret();
// Read and cache explicit host development mode ONCE at startup so child contexts
// preserve \`development: false\` even when \`NODE_ENV=development\` is present.
readCheckpointDevelopmentMode();

const routeTable = {};

${registrations.join('\n')}

// Health check endpoint for parent process
routeTable['/_vector/health'] = {
  GET: (req: Request) =>
    isCheckpointRequestAuthorized(req, checkpointSecret)
      ? Response.json({ status: 'ok', version: checkpointVersion })
      : checkpointForbiddenResponse(),
};

const checkpointRouter = createCheckpointRouter(routeTable, checkpointSecret);
const maxRequestBodySize = readCheckpointMaxRequestBodySize();

// Restrict the socket file to owner-only (0600) atomically from bind time via umask(0o077),
// eliminating any pre-chmod window, then reinforce with chmodSync afterward.
let server: ReturnType<typeof Bun.serve>;
const previousUmask = typeof process.umask === 'function' ? process.umask(0o077) : undefined;
try {
  server = Bun.serve({
    unix: socketPath,
    routes: checkpointRouter.nativeRoutes,
    development: false,
    maxRequestBodySize,
    fetch: checkpointRouter.fetch,
  });
} finally {
  if (previousUmask !== undefined) {
    process.umask(previousUmask);
  }
}

try {
  chmodSync(socketPath, 0o600);
} catch {}

// Signal readiness to parent process (nonce handshake for readyProtocol >= 2)
const readyNonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
if (readyNonce) {
  process.stdout.write(JSON.stringify({ type: 'ready', nonce: readyNonce }) + '\\n');
} else {
  process.stdout.write('READY\\n');
}

// Lifecycle (VEC-20): graceful SIGTERM stop, parent-death via stdin EOF
// (parent's \`stdin: 'pipe'\` closes on kill -9), and a 1 s ppid poll fallback.
// Legacy bundles that lack these handlers cannot be fixed post-publish.
const shutdown = async () => {
  try {
    await server.stop();
  } catch {}
  process.exit(0);
};
process.on('SIGTERM', () => {
  void shutdown();
});
void (async () => {
  try {
    const stdinReader = Bun.stdin.stream().getReader();
    for (;;) {
      const { done } = await stdinReader.read();
      if (done) break;
    }
  } catch {}
  await shutdown();
})();
const initialPpid = process.ppid;
setInterval(() => {
  if (process.ppid !== initialPpid) {
    void shutdown();
  }
}, 1000).unref();
`;
  }

  private toImportSpecifier(filePath: string, outputDir: string): string {
    // Canonicalize symlinked prefixes (e.g. macOS `/var` -> `/private/var`) so
    // `relative()` matches the realpath `Bun.build` resolves for `entrypoint.ts`.
    const canonicalOutputDir = resolveCanonicalPath(outputDir);
    const canonicalFilePath = resolveCanonicalPath(filePath);
    const normalized = relative(canonicalOutputDir, canonicalFilePath).split(sep).join('/');
    if (normalized.startsWith('.') || normalized.startsWith('/')) {
      return normalized;
    }
    return `./${normalized}`;
  }
}

function resolveCanonicalPath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}
