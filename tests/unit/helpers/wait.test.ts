import { describe, expect, it } from 'bun:test';
import { waitFor } from '../../helpers/wait';

describe('waitFor', () => {
  it('resolves when the condition flips within the timeout', async () => {
    expect.hasAssertions();
    let ready = false;
    const timer = setTimeout(() => {
      ready = true;
    }, 20);

    await expect(waitFor(() => ready, { timeoutMs: 2000 })).resolves.toBeUndefined();
    clearTimeout(timer);
  });

  it('resolves immediately when the condition is already true', async () => {
    await expect(waitFor(() => true, { timeoutMs: 50 })).resolves.toBeUndefined();
  });

  it('resolves when an async condition eventually returns true', async () => {
    let checks = 0;
    await expect(
      waitFor(
        async () => {
          checks += 1;
          return checks >= 3;
        },
        { timeoutMs: 2000, intervalMs: 1 }
      )
    ).resolves.toBeUndefined();
    expect(checks).toBeGreaterThanOrEqual(3);
  });

  it('rejects with a descriptive error after the timeout', async () => {
    await expect(waitFor(() => false, { timeoutMs: 30, intervalMs: 5 })).rejects.toThrow(
      /waitFor: condition was not met within 30ms/
    );
  });

  it('reports the last condition error when the timeout elapses', async () => {
    await expect(
      waitFor(
        () => {
          throw new Error('probe failed');
        },
        { timeoutMs: 30, intervalMs: 5 }
      )
    ).rejects.toThrow(/last condition error: Error: probe failed/);
  });
});
