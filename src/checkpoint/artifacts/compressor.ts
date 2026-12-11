import { gunzipSync } from 'node:zlib';
import type { CheckpointCompressionCodec } from '../types';

export const DEFAULT_ASSET_CODEC: CheckpointCompressionCodec = 'gzip';
export const DEFAULT_MAX_ASSET_BYTES = 64 * 1024 * 1024;

function asArrayBufferUint8Array(input: Uint8Array): Uint8Array<ArrayBuffer> {
  if (input.buffer instanceof ArrayBuffer) {
    return input as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(input);
}

export function compressBytes(input: Uint8Array, codec: CheckpointCompressionCodec = DEFAULT_ASSET_CODEC): Uint8Array {
  switch (codec) {
    case 'none':
      return new Uint8Array(input);
    case 'gzip':
      return Bun.gzipSync(asArrayBufferUint8Array(input));
    default:
      throw new Error(`Unsupported compression codec: ${codec}`);
  }
}

/**
 * Kept (CKPT-25 deviation): used by `materializer.ts` (in-thread fallback) and
 * `worker-decompressor.ts`; the audit's "unused" premise predates VEC-41.
 */
export function decompressBytes(
  input: Uint8Array,
  codec: CheckpointCompressionCodec = DEFAULT_ASSET_CODEC,
  maxOutputLength: number = DEFAULT_MAX_ASSET_BYTES
): Uint8Array {
  const limit =
    Number.isFinite(maxOutputLength) && maxOutputLength >= 0 ? Math.floor(maxOutputLength) : DEFAULT_MAX_ASSET_BYTES;
  switch (codec) {
    case 'none':
      if (input.byteLength > limit) {
        throw new Error(`Checkpoint asset exceeds maximum size limit of ${limit} bytes`);
      }
      return new Uint8Array(input);
    case 'gzip':
      try {
        const output = gunzipSync(asArrayBufferUint8Array(input), { maxOutputLength: Math.max(1, limit) });
        if (output.byteLength > limit) {
          throw new Error(`Checkpoint asset exceeds maximum decompressed size limit of ${limit} bytes`);
        }
        return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
      } catch (error) {
        const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
        if (error instanceof RangeError || code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(`Checkpoint asset exceeds maximum decompressed size limit of ${limit} bytes`, {
            cause: error,
          });
        }
        throw error;
      }
    default:
      throw new Error(`Unsupported compression codec: ${codec}`);
  }
}
