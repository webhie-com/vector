import { type Dirent, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const WATCHED_SUFFIXES = ['.ts', '.js', '.json', '.tsx', '.mts', '.mjs', '.cts', '.cjs'];
const WATCHED_BASENAME_PREFIXES = ['.env'];
const IGNORED_SUFFIXES = ['.generated.ts'];
const IGNORED_SUBSTRINGS = ['bun.lockb'];
const EXCLUDED_SEGMENTS = new Set(['node_modules', '.git', '.vector', 'dist']);
const EXCLUDED_WATCH_DIRS = new Set(['node_modules', '.git', '.vector', 'dist', 'coverage']);

export const UNKNOWN_FILENAME_EVENT_COOLDOWN_MS = 1500;

export interface WatchRoot {
  path: string;
  recursive: boolean;
}

export interface WatchRootsInput {
  cwd: string;
  routesDir?: string;
  configPath?: string;
}

/**
 * Scope dev file watchers to a small set of roots instead of one recursive
 * watch over the whole project (which allocates an inotify watch per
 * directory, including node_modules/.git/.vector):
 *
 * - every TOP-LEVEL directory of `cwd` (recursive), except `node_modules`,
 *   `.git`, `.vector`, `dist`, `coverage` and other dot-directories;
 * - `cwd` itself NON-recursive (covers root files such as `vector.config.ts`,
 *   `.env`, `package.json` without watching nested directories twice);
 * - `routesDir` and the config file's directory when they live outside `cwd`
 *   (or inside `cwd` under a skipped dot/excluded directory).
 */
export function computeWatchRoots({ cwd, routesDir, configPath }: WatchRootsInput): WatchRoot[] {
  const roots: WatchRoot[] = [{ path: cwd, recursive: false }];
  const seen = new Set<string>([cwd]);

  const addExternal = (target: string): void => {
    const rel = relative(cwd, target);
    const isInside = rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));

    if (isInside) {
      const firstSegment = rel.split(sep)[0] ?? '';
      const coveredByTopLevelScan = firstSegment === '' || seen.has(resolve(cwd, firstSegment));
      if (coveredByTopLevelScan) {
        return;
      }
    }

    if (seen.has(target)) {
      return;
    }
    seen.add(target);
    roots.push({ path: target, recursive: true });
  };

  let entries: Dirent[] = [];
  try {
    entries = readdirSync(cwd, { withFileTypes: true });
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.') || EXCLUDED_WATCH_DIRS.has(entry.name)) {
      continue;
    }
    const dirPath = resolve(cwd, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(dirPath).isDirectory();
      } catch {
        // Broken symlink; skip without failing watch setup.
        continue;
      }
    }
    if (!isDir) {
      continue;
    }
    if (seen.has(dirPath)) {
      continue;
    }
    seen.add(dirPath);
    roots.push({ path: dirPath, recursive: true });
  }

  if (routesDir) {
    addExternal(resolve(cwd, routesDir));
  }
  if (configPath) {
    addExternal(resolve(cwd, dirname(configPath)));
  }

  return roots;
}

export interface UnknownChangeDecisionInput {
  eventType: string;
  pendingUnknownChange: boolean;
  now: number;
  cooldownUntil: number;
  cooldownMs: number;
}

export interface UnknownChangeDecision {
  shouldSchedule: boolean;
  nextPendingUnknownChange: boolean;
  nextCooldownUntil: number;
}

export function shouldTrackKnownFilenameChange(filename: string): boolean {
  const segments = filename.split(/[/\\]/);
  const basename = segments[segments.length - 1] ?? '';

  const hasWatchedSuffix = WATCHED_SUFFIXES.some((suffix) => filename.endsWith(suffix));
  const isEnvFile = WATCHED_BASENAME_PREFIXES.some((prefix) => basename.startsWith(prefix));

  if (!hasWatchedSuffix && !isEnvFile) {
    return false;
  }

  if (IGNORED_SUFFIXES.some((suffix) => filename.endsWith(suffix))) {
    return false;
  }

  if (IGNORED_SUBSTRINGS.some((value) => filename.includes(value))) {
    return false;
  }

  if (segments.some((segment) => EXCLUDED_SEGMENTS.has(segment))) {
    return false;
  }

  return true;
}

export function decideUnknownChangeReload(input: UnknownChangeDecisionInput): UnknownChangeDecision {
  const isRelevantUnknownEvent = input.eventType === 'rename' || input.eventType === 'change';

  if (!isRelevantUnknownEvent) {
    return {
      shouldSchedule: false,
      nextPendingUnknownChange: input.pendingUnknownChange,
      nextCooldownUntil: input.cooldownUntil,
    };
  }

  if (input.pendingUnknownChange || input.now < input.cooldownUntil) {
    return {
      shouldSchedule: false,
      nextPendingUnknownChange: input.pendingUnknownChange,
      nextCooldownUntil: input.cooldownUntil,
    };
  }

  return {
    shouldSchedule: true,
    nextPendingUnknownChange: true,
    nextCooldownUntil: input.now + input.cooldownMs,
  };
}
