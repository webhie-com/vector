import { describe, expect, it } from 'bun:test';
import {
  compressBytes,
  DEFAULT_ASSET_CODEC,
  DEFAULT_MAX_ASSET_BYTES,
  decompressBytes,
} from '../../../src/checkpoint/artifacts/compressor';
import type { CheckpointCompressionCodec } from '../../../src/checkpoint/types';

const SUPPORTED_CODECS: CheckpointCompressionCodec[] = ['none', 'gzip'];

describe('compressor (compressBytes / decompressBytes)', () => {
  it('defaults to the gzip codec', () => {
    expect(DEFAULT_ASSET_CODEC).toBe('gzip');

    const data = new TextEncoder().encode('vector-default-codec');
    const compressed = compressBytes(data);
    expect(decompressBytes(compressed)).toEqual(data);
    // gzip frames start with the 0x1f 0x8b magic bytes; `none` would not.
    expect(compressed[0]).toBe(0x1f);
    expect(compressed[1]).toBe(0x8b);
  });

  for (const codec of SUPPORTED_CODECS) {
    it(`round-trips ${codec} for typical, empty and binary payloads`, () => {
      const payloads = [
        new Uint8Array(0),
        new TextEncoder().encode('a'),
        new TextEncoder().encode('x'.repeat(100_000)),
        Uint8Array.from([0, 1, 2, 253, 254, 255]),
      ];

      for (const data of payloads) {
        const compressed = compressBytes(data, codec);
        expect(decompressBytes(compressed, codec)).toEqual(data);
      }
    });
  }

  it('returns a defensive copy without re-encoding for `none`', () => {
    const data = new TextEncoder().encode('input-bytes');
    const output = compressBytes(data, 'none');

    expect(output).not.toBe(data); // normalized defensive copy
    expect(output).toEqual(data);
  });

  it('produces real gzip frames for the gzip codec', () => {
    const data = new TextEncoder().encode('hello vector');
    const compressed = compressBytes(data, 'gzip');

    expect(compressed.byteLength).toBeGreaterThan(0);
    expect(compressed.subarray(0, 2)).toEqual(new Uint8Array([0x1f, 0x8b]));
  });

  it('throws for unsupported codecs on both directions', () => {
    const data = new TextEncoder().encode('payload');
    const bogus = 'br' as CheckpointCompressionCodec;

    expect(() => compressBytes(data, bogus)).toThrow('Unsupported compression codec: br');
    expect(() => decompressBytes(data, bogus)).toThrow('Unsupported compression codec: br');
  });

  it('handles ArrayBuffer subarray views and SharedArrayBuffer-backed inputs (VEC-84)', () => {
    const full = new TextEncoder().encode('prefix-payload-data-suffix');
    const slice = full.subarray(7, 19); // 'payload-data'
    const compressedSlice = compressBytes(slice, 'gzip');
    expect(decompressBytes(compressedSlice, 'gzip')).toEqual(slice);

    const shared = new SharedArrayBuffer(slice.byteLength);
    const sharedView = new Uint8Array(shared);
    sharedView.set(slice);
    const compressedShared = compressBytes(sharedView, 'gzip');
    expect(decompressBytes(compressedShared, 'gzip')).toEqual(slice);
    expect(decompressBytes(sharedView, 'none')).toEqual(slice);
  });

  it('caps gzip and plain decompression output at maxOutputLength without expanding oversized payloads', () => {
    expect(DEFAULT_MAX_ASSET_BYTES).toBe(64 * 1024 * 1024);

    // 256 KiB of zeros compresses to < 1 KiB (gzip bomb shape)
    const bombPayload = new Uint8Array(256 * 1024);
    const compressedBomb = compressBytes(bombPayload, 'gzip');
    expect(compressedBomb.byteLength).toBeLessThan(1024);

    const limit = 64 * 1024;
    expect(() => decompressBytes(compressedBomb, 'gzip', limit)).toThrow(
      `Checkpoint asset exceeds maximum decompressed size limit of ${limit} bytes`
    );
    // Exact limit succeeds.
    expect(decompressBytes(compressedBomb, 'gzip', bombPayload.byteLength).byteLength).toBe(bombPayload.byteLength);

    // maxOutputLength = 0 accepts empty gzip payloads and rejects non-empty ones.
    const emptyGz = compressBytes(new Uint8Array(0), 'gzip');
    expect(decompressBytes(emptyGz, 'gzip', 0)).toEqual(new Uint8Array(0));
    const oneByteGz = compressBytes(new Uint8Array([42]), 'gzip');
    expect(() => decompressBytes(oneByteGz, 'gzip', 0)).toThrow(
      'Checkpoint asset exceeds maximum decompressed size limit of 0 bytes'
    );

    // Plain ('none') codec also enforces maxOutputLength.
    expect(() => decompressBytes(new Uint8Array(17), 'none', 16)).toThrow(
      'Checkpoint asset exceeds maximum size limit of 16 bytes'
    );

    // Corrupt gzip input rethrows the underlying zlib error (not masked as size limit).
    expect(() => decompressBytes(new Uint8Array([0x00, 0x01, 0x02, 0x03]), 'gzip', 1024)).toThrow();

    // Non-finite or negative maxOutputLength falls back to DEFAULT_MAX_ASSET_BYTES.
    const small = new TextEncoder().encode('ok');
    expect(decompressBytes(compressBytes(small, 'gzip'), 'gzip', -1)).toEqual(small);
    expect(decompressBytes(compressBytes(small, 'gzip'), 'gzip', Number.NaN)).toEqual(small);
  });
});
