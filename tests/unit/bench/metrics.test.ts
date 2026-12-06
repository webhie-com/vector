import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { CPUMonitor, MetricsCollector } from '../../../bench/utils/metrics';

describe('bench/utils/metrics', () => {
  const restoreFns: Array<() => void> = [];

  afterEach(() => {
    while (restoreFns.length > 0) {
      restoreFns.pop()?.();
    }
  });

  describe('CPUMonitor', () => {
    it('records per-interval deltas instead of summing cumulative CPU usage quadratically', () => {
      // Simulate process.cpuUsage() advancing by 5ms user + 1ms system (6ms total) per sample.
      const readings: NodeJS.CpuUsage[] = [
        { user: 100_000, system: 20_000 }, // start()
        { user: 105_000, system: 21_000 }, // +6ms
        { user: 110_000, system: 22_000 }, // +6ms
        { user: 115_000, system: 23_000 }, // +6ms
        { user: 120_000, system: 24_000 }, // +6ms
        { user: 125_000, system: 25_000 }, // +6ms
      ];
      let idx = 0;
      const cpuSpy = spyOn(process, 'cpuUsage').mockImplementation(() => {
        const reading = readings[idx] ?? readings[readings.length - 1]!;
        idx += 1;
        return reading;
      });
      restoreFns.push(() => cpuSpy.mockRestore());

      const monitor = new CPUMonitor();
      monitor.start();
      for (let i = 0; i < 5; i += 1) {
        monitor.sample();
      }

      const metrics = monitor.getMetrics();
      // Non-quadratic total: 5 * 6ms = 30ms (quadratic bug summed 6+12+18+24+30 = 90ms).
      expect(metrics.samples).toEqual([6, 6, 6, 6, 6]);
      expect(metrics.totalCPUTime).toBe(30);
      expect(metrics.averageCPUTime).toBe(6);
      expect(metrics.maxCPUTime).toBe(6);
    });

    it('tracks non-uniform interval deltas and maxCPUTime accurately', () => {
      const readings: NodeJS.CpuUsage[] = [
        { user: 10_000, system: 5_000 },
        { user: 12_000, system: 6_000 }, // +3ms
        { user: 22_000, system: 8_000 }, // +12ms
        { user: 25_000, system: 8_000 }, // +3ms
      ];
      let idx = 0;
      const cpuSpy = spyOn(process, 'cpuUsage').mockImplementation(() => {
        const reading = readings[idx] ?? readings[readings.length - 1]!;
        idx += 1;
        return reading;
      });
      restoreFns.push(() => cpuSpy.mockRestore());

      const monitor = new CPUMonitor();
      monitor.start();
      monitor.sample();
      monitor.sample();
      monitor.sample();

      const metrics = monitor.getMetrics();
      expect(metrics.samples).toEqual([3, 12, 3]);
      expect(metrics.totalCPUTime).toBe(18);
      expect(metrics.averageCPUTime).toBe(6);
      expect(metrics.maxCPUTime).toBe(12);
    });

    it('returns zero metrics when sample() is called before start() or never called', () => {
      const monitor = new CPUMonitor();
      monitor.sample();
      expect(monitor.getMetrics()).toEqual({
        totalCPUTime: 0,
        averageCPUTime: 0,
        maxCPUTime: 0,
        samples: [],
      });

      monitor.start();
      expect(monitor.getMetrics()).toEqual({
        totalCPUTime: 0,
        averageCPUTime: 0,
        maxCPUTime: 0,
        samples: [],
      });
    });
  });

  describe('MetricsCollector', () => {
    it('guards against zero requests and zero duration without producing NaN or Infinity', () => {
      const nowSpy = spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      restoreFns.push(() => nowSpy.mockRestore());

      const collector = new MetricsCollector();

      // Before start()
      const unstarted = collector.getMetrics();
      expect(unstarted.duration).toBe(0);
      expect(unstarted.throughput).toBe(0);
      expect(unstarted.errorRate).toBe(0);
      expect(Number.isFinite(unstarted.throughput)).toBe(true);
      expect(Number.isFinite(unstarted.errorRate)).toBe(true);

      // Zero duration + zero requests
      collector.start();
      collector.stop();
      const emptyZeroDuration = collector.getMetrics();
      expect(emptyZeroDuration.duration).toBe(0);
      expect(emptyZeroDuration.throughput).toBe(0);
      expect(emptyZeroDuration.errorRate).toBe(0);

      // Zero duration + non-zero requests (previously produced Infinity throughput)
      collector.recordResponse(5, 200);
      collector.recordError(new Error('timeout'));
      const nonEmptyZeroDuration = collector.getMetrics();
      expect(nonEmptyZeroDuration.duration).toBe(0);
      expect(nonEmptyZeroDuration.throughput).toBe(0);
      expect(nonEmptyZeroDuration.errorRate).toBe(50);
      expect(Number.isFinite(nonEmptyZeroDuration.throughput)).toBe(true);
    });

    it('guards against zero requests over a positive duration', () => {
      let now = 1_700_000_000_000;
      const nowSpy = spyOn(Date, 'now').mockImplementation(() => now);
      restoreFns.push(() => nowSpy.mockRestore());

      const collector = new MetricsCollector();
      collector.start();
      now += 2000;
      collector.stop();

      const metrics = collector.getMetrics();
      expect(metrics.duration).toBe(2000);
      expect(metrics.totalRequests).toBe(0);
      expect(metrics.throughput).toBe(0);
      expect(metrics.errorRate).toBe(0);
      expect(Number.isNaN(metrics.errorRate)).toBe(false);
    });

    it('computes throughput, errorRate, and response-time stats for normal runs', () => {
      let now = 1_700_000_000_000;
      const nowSpy = spyOn(Date, 'now').mockImplementation(() => now);
      restoreFns.push(() => nowSpy.mockRestore());

      const collector = new MetricsCollector();
      collector.start();
      collector.recordResponse(10, 200);
      collector.recordResponse(20, 201);
      collector.recordResponse(30, 500);
      collector.recordError(new Error('ECONNRESET'));
      now += 2000;
      collector.stop();

      const metrics = collector.getMetrics();
      expect(metrics.totalRequests).toBe(4);
      expect(metrics.successfulRequests).toBe(2);
      expect(metrics.failedRequests).toBe(2);
      expect(metrics.duration).toBe(2000);
      expect(metrics.throughput).toBe(2);
      expect(metrics.errorRate).toBe(50);
      expect(metrics.minResponseTime).toBe(10);
      expect(metrics.maxResponseTime).toBe(30);
      expect(metrics.averageResponseTime).toBe(20);
    });
  });
});
