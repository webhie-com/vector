import type { CheckpointCompressionCodec } from '../types';
import { decompressBytes } from './compressor';

/**
 * Default asset decompression worker count: bounds materialization concurrency
 * and only instantiated when a manifest actually contains gzip assets (CKPT-24).
 */
export const DEFAULT_ASSET_WORKER_COUNT = 4;

/**
 * In-thread gzip decompression facade (the pre-VEC-4 `Worker` pool was removed by
 * 4b91c2b; `Bun.gunzipSync` is faster for these small blobs). `created` counts
 * instantiations so callers and tests can assert zero workers are spawned for
 * gzip-free manifests (CKPT-24).
 */
export class CheckpointWorkerDecompressor {
  /** Total instantiations since process start; `0` for manifests without gzip assets. */
  static created = 0;

  readonly concurrency: number;

  constructor(concurrency: number = DEFAULT_ASSET_WORKER_COUNT) {
    this.concurrency = Math.max(1, Math.floor(concurrency));
    CheckpointWorkerDecompressor.created += 1;
  }

  decompress(bytes: Uint8Array, codec: CheckpointCompressionCodec = 'gzip', maxOutputLength?: number): Uint8Array {
    return decompressBytes(bytes, codec, maxOutputLength);
  }
}
