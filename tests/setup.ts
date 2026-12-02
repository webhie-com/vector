// Preload for `bun test` (see bunfig.toml): keep library logs out of a green run.
// Tests that assert logging set `VECTOR_LOG_LEVEL` themselves or use a capturing sink.
process.env.VECTOR_LOG_LEVEL ??= 'silent';
