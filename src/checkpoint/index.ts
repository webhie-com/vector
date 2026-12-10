/**
 * Opt-in checkpoint gateway entrypoint (`vector-framework/checkpoint`).
 *
 * Keeps checkpoint management, packaging, and child-process spawning completely
 * outside `vector-framework/static` so standalone Bun binaries without checkpoints
 * tree-shake all `src/checkpoint/**` code.
 */
import type {
  CheckpointCompileMode,
  CheckpointConfig,
  CheckpointGatewayFactory,
  CheckpointGatewayLike,
  CheckpointGatewayOption,
  ManagedCheckpointGateway,
} from '../types';
import { logger } from '../utils/logger';
import { CheckpointForwarder } from './forwarder';
import { CheckpointGateway } from './gateway';
import { CheckpointManager } from './manager';
import { CheckpointProcessManager } from './process-manager';
import { CheckpointResolver } from './resolver';

/**
 * Creates a managed checkpoint gateway ready to pass into `startVector({ ..., checkpointGateway })`
 * (supported by both `vector-framework` and `vector-framework/static`).
 *
 * Can be called directly with a `CheckpointConfig` or passed as a factory
 * (`checkpointGateway: createCheckpointGateway`) so Vector initializes it lazily
 * from the resolved `config.checkpoint` when checkpoints are enabled.
 *
 * @experimental Passing it to `startVector()` requires `experimental: { checkpoints: true }` in the config.
 */
export function createCheckpointGateway(config?: CheckpointConfig): ManagedCheckpointGateway {
  const manager = new CheckpointManager(config);
  const processManager = new CheckpointProcessManager({
    idleTimeoutMs: config?.idleTimeoutMs,
    maxRunningChildren: config?.maxRunningChildren,
  });
  const resolver = new CheckpointResolver(manager, processManager, {
    versionHeader: config?.versionHeader,
    cacheKeyOverride: config?.cacheKeyOverride,
  });
  const forwarder = new CheckpointForwarder({
    forwardTimeoutMs: config?.forwardTimeoutMs,
  });

  let stopped = false;

  return new CheckpointGateway(resolver, forwarder, processManager, {
    start: async () => {
      if (stopped) {
        return;
      }
      const active = await manager.getActive();
      if (!active || stopped) {
        return;
      }
      try {
        const manifest = await manager.readManifest(active.version);
        if (stopped) {
          return;
        }
        await processManager.spawn(manifest, manager.getStorageDir());
        // VEC-24: keep the active child warm — exempt from the idle stop.
        // "Active" means pre-start + pin; requests still route by header only.
        processManager.pin(active.version);
      } catch (err) {
        if (!stopped) {
          logger.error(`[Checkpoint] Failed to start active checkpoint ${active.version}:`, err);
        }
      }
    },
    stop: async () => {
      stopped = true;
      await processManager.stopAll();
    },
    setDevelopmentMode: (development?: boolean) => {
      processManager.setDevelopmentMode(development);
    },
    setMaxRequestBodySize: (maxRequestBodySize?: number) => {
      processManager.setMaxRequestBodySize(maxRequestBodySize);
    },
  });
}

export type {
  CheckpointCompileMode,
  CheckpointConfig,
  CheckpointGatewayFactory,
  CheckpointGatewayLike,
  CheckpointGatewayOption,
  ManagedCheckpointGateway,
};
