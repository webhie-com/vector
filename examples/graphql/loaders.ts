// In your own app, import from 'vector-framework/graphql'.
import { defineLoaders, type Loaders } from '../../src/graphql';

export interface ExampleUser {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly passwordHash: string;
}

export const EXAMPLE_USERS: readonly ExampleUser[] = [
  {
    id: 'u1',
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    passwordHash: 'scrypt$hidden-ada-hash',
  },
  {
    id: 'u2',
    name: 'Grace Hopper',
    email: 'grace@example.com',
    passwordHash: 'scrypt$hidden-grace-hash',
  },
];

const usersById = new Map<string, ExampleUser>(EXAMPLE_USERS.map((user) => [user.id, user]));

export function upsertExampleUser(user: ExampleUser): ExampleUser {
  usersById.set(user.id, user);
  return user;
}

/**
 * Request-scoped batching loaders for the GraphQL example.
 * `createSchema({ loaders })` creates fresh isolated instances for every request.
 */
export const exampleLoaders = defineLoaders({
  userById: async (ids: readonly string[]): Promise<readonly (ExampleUser | null)[]> =>
    ids.map((id) => usersById.get(id) ?? null),
});

export type ExampleLoaders = Loaders<typeof exampleLoaders.defs>;
