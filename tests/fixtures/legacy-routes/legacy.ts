import type { LegacyRouteEntry } from '../../../src/types';

// Legacy tuple route entry ([method, regex, handlers, path]) for VEC-14 deprecation testing.
export const legacy: LegacyRouteEntry = ['GET', /^\/legacy$/, [async () => new Response('legacy')], '/legacy'];
