import { NotFoundException } from '@nestjs/common';
import { EvalMetricsController } from './eval-metrics.controller';

describe('EvalMetricsController', () => {
  const prevEnv = process.env.EVAL_METRICS_ENABLED;

  afterEach(() => {
    if (prevEnv === undefined) {
      delete process.env.EVAL_METRICS_ENABLED;
    } else {
      process.env.EVAL_METRICS_ENABLED = prevEnv;
    }
  });

  it('throws NotFoundException when EVAL_METRICS_ENABLED is not true', () => {
    delete process.env.EVAL_METRICS_ENABLED;
    const controller = new EvalMetricsController();
    try {
      expect(() => controller.getMetrics()).toThrow(NotFoundException);
    } finally {
      controller.onModuleDestroy();
    }
  });

  it('returns eventLoopLag and memory metrics when EVAL_METRICS_ENABLED=true', () => {
    process.env.EVAL_METRICS_ENABLED = 'true';
    const controller = new EvalMetricsController();
    try {
      const result = controller.getMetrics('1');
      expect(result).toHaveProperty('timestamp');
      expect(typeof result.uptimeSec).toBe('number');
      expect(result.eventLoopLag).toEqual(
        expect.objectContaining({
          samples: expect.any(Number),
          minMs: expect.any(Number),
          meanMs: expect.any(Number),
          p50Ms: expect.any(Number),
          p95Ms: expect.any(Number),
          p99Ms: expect.any(Number),
          maxMs: expect.any(Number),
        }),
      );
      expect(result.memory).toEqual(
        expect.objectContaining({
          rssBytes: expect.any(Number),
          heapUsedBytes: expect.any(Number),
          rssMb: expect.any(Number),
          heapUsedMb: expect.any(Number),
        }),
      );
    } finally {
      controller.onModuleDestroy();
    }
  });
});
