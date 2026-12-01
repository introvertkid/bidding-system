import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  SetMetadata,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';

export const RATE_LIMIT_META_KEY = 'rate_limit_options';

export type RateLimitOptions = {
  limit: number;
  windowMs: number;
  keyPrefix: string;
  keyBy: 'user' | 'ip' | 'ip+email';
};

export const RateLimit = (options: RateLimitOptions) =>
  SetMetadata(RATE_LIMIT_META_KEY, options);

type MemoryBucket = { count: number; expiresAt: number };

/**
 * Guard giới hạn tần suất (B4): dùng Redis INCR + PEXPIRE khi sẵn sàng,
 * fallback sang bộ nhớ cục bộ nếu Redis mất kết nối; tắt được qua RATE_LIMIT_ENABLED=false.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly memoryBuckets = new Map<string, MemoryBucket>();

  constructor(
    private readonly reflector: Reflector,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: Redis,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const enabled =
      this.configService?.get<string>('RATE_LIMIT_ENABLED') ??
      process.env.RATE_LIMIT_ENABLED;
    if (enabled === 'false') {
      return true;
    }

    const options = this.reflector.getAllAndOverride<RateLimitOptions>(
      RATE_LIMIT_META_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!options) {
      return true;
    }

    const req = context.switchToHttp().getRequest();
    const res = context.switchToHttp().getResponse();
    const key = this.buildKey(req, options);
    const { count, ttlMs } = await this.incrementCounter(key, options.windowMs);

    if (count > options.limit) {
      const retryAfterSec = Math.max(1, Math.ceil(ttlMs / 1000));
      if (typeof res?.setHeader === 'function') {
        res.setHeader('Retry-After', String(retryAfterSec));
      }
      throw new HttpException(
        'Quá nhiều yêu cầu, vui lòng thử lại sau',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }

  private buildKey(req: any, options: RateLimitOptions): string {
    const ip = String(
      req?.ip || req?.socket?.remoteAddress || 'unknown',
    ).trim();

    if (options.keyBy === 'user') {
      const userId = req?.user?.id;
      return userId
        ? `rl:${options.keyPrefix}:u:${userId}`
        : `rl:${options.keyPrefix}:ip:${ip}`;
    }

    if (options.keyBy === 'ip+email') {
      const email = String(req?.body?.email ?? '')
        .trim()
        .toLowerCase();
      return `rl:${options.keyPrefix}:ie:${ip}:${email}`;
    }

    return `rl:${options.keyPrefix}:ip:${ip}`;
  }

  private async incrementCounter(
    key: string,
    windowMs: number,
  ): Promise<{ count: number; ttlMs: number }> {
    if (this.redis && this.redis.status === 'ready') {
      try {
        const count = await this.redis.incr(key);
        if (count === 1) {
          await this.redis.pexpire(key, windowMs);
        }
        const ttlMs = await this.redis.pttl(key);
        return { count, ttlMs: ttlMs > 0 ? ttlMs : windowMs };
      } catch {
        // Fallback sang bộ nhớ cục bộ nếu Redis lỗi giữa chừng
      }
    }

    const now = Date.now();
    const existing = this.memoryBuckets.get(key);
    if (!existing || existing.expiresAt <= now) {
      this.memoryBuckets.set(key, { count: 1, expiresAt: now + windowMs });
      if (this.memoryBuckets.size > 10_000) {
        this.pruneExpired(now);
      }
      return { count: 1, ttlMs: windowMs };
    }

    existing.count += 1;
    return { count: existing.count, ttlMs: Math.max(1, existing.expiresAt - now) };
  }

  private pruneExpired(now: number): void {
    for (const [k, bucket] of this.memoryBuckets.entries()) {
      if (bucket.expiresAt <= now) {
        this.memoryBuckets.delete(k);
      }
    }
  }
}
