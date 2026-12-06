import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeWatchRoots,
  decideUnknownChangeReload,
  shouldTrackKnownFilenameChange,
  UNKNOWN_FILENAME_EVENT_COOLDOWN_MS,
} from '../../../src/cli/watch-reload-policy';

describe('CLI watch reload policy', () => {
  describe('shouldTrackKnownFilenameChange', () => {
    it('tracks relevant source file extensions', () => {
      expect(shouldTrackKnownFilenameChange('routes/health.ts')).toBe(true);
      expect(shouldTrackKnownFilenameChange('routes/health.js')).toBe(true);
      expect(shouldTrackKnownFilenameChange('routes/config.json')).toBe(true);
    });

    it('tracks TypeScript/ESM/CommonJS variants and .env files', () => {
      expect(shouldTrackKnownFilenameChange('routes/page.tsx')).toBe(true);
      expect(shouldTrackKnownFilenameChange('routes/module.mts')).toBe(true);
      expect(shouldTrackKnownFilenameChange('routes/module.mjs')).toBe(true);
      expect(shouldTrackKnownFilenameChange('routes/module.cts')).toBe(true);
      expect(shouldTrackKnownFilenameChange('routes/module.cjs')).toBe(true);
      expect(shouldTrackKnownFilenameChange('.env')).toBe(true);
      expect(shouldTrackKnownFilenameChange('.env.local')).toBe(true);
      expect(shouldTrackKnownFilenameChange('config/.env.production')).toBe(true);
    });

    it('ignores excluded and generated paths', () => {
      expect(shouldTrackKnownFilenameChange('node_modules/pkg/index.ts')).toBe(false);
      expect(shouldTrackKnownFilenameChange('.git/hooks/pre-commit.js')).toBe(false);
      expect(shouldTrackKnownFilenameChange('dist/output.ts')).toBe(false);
      expect(shouldTrackKnownFilenameChange('routes/internal.generated.ts')).toBe(false);
      expect(shouldTrackKnownFilenameChange('routes/bun.lockb')).toBe(false);
      expect(shouldTrackKnownFilenameChange('routes/readme.md')).toBe(false);
      expect(shouldTrackKnownFilenameChange('.vector/cache.mjs')).toBe(false);
    });
  });

  describe('decideUnknownChangeReload', () => {
    it('schedules once for relevant unknown events', () => {
      const decision = decideUnknownChangeReload({
        eventType: 'rename',
        pendingUnknownChange: false,
        now: 1000,
        cooldownUntil: 0,
        cooldownMs: UNKNOWN_FILENAME_EVENT_COOLDOWN_MS,
      });

      expect(decision.shouldSchedule).toBe(true);
      expect(decision.nextPendingUnknownChange).toBe(true);
      expect(decision.nextCooldownUntil).toBe(1000 + UNKNOWN_FILENAME_EVENT_COOLDOWN_MS);
    });

    it('does not schedule for irrelevant unknown events', () => {
      const decision = decideUnknownChangeReload({
        eventType: 'close',
        pendingUnknownChange: false,
        now: 1000,
        cooldownUntil: 0,
        cooldownMs: UNKNOWN_FILENAME_EVENT_COOLDOWN_MS,
      });

      expect(decision.shouldSchedule).toBe(false);
      expect(decision.nextPendingUnknownChange).toBe(false);
      expect(decision.nextCooldownUntil).toBe(0);
    });

    it('does not reschedule when unknown reload is already pending', () => {
      const decision = decideUnknownChangeReload({
        eventType: 'change',
        pendingUnknownChange: true,
        now: 1000,
        cooldownUntil: 0,
        cooldownMs: UNKNOWN_FILENAME_EVENT_COOLDOWN_MS,
      });

      expect(decision.shouldSchedule).toBe(false);
      expect(decision.nextPendingUnknownChange).toBe(true);
      expect(decision.nextCooldownUntil).toBe(0);
    });

    it('does not reschedule inside cooldown window', () => {
      const decision = decideUnknownChangeReload({
        eventType: 'rename',
        pendingUnknownChange: false,
        now: 1200,
        cooldownUntil: 2000,
        cooldownMs: UNKNOWN_FILENAME_EVENT_COOLDOWN_MS,
      });

      expect(decision.shouldSchedule).toBe(false);
      expect(decision.nextPendingUnknownChange).toBe(false);
      expect(decision.nextCooldownUntil).toBe(2000);
    });
  });

  describe('computeWatchRoots', () => {
    const tempDirs: string[] = [];

    const makeTree = (): string => {
      const root = mkdtempSync(join(tmpdir(), 'vector-watch-roots-'));
      tempDirs.push(root);
      mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
      mkdirSync(join(root, '.git'), { recursive: true });
      mkdirSync(join(root, '.vector'), { recursive: true });
      mkdirSync(join(root, 'dist'), { recursive: true });
      mkdirSync(join(root, 'coverage'), { recursive: true });
      mkdirSync(join(root, 'src', 'lib'), { recursive: true });
      mkdirSync(join(root, 'routes'), { recursive: true });
      return root;
    };

    afterAll(() => {
      for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('watches top-level dirs recursively and cwd non-recursively, excluding noise dirs', () => {
      const cwd = makeTree();
      const roots = computeWatchRoots({ cwd });

      const byPath = new Map(roots.map((root) => [root.path, root.recursive]));

      expect(byPath.get(cwd)).toBe(false);
      expect(byPath.get(join(cwd, 'src'))).toBe(true);
      expect(byPath.get(join(cwd, 'routes'))).toBe(true);

      expect(byPath.has(join(cwd, 'node_modules'))).toBe(false);
      expect(byPath.has(join(cwd, '.git'))).toBe(false);
      expect(byPath.has(join(cwd, '.vector'))).toBe(false);
      expect(byPath.has(join(cwd, 'dist'))).toBe(false);
      expect(byPath.has(join(cwd, 'coverage'))).toBe(false);
    });

    it('adds routesDir and config dir only when outside cwd', () => {
      const cwd = makeTree();
      const outside = mkdtempSync(join(tmpdir(), 'vector-watch-outside-'));
      tempDirs.push(outside);

      const internal = computeWatchRoots({ cwd, routesDir: './routes', configPath: join(cwd, 'vector.config.ts') });
      expect(internal.some((root) => root.path === join(cwd, 'routes'))).toBe(true);
      expect(internal.filter((root) => root.path === cwd)).toHaveLength(1);

      const external = computeWatchRoots({ cwd, routesDir: outside, configPath: join(outside, 'vector.config.ts') });
      const byPath = new Map(external.map((root) => [root.path, root.recursive]));
      expect(byPath.get(outside)).toBe(true);
      // The outside dir appears once even though routesDir and config dir match.
      expect(external.filter((root) => root.path === outside)).toHaveLength(1);
    });

    it('watches explicit routesDir/config paths inside dot or dot-prefixed dirs', () => {
      const cwd = makeTree();
      const roots = computeWatchRoots({
        cwd,
        routesDir: join(cwd, '..evil', 'routes'),
        configPath: join(cwd, '.config', 'vector.config.ts'),
      });

      const byPath = new Map(roots.map((root) => [root.path, root.recursive]));
      // `..evil` and `.config` are skipped by the top-level scan, so the
      // explicit paths must be watched anyway.
      expect(byPath.get(join(cwd, '..evil', 'routes'))).toBe(true);
      expect(byPath.get(join(cwd, '.config'))).toBe(true);
    });

    it('does not fail when cwd is missing', () => {
      const roots = computeWatchRoots({ cwd: '/definitely/not/a/real/vector-dir' });
      expect(roots).toEqual([{ path: '/definitely/not/a/real/vector-dir', recursive: false }]);
    });

    it('watches symlinked top-level directories and skips symlinked files or broken symlinks', () => {
      const cwd = makeTree();
      const sharedRoutes = mkdtempSync(join(tmpdir(), 'vector-shared-routes-'));
      const externalFile = join(sharedRoutes, 'note.txt');
      writeFileSync(externalFile, 'hi');
      tempDirs.push(sharedRoutes);

      // Replace routes with a symlink to an outside directory, add file symlink and broken symlink.
      rmSync(join(cwd, 'routes'), { recursive: true, force: true });
      symlinkSync(sharedRoutes, join(cwd, 'routes'), 'dir');
      symlinkSync(externalFile, join(cwd, 'linked-file'));
      symlinkSync(join(sharedRoutes, 'does-not-exist'), join(cwd, 'dangling-link'));

      const roots = computeWatchRoots({ cwd, routesDir: './routes' });
      const byPath = new Map(roots.map((root) => [root.path, root.recursive]));

      expect(byPath.get(join(cwd, 'routes'))).toBe(true);
      expect(byPath.has(join(cwd, 'linked-file'))).toBe(false);
      expect(byPath.has(join(cwd, 'dangling-link'))).toBe(false);
    });
  });
});
