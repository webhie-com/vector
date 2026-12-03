import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { VectorServer } from '../../../src/core/server';
import { getVectorInstance, Vector } from '../../../src/core/vector';

describe('startup hook', () => {
  let startSpy: ReturnType<typeof spyOn<typeof VectorServer.prototype, 'start'>>;

  beforeEach(() => {
    Vector.resetInstance();
    startSpy = spyOn(VectorServer.prototype, 'start').mockImplementation(async () => ({ port: 3000 }) as any);
  });

  afterEach(() => {
    startSpy.mockRestore();
    Vector.resetInstance();
  });

  it('runs startup before server start', async () => {
    expect.hasAssertions();
    let startupComplete = false;
    let startCalled = false;

    startSpy.mockImplementation(async () => {
      startCalled = true;
      expect(startupComplete).toBe(true);
      return { port: 3000 } as any;
    });

    const vector = getVectorInstance();
    await vector.startServer({
      autoDiscover: false,
      startup: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        startupComplete = true;
      },
    });

    expect(startCalled).toBe(true);
    vector.stop();
  });

  it('bubbles startup errors and skips server start', async () => {
    expect.hasAssertions();
    let startCalled = false;

    startSpy.mockImplementation(async () => {
      startCalled = true;
      return { port: 3000 } as any;
    });

    const vector = getVectorInstance();
    await expect(
      vector.startServer({
        autoDiscover: false,
        startup: async () => {
          throw new Error('startup failed');
        },
      })
    ).rejects.toThrow('startup failed');

    expect(startCalled).toBe(false);
    vector.stop();
  });
});
