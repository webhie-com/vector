import type { FSWatcher } from 'node:fs';
import { logger } from '../utils/logger';
import {
  computeWatchRoots,
  decideUnknownChangeReload,
  shouldTrackKnownFilenameChange,
  UNKNOWN_FILENAME_EVENT_COOLDOWN_MS,
} from './watch-reload-policy';

export const RELOAD_DEBOUNCE_MS = 500;
export const CHILD_EXIT_TIMEOUT_MS = 5000;
export const CHILD_ENV_FLAG = 'VECTOR_DEV_CHILD';

type SignalEvent = 'SIGINT' | 'SIGTERM';

export interface SupervisorChild {
  pid?: number;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  exited: Promise<number>;
}

export interface SupervisorWatchOptions {
  recursive?: boolean;
}

export interface SupervisorDeps {
  spawn: (command: string[], options: Record<string, unknown>) => SupervisorChild;
  watch: (
    path: string,
    options: SupervisorWatchOptions,
    listener: (eventType: string, filename: string | null) => void
  ) => FSWatcher;
  execPath: string;
  scriptPath: string;
  args: string[];
  cwd: string;
  routesDir?: string;
  configPath?: string;
  onSignal: (event: SignalEvent, listener: () => void) => void;
  offSignal: (event: SignalEvent, listener: () => void) => void;
  exit: (code: number) => void;
  debounceMs?: number;
  childExitTimeoutMs?: number;
}

interface ExitOutcome {
  exited: boolean;
  code: number | null;
}

function waitForExit(child: SupervisorChild, timeoutMs: number): Promise<ExitOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ exited: false, code: null });
      }
    }, timeoutMs);

    child.exited.then(
      (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ exited: true, code });
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ exited: true, code: 1 });
        }
      }
    );
  });
}

