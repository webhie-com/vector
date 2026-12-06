import type { CheckpointCompressionCodec } from '../types';

export const DEFAULT_ASSET_CODEC: CheckpointCompressionCodec = 'gzip';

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
  codec: CheckpointCompressionCodec = DEFAULT_ASSET_CODEC
): Uint8Array {
  switch (codec) {
    case 'none':
      return new Uint8Array(input);
    case 'gzip':
      return Bun.gunzipSync(asArrayBufferUint8Array(input));
    default:
      throw new Error(`Unsupported compression codec: ${codec}`);
  }
}
