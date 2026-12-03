import { readFileSync } from 'node:fs';
import { route } from '../../../src';
import { resolveCheckpointAsset } from '../../../src/checkpoint/child-runtime';

// VEC-23 (CKPT-24) fixture: reads published assets through
// `resolveCheckpointAsset`, which maps to `<versionDir>/_materialized` inside a
// spawned checkpoint child (`VECTOR_CHECKPOINT_ASSETS_DIR`).
export const asset = route(
  {
    method: 'GET',
    path: '/asset',
    expose: true,
  },
  async () => ({
    data: JSON.parse(readFileSync(resolveCheckpointAsset('data.json'), 'utf-8')),
    meta: JSON.parse(readFileSync(resolveCheckpointAsset('meta.json'), 'utf-8')),
  })
);
