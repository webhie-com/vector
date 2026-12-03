throw new Error('simulated route import failure (VEC-15 fixture)');

// The throw above is the fixture's purpose; the export documents the shape and never runs.
// oxlint-disable-next-line no-unreachable -- intentional VEC-15 import-failure fixture
export default async () => new Response('never served');
