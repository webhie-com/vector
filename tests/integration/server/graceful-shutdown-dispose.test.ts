import { describe, expect, it } from 'bun:test';
import { installGracefulShutdownHandlers } from '../../../src/cli/graceful-shutdown';

describe('installGracefulShutdownHandlers', () => {
  it('returned disposer removes both signal listeners', async () => {
    expect.hasAssertions();
    const registered = new Map<string, Array<() => void>>();
    const on = (event: string, listener: () => void) => {
      registered.set(event, [...(registered.get(event) ?? []), listener]);
    };
    const off = (event: string, listener: () => void) => {
      registered.set(
        event,
        (registered.get(event) ?? []).filter((l) => l !== listener)
      );
    };
    let exits: number[] = [];

    const dispose = installGracefulShutdownHandlers({
      getTarget: () => ({ stop: () => undefined }),
      on,
      off,
      exit: (code) => {
        exits.push(code);
      },
    });

    expect(registered.get('SIGINT')).toHaveLength(1);
    expect(registered.get('SIGTERM')).toHaveLength(1);

    dispose();

    expect(registered.get('SIGINT')).toHaveLength(0);
    expect(registered.get('SIGTERM')).toHaveLength(0);

    // Signals after disposal no longer trigger shutdown.
    exits = [];
    (registered.get('SIGINT') ?? []).forEach((l) => l());
    expect(exits).toEqual([]);
  });
});
