import { Controller, Get, NotFoundException, OnModuleDestroy, Query } from '@nestjs/common';
import { IntervalHistogram, monitorEventLoopDelay } from 'node:perf_hooks';

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns < 0) return 0;
  return Number((ns / 1e6).toFixed(3));
}

function bytesToMb(bytes: number): number {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

/**
 * Exposes Event Loop Lag and Node.js memory metrics for evaluation runs when
 * EVAL_METRICS_ENABLED=true. Disabled (404) by default in normal environments.
 */
@Controller('api/v1/health')
export class EvalMetricsController implements OnModuleDestroy {
  private readonly histogram: IntervalHistogram | null;

  constructor() {
    if (process.env.EVAL_METRICS_ENABLED === 'true') {
      this.histogram = monitorEventLoopDelay({ resolution: 20 });
      this.histogram.enable();
    } else {
      this.histogram = null;
    }
  }

  onModuleDestroy(): void {
    this.histogram?.disable();
  }

  @Get('metrics')
  getMetrics(@Query('reset') reset?: string) {
    if (process.env.EVAL_METRICS_ENABLED !== 'true' || !this.histogram) {
      throw new NotFoundException();
    }

    const h = this.histogram;
    const mem = process.memoryUsage();
    const hasSamples = h.count > 0;

    const payload = {
      timestamp: new Date().toISOString(),
      uptimeSec: Number(process.uptime().toFixed(2)),
      eventLoopLag: {
        samples: h.count,
        minMs: hasSamples ? nsToMs(h.min) : 0,
        meanMs: hasSamples ? nsToMs(h.mean) : 0,
        p50Ms: hasSamples ? nsToMs(h.percentile(50)) : 0,
        p95Ms: hasSamples ? nsToMs(h.percentile(95)) : 0,
        p99Ms: hasSamples ? nsToMs(h.percentile(99)) : 0,
        maxMs: hasSamples ? nsToMs(h.max) : 0,
      },
      memory: {
        rssBytes: mem.rss,
        heapTotalBytes: mem.heapTotal,
        heapUsedBytes: mem.heapUsed,
        externalBytes: mem.external,
        rssMb: bytesToMb(mem.rss),
        heapTotalMb: bytesToMb(mem.heapTotal),
        heapUsedMb: bytesToMb(mem.heapUsed),
        externalMb: bytesToMb(mem.external),
      },
    };

    if (reset === '1' || reset === 'true') {
      h.reset();
    }

    return payload;
  }
}
