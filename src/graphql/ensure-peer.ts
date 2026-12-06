import { requireGraphqlPeer } from './require-peer';

// Dedicated side-effect guard imported first by `src/graphql/index.ts` so the
// optional `graphql` peer check runs before any sibling module evaluation.
requireGraphqlPeer();
