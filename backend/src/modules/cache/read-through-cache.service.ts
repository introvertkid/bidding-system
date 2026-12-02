import { Inject, Injectable, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { evalFlags } from '../../common/eval/eval-flags';
import { REDIS_CLIENT } from '../../common/redis/redis.module';

/**
 * Cache đọc xuyên cho các endpoint danh sách (G4e): lưu JSON trong Redis với TTL ngắn.
 * - Dữ liệu cũ tối đa bằng TTL, kể cả khi có ghi chen giữa (lượt đọc cũ ghi đè sau lệnh xóa).
 * - Nhiều lượt miss cùng lúc trong một process chỉ gọi loader một lần (chống dồn tải như G4d).
 * - Redis lỗi thì rơi về loader, không làm hỏng luồng đọc.
 */
@Injectable()
export class ReadThroughCacheService {
  private readonly logger = new Logger(ReadThroughCacheService.name);
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async remember<T>(
    key: string,
    ttlMs: number,
    load: () => Promise<T>,
  ): Promise<T> {
    if (!evalFlags.cacheEnabled()) return load();

    const cached = await this.read<T>(key);
    if (cached !== undefined) return cached;

    const running = this.inflight.get(key) as Promise<T> | undefined;
    if (running) return running;

    const loading = (async () => {
      const value = await load();
      await this.write(key, value, ttlMs);
      return value;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, loading);
    return loading;
  }

  async forget(key: string): Promise<void> {
    try {
      await this.redis.del(key);
    } catch (err) {
      this.logger.warn(`Không xóa được cache ${key}: ${String(err)}`);
    }
  }

  private async read<T>(key: string): Promise<T | undefined> {
    try {
      const raw = await this.redis.get(key);
      return raw === null ? undefined : (JSON.parse(raw) as T);
    } catch (err) {
      this.logger.warn(`Không đọc được cache ${key}: ${String(err)}`);
      return undefined;
    }
  }

  private async write(key: string, value: unknown, ttlMs: number) {
    try {
      await this.redis.set(key, JSON.stringify(value), 'PX', ttlMs);
    } catch (err) {
      this.logger.warn(`Không ghi được cache ${key}: ${String(err)}`);
    }
  }
}

export const AUCTION_LIST_CACHE_KEY = 'cache:auctions:list';
export const AUCTION_LIST_TTL_MS = 1_000;
export const bidHistoryCacheKey = (auctionId: string) =>
  `cache:auction:${auctionId}:bids`;
export const BID_HISTORY_TTL_MS = 2_000;
