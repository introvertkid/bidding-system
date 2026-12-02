import { Queue } from 'bullmq';
import { DataSource } from 'typeorm';
import { OutboxEvent, OutboxStatus } from './entities/outbox-event.entity';
import { OutboxRelayService } from './outbox-relay.service';

describe('OutboxRelayService', () => {
  let queue: { add: jest.Mock; getBackend: jest.Mock };
  let queueClient: { status: string };
  let queryBuilder: Record<string, jest.Mock>;
  let manager: { createQueryBuilder: jest.Mock; save: jest.Mock };
  let service: OutboxRelayService;
  let dataSource: { transaction: jest.Mock; query: jest.Mock };

  const pendingEvent = (overrides: Partial<OutboxEvent> = {}) =>
    ({
      id: 'event-1',
      correlationId: 'corr-1',
      eventType: 'BID_PLACED',
      payload: { auctionId: 'a1' },
      status: OutboxStatus.PENDING,
      retryCount: 0,
      ...overrides,
    }) as OutboxEvent;

  beforeEach(() => {
    queryBuilder = {
      setLock: jest.fn().mockReturnThis(),
      setOnLocked: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    };
    manager = {
      createQueryBuilder: jest.fn(() => queryBuilder),
      save: jest.fn(),
    };
    queueClient = { status: 'ready' };
    queue = {
      add: jest.fn().mockResolvedValue({}),
      getBackend: jest.fn(() => ({ client: Promise.resolve(queueClient) })),
    };
    dataSource = {
      transaction: jest.fn((work: (m: typeof manager) => Promise<void>) =>
        work(manager),
      ),
      query: jest.fn(),
    };
    service = new OutboxRelayService(
      dataSource as unknown as DataSource,
      queue as unknown as Queue,
    );
  });

  it('khóa bằng SKIP LOCKED và đẩy job với jobId = outbox.id', async () => {
    const event = pendingEvent();
    queryBuilder.getMany.mockResolvedValue([event]);

    await service.relayPendingEvents();

    expect(queryBuilder.setOnLocked).toHaveBeenCalledWith('skip_locked');
    expect(queue.add).toHaveBeenCalledWith(
      'BID_PLACED',
      { correlationId: 'corr-1', payload: { auctionId: 'a1' } },
      { jobId: 'event-1' },
    );
    expect(event.status).toBe(OutboxStatus.PUBLISHED);
    expect(event.processedAt).toBeInstanceOf(Date);
    expect(manager.save).toHaveBeenCalledWith(OutboxEvent, [event]);
  });

  it('đẩy lỗi thì giữ PENDING và tăng retry_count', async () => {
    const event = pendingEvent();
    queryBuilder.getMany.mockResolvedValue([event]);
    queue.add.mockRejectedValue(new Error('boom'));

    await service.relayPendingEvents();

    expect(event.status).toBe(OutboxStatus.PENDING);
    expect(event.retryCount).toBe(1);
  });

  it('hết số lần retry thì chuyển FAILED', async () => {
    const event = pendingEvent({ retryCount: 4 });
    queryBuilder.getMany.mockResolvedValue([event]);
    queue.add.mockRejectedValue(new Error('boom'));

    await service.relayPendingEvents();

    expect(event.status).toBe(OutboxStatus.FAILED);
  });

  it('kết nối của queue chưa sẵn sàng thì bỏ qua lượt quét, không tốn retry', async () => {
    queueClient.status = 'reconnecting';

    await service.relayPendingEvents();

    expect(manager.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('không chồng lượt quét khi lượt trước chưa xong', async () => {
    let finish: (events: OutboxEvent[]) => void = () => undefined;
    queryBuilder.getMany.mockReturnValue(
      new Promise<OutboxEvent[]>((resolve) => {
        finish = resolve;
      }),
    );

    const first = service.relayPendingEvents();
    await new Promise((resolve) => setImmediate(resolve));
    await service.relayPendingEvents();
    finish([]);
    await first;

    expect(manager.createQueryBuilder).toHaveBeenCalledTimes(1);
  });

  it('dọn PUBLISHED cũ theo lô cho tới khi hết, không đụng FAILED', async () => {
    dataSource.query
      .mockResolvedValueOnce([[], 5000])
      .mockResolvedValueOnce([[], 3]);

    await expect(service.cleanupPublishedEvents()).resolves.toBe(5003);

    expect(dataSource.query).toHaveBeenCalledTimes(2);
    const [sql, params] = dataSource.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('DELETE FROM outbox_events');
    expect(params[0]).toBe(OutboxStatus.PUBLISHED);
  });

  it('lỗi khi dọn thì chỉ ghi log', async () => {
    dataSource.query.mockRejectedValue(new Error('db down'));

    await expect(service.cleanupPublishedEvents()).resolves.toBe(0);
  });
});
