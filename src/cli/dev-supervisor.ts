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

const SIGNAL_EXIT_CODES: Record<SignalEvent, number> = {
  SIGINT: 130,
  SIGTERM: 143,
};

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
  const stopPromises = new WeakMap<SupervisorChild, Promise<ExitOutcome>>();

  const tryKill = (target: SupervisorChild, signal: NodeJS.Signals | number): void => {
    try {
      target.kill(signal);
    } catch {
      // Child may have already exited or signal delivery failed.
    }
  };

  const stopChild = (target: SupervisorChild, signal: NodeJS.Signals): Promise<ExitOutcome> => {
    const inFlight = stopPromises.get(target);
    if (inFlight) {
      return inFlight;
    }

    const promise = (async (): Promise<ExitOutcome> => {
      tryKill(target, signal);
      const outcome = await waitForExit(target, childExitTimeoutMs);

      if (!outcome.exited) {
        logger.warn(
          `[vector] dev child (pid ${target.pid ?? '?'}) did not exit within ${childExitTimeoutMs}ms; sending SIGKILL`
        );
        tryKill(target, 9);
        return await waitForExit(target, childExitTimeoutMs);
      }

      return outcome;
    })();

    stopPromises.set(target, promise);
    return promise;
  };

  const spawnChild = (): void => {
    let next: SupervisorChild;
    try {
      next = deps.spawn([deps.execPath, deps.scriptPath, ...deps.args], {
        cwd: deps.cwd,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        env: { ...process.env, [CHILD_ENV_FLAG]: '1' },
      });
    } catch (error) {
      child = null;
      logger.error('[vector] Failed to spawn dev child:', error);
      return;
    }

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
        } catch (error) {
          logger.error('[vector] Failed to reload dev child:', error);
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

  let exited = false;

  const killAllLiveChildren = (): void => {
    for (const stray of liveChildren) {
      tryKill(stray, 9);
    }
  };

  const finishExit = (code: number): void => {
    if (exited) {
      return;
    }
    exited = true;
    deps.offSignal('SIGINT', onSigint);
    deps.offSignal('SIGTERM', onSigterm);
    deps.exit(code);
  };

  const handleSignal = (signal: SignalEvent): void => {
    if (shuttingDown) {
      // Second signal during shutdown: force-kill all live children immediately so none are orphaned.
      killAllLiveChildren();
      finishExit(SIGNAL_EXIT_CODES[signal]);
      return;
    }
    shuttingDown = true;
    // From here on, another signal is a second one (Bun merges signals that arrive before this runs).
    logger.info('[vector] Stopping... press Ctrl+C again to force');

    if (reloadTimeout) {
      clearTimeout(reloadTimeout);
      reloadTimeout = null;
    }
    closeWatchers();

    void (async () => {
      let code = SIGNAL_EXIT_CODES[signal];
      try {
        const current = child;
        const reloading = current ? stopPromises.get(current) : undefined;
        if (reloading) {
          code = (await reloading).code ?? code;
        } else if (current) {
          // The child enforces its own `shutdownTimeoutMs` (exiting 1 when it runs out), so wait for it
          // however long that is; a second signal kills it (above). Forwarding is needed for
          // `kill <supervisor-pid>`; a child that also got the signal from the terminal ignores the repeat.
          tryKill(current, signal);
          code = await current.exited.catch(() => 1);
        }
      } catch (error) {
        logger.error('[vector] Error while stopping dev child:', error);
      }

      // A previous restart may have given up on a child whose `exited`
      // promise never settled; make sure no untracked child outlives us.
      killAllLiveChildren();
      finishExit(code);
    })();
  };

  const onSigint = () => handleSignal('SIGINT');
  const onSigterm = () => handleSignal('SIGTERM');

  deps.onSignal('SIGINT', onSigint);
  deps.onSignal('SIGTERM', onSigterm);

  spawnChild();
}
