import { Redis } from 'ioredis';
import { ReadThroughCacheService } from './read-through-cache.service';

describe('ReadThroughCacheService', () => {
  let store: Map<string, string>;
  let redis: { get: jest.Mock; set: jest.Mock; del: jest.Mock };
  let cache: ReadThroughCacheService;

  beforeEach(() => {
    store = new Map();
    redis = {
      get: jest.fn(async (key: string) => store.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      }),
      del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    };
    cache = new ReadThroughCacheService(redis as unknown as Redis);
  });

  afterEach(() => {
    delete process.env.CACHE_ENABLED;
  });

  it('miss thì gọi loader và ghi kèm TTL; lần sau đọc từ cache', async () => {
    const load = jest.fn().mockResolvedValue([{ id: 1 }]);

    await expect(cache.remember('k', 1000, load)).resolves.toEqual([{ id: 1 }]);
    await expect(cache.remember('k', 1000, load)).resolves.toEqual([{ id: 1 }]);

    expect(load).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith('k', '[{"id":1}]', 'PX', 1000);
  });

  it('nhiều lượt miss cùng lúc chỉ gọi loader một lần', async () => {
    let finish: (v: string) => void = () => undefined;
    const load = jest.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );

    const reads = Array.from({ length: 50 }, () =>
      cache.remember('k', 1000, load),
    );
    await new Promise((resolve) => setImmediate(resolve));
    finish('v');

    await expect(Promise.all(reads)).resolves.toEqual(Array(50).fill('v'));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('loader lỗi thì lượt sau được thử lại', async () => {
    const load = jest
      .fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce('ok');

    await expect(cache.remember('k', 1000, load)).rejects.toThrow('db down');
    await expect(cache.remember('k', 1000, load)).resolves.toBe('ok');
  });

  it('Redis lỗi thì rơi về loader, không ném lỗi', async () => {
    redis.get.mockRejectedValue(new Error('down'));
    redis.set.mockRejectedValue(new Error('down'));

    await expect(cache.remember('k', 1000, async () => 'db')).resolves.toBe(
      'db',
    );
  });

  it('CACHE_ENABLED=false thì luôn gọi loader, không chạm Redis', async () => {
    process.env.CACHE_ENABLED = 'false';
    const load = jest.fn().mockResolvedValue('db');

    await cache.remember('k', 1000, load);
    await cache.remember('k', 1000, load);

    expect(load).toHaveBeenCalledTimes(2);
    expect(redis.get).not.toHaveBeenCalled();
  });

  it('forget xóa key', async () => {
    store.set('k', '"v"');

    await cache.forget('k');

    expect(store.has('k')).toBe(false);
  });
});