export async function runDevSupervisor(deps: SupervisorDeps): Promise<void> {
  const debounceMs = deps.debounceMs ?? RELOAD_DEBOUNCE_MS;
  const childExitTimeoutMs = deps.childExitTimeoutMs ?? CHILD_EXIT_TIMEOUT_MS;

  let child: SupervisorChild | null = null;
  let isRestarting = false;
  let shuttingDown = false;
  let reloadTimeout: ReturnType<typeof setTimeout> | null = null;
  const changedFiles = new Set<string>();
  let pendingUnknownChange = false;
  let unknownChangeCooldownUntil = 0;

  const openWatchers: Array<{ close: () => void }> = [];
  const liveChildren = new Set<SupervisorChild>();

  const stopChild = async (target: SupervisorChild, signal: NodeJS.Signals): Promise<ExitOutcome> => {
    target.kill(signal);
    const outcome = await waitForExit(target, childExitTimeoutMs);

    if (!outcome.exited) {
      logger.warn(
        `[vector] dev child (pid ${target.pid ?? '?'}) did not exit within ${childExitTimeoutMs}ms; sending SIGKILL`
      );
      target.kill(9);
      return await waitForExit(target, childExitTimeoutMs);
    }

    return outcome;
  };

  const spawnChild = (): void => {
    const next = deps.spawn([deps.execPath, deps.scriptPath, ...deps.args], {
      cwd: deps.cwd,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
      env: { ...process.env, [CHILD_ENV_FLAG]: '1' },
    });

    child = next;
    liveChildren.add(next);
    logger.info(`[vector] dev child started${next.pid ? ` (pid ${next.pid})` : ''}`);

    void next.exited.then(
      (code) => {
        liveChildren.delete(next);
        if (shuttingDown) {
          return;
        }
        if (child === next) {
          child = null;
        }
        logger.info(`[vector] dev child exited with code ${code}; waiting for a file change to start a new one`);
      },
      (error: unknown) => {
        liveChildren.delete(next);
        if (shuttingDown) {
          return;
        }
        if (child === next) {
          child = null;
        }
        logger.error('[vector] dev child exited with an error:', error);
      }
    );
  };

  const scheduleReload = (): void => {
    if (reloadTimeout) {
      clearTimeout(reloadTimeout);
    }

    reloadTimeout = setTimeout(() => {
      reloadTimeout = null;

      if (shuttingDown) {
        return;
      }

      // If a restart is in-flight, keep the intent and try again shortly.
      if (isRestarting) {
        scheduleReload();
        return;
      }

      if (changedFiles.size === 0 && !pendingUnknownChange) {
        return;
      }

      isRestarting = true;
      changedFiles.clear();
      pendingUnknownChange = false;

      void (async () => {
        try {
          const current = child;
          if (current) {
            await stopChild(current, 'SIGTERM');
          }

          if (shuttingDown) {
            return;
          }

          child = null;
          spawnChild();
        } finally {
          isRestarting = false;

          // If anything changed while restarting, trigger another pass.
          if (!shuttingDown && (changedFiles.size > 0 || pendingUnknownChange)) {
            scheduleReload();
          }
        }
      })();
    }, debounceMs);
  };

  const handleFileEvent = (eventType: string, filename: string | null): void => {
    if (shuttingDown) {
      return;
    }

    if (!filename) {
      // Some platforms/watch backends emit null filenames for create/rename.
      // Keep fallback reload behavior but throttle noisy unknown-path bursts.
      const decision = decideUnknownChangeReload({
        eventType,
        pendingUnknownChange,
        now: Date.now(),
        cooldownUntil: unknownChangeCooldownUntil,
        cooldownMs: UNKNOWN_FILENAME_EVENT_COOLDOWN_MS,
      });
      pendingUnknownChange = decision.nextPendingUnknownChange;
      unknownChangeCooldownUntil = decision.nextCooldownUntil;

      if (decision.shouldSchedule) {
        scheduleReload();
      }
      return;
    }

    if (shouldTrackKnownFilenameChange(filename)) {
      changedFiles.add(filename);
      scheduleReload();
    }
  };

  const closeWatchers = (): void => {
    for (const watcher of openWatchers.splice(0)) {
      try {
        watcher.close();
      } catch {
        // Watcher already closed; nothing to do.
      }
    }
  };

  const roots = computeWatchRoots({
    cwd: deps.cwd,
    routesDir: deps.routesDir,
    configPath: deps.configPath,
  });

  for (const root of roots) {
    try {
      const watcher = deps.watch(root.path, { recursive: root.recursive }, handleFileEvent);

      let errorLogged = false;
      watcher.on('error', (error: unknown) => {
        if (errorLogged) {
          return;
        }
        errorLogged = true;
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`[vector] File watcher for ${root.path} failed (${message}); other paths are still watched`);
        try {
          watcher.close();
        } catch {
          // Already closed.
        }
      });

      openWatchers.push(watcher);
    } catch {
      logger.warn(`[vector] Warning: File watching not available for ${root.path}`);
    }
  }

  const handleSignal = (signal: SignalEvent): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    if (reloadTimeout) {
      clearTimeout(reloadTimeout);
      reloadTimeout = null;
    }
    closeWatchers();
    deps.offSignal('SIGINT', onSigint);
    deps.offSignal('SIGTERM', onSigterm);

    void (async () => {
      const current = child;
      let code = 0;
      if (current) {
        const outcome = await stopChild(current, signal);
        code = outcome.code ?? 0;
      }

      // A previous restart may have given up on a child whose `exited`
      // promise never settled; make sure no untracked child outlives us.
      for (const stray of liveChildren) {
        try {
          stray.kill(9);
        } catch {
          // Already exited.
        }
      }

      deps.exit(code);
    })();
  };

  const onSigint = () => handleSignal('SIGINT');
  const onSigterm = () => handleSignal('SIGTERM');

  deps.onSignal('SIGINT', onSigint);
  deps.onSignal('SIGTERM', onSigterm);

  spawnChild();
}
