import { ConflictException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AuctionCacheService } from '../cache/auction-cache.service';
import { ReadThroughCacheService } from '../cache/read-through-cache.service';
import { DataSource, Repository } from 'typeorm';
import { correlationStore } from '../../common/correlation-id/correlation-id.context';
import { Auction, AuctionStatus } from '../auctions/entities/auction.entity';
import { OutboxEvent } from '../outbox/entities/outbox-event.entity';
import { BID_PLACED_EVENT } from '../outbox/outbox.constants';
import { AccountStatus } from '../users/entities/user.entity';
import { BidsService } from './bids.service';
import { Bid } from './entities/bid.entity';

describe('BidsService.placeBid', () => {
  let manager: Record<string, jest.Mock>;
  let queryBuilder: Record<string, jest.Mock>;
  let service: BidsService;

  const auction = () => ({
    id: 'a1',
    status: AuctionStatus.ACTIVE,
    startTime: new Date(Date.now() - 60 * 60 * 1000),
    endTime: new Date(Date.now() + 60 * 60 * 1000),
    startingPrice: '100',
    currentPrice: '100',
    bidIncrement: '10',
    highestBidderId: 'u1',
    version: 4,
    product: { title: 'Đồng hồ', sellerId: 'seller' },
  });

  beforeEach(() => {
    queryBuilder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    manager = {
      findOne: jest.fn(async (entity: unknown) =>
        entity === Auction
          ? auction()
          : {
              id: 'u2',
              fullName: 'Trần An',
              accountStatus: AccountStatus.ACTIVE,
            },
      ),
      createQueryBuilder: jest.fn(() => queryBuilder),
      update: jest.fn(),
      create: jest.fn((_entity: unknown, data: object) => data),
      save: jest.fn(async (data: object) => ({
        id: 'bid-1',
        createdAt: new Date('2026-11-04T00:00:00.000Z'),
        ...data,
      })),
      countBy: jest.fn().mockResolvedValue(3),
      query: jest.fn(),
    };
    const dataSource = {
      transaction: jest.fn((work: (m: typeof manager) => Promise<unknown>) =>
        work(manager),
      ),
    };
    service = new BidsService(
      dataSource as unknown as DataSource,
      {} as Repository<Bid>,
    );
  });

  const outboxWrites = () =>
    manager.create.mock.calls.filter(([entity]) => entity === OutboxEvent);

  it('ghi outbox BID_PLACED trong transaction, kèm correlationId và version mới', async () => {
    await correlationStore.run({ correlationId: 'corr-1' }, () =>
      service.placeBid('a1', 'u2', 110),
    );

    expect(outboxWrites()).toHaveLength(1);
    expect(outboxWrites()[0][1]).toMatchObject({
      correlationId: 'corr-1',
      aggregateType: 'AUCTION',
      aggregateId: 'a1',
      eventType: BID_PLACED_EVENT,
      payload: {
        version: 5,
        previousBidderId: 'u1',
        update: { currentPrice: 110, minNextBid: 120, totalBids: 3 },
      },
    });
  });

  it('thua optimistic lock thì không ghi outbox', async () => {
    queryBuilder.execute.mockResolvedValue({ affected: 0 });

    await expect(service.placeBid('a1', 'u2', 110)).rejects.toThrow(
      ConflictException,
    );

    expect(outboxWrites()).toHaveLength(0);
  });

  it('cập nhật cache chi tiết và xóa cache lịch sử bid ngay sau commit', async () => {
    const auctionCache = {
      applyBidPlaced: jest.fn().mockResolvedValue(undefined),
    };
    const readCache = { forget: jest.fn().mockResolvedValue(undefined) };
    let calledInsideTx = false;
    const dataSource = {
      transaction: jest.fn(
        async (work: (m: typeof manager) => Promise<unknown>) => {
          const result = await work(manager);
          calledInsideTx =
            auctionCache.applyBidPlaced.mock.calls.length > 0 ||
            readCache.forget.mock.calls.length > 0;
          return result;
        },
      ),
    };
    service = new BidsService(
      dataSource as unknown as DataSource,
      {} as Repository<Bid>,
      undefined,
      auctionCache as unknown as AuctionCacheService,
      readCache as unknown as ReadThroughCacheService,
    );

    await service.placeBid('a1', 'u2', 110);

    expect(calledInsideTx).toBe(false);
    expect(auctionCache.applyBidPlaced).toHaveBeenCalledWith(
      expect.objectContaining({ auctionId: 'a1', version: 5 }),
    );
    expect(readCache.forget).toHaveBeenCalledWith('cache:auction:a1:bids');
  });

  it('thua optimistic lock thì không đụng tới cache', async () => {
    queryBuilder.execute.mockResolvedValue({ affected: 0 });
    const auctionCache = { applyBidPlaced: jest.fn() };
    const dataSource = {
      transaction: jest.fn((work: (m: typeof manager) => Promise<unknown>) =>
        work(manager),
      ),
    };
    service = new BidsService(
      dataSource as unknown as DataSource,
      {} as Repository<Bid>,
      undefined,
      auctionCache as unknown as AuctionCacheService,
    );

    await expect(service.placeBid('a1', 'u2', 110)).rejects.toThrow(
      ConflictException,
    );

    expect(auctionCache.applyBidPlaced).not.toHaveBeenCalled();
  });

  describe('cờ đánh giá', () => {
    afterEach(() => {
      delete process.env.BID_LOCK_MODE;
      delete process.env.EVENT_PUBLISH_MODE;
    });

    it('mặc định không khóa hàng auctions', async () => {
      await service.placeBid('a1', 'u2', 110);

      expect(manager.query).not.toHaveBeenCalled();
    });

    it('BID_LOCK_MODE=pessimistic khóa hàng auctions trước khi đọc', async () => {
      process.env.BID_LOCK_MODE = 'pessimistic';

      await service.placeBid('a1', 'u2', 110);

      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('FOR UPDATE'),
        ['a1'],
      );
      expect(manager.query.mock.invocationCallOrder[0]).toBeLessThan(
        manager.findOne.mock.invocationCallOrder[1],
      );
    });

    it('EVENT_PUBLISH_MODE=direct không ghi outbox, đẩy job sau commit với jobId = bidId', async () => {
      process.env.EVENT_PUBLISH_MODE = 'direct';
      const queue = { add: jest.fn().mockResolvedValue({}) };
      const moduleRef = { get: jest.fn(() => queue) };
      const dataSource = {
        transaction: jest.fn((work: (m: typeof manager) => Promise<unknown>) =>
          work(manager),
        ),
      };
      service = new BidsService(
        dataSource as unknown as DataSource,
        {} as Repository<Bid>,
        moduleRef as unknown as ModuleRef,
      );

      await service.placeBid('a1', 'u2', 110);

      expect(outboxWrites()).toHaveLength(0);
      expect(queue.add).toHaveBeenCalledWith(
        BID_PLACED_EVENT,
        expect.objectContaining({ payload: expect.anything() }),
        { jobId: 'bid-1' },
      );
    });

    it('EVENT_PUBLISH_MODE=direct publish lỗi thì vẫn trả thành công', async () => {
      process.env.EVENT_PUBLISH_MODE = 'direct';
      const moduleRef = {
        get: jest.fn(() => ({
          add: jest.fn().mockRejectedValue(new Error('redis down')),
        })),
      };
      const dataSource = {
        transaction: jest.fn((work: (m: typeof manager) => Promise<unknown>) =>
          work(manager),
        ),
      };
      service = new BidsService(
        dataSource as unknown as DataSource,
        {} as Repository<Bid>,
        moduleRef as unknown as ModuleRef,
      );

      await expect(service.placeBid('a1', 'u2', 110)).resolves.toMatchObject({
        status: 'success',
      });
    });
  });
});
