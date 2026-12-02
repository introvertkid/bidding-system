import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { getQueueToken } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { getCorrelationId } from '../../common/correlation-id/correlation-id.context';
import { crashNow, evalFlags } from '../../common/eval/eval-flags';
import { maskName } from '../../common/utils/mask-name';
import { getMinNextBid, getViewStatus } from '../auctions/auction-view';
import { Auction, AuctionStatus } from '../auctions/entities/auction.entity';
import { AuctionCacheService } from '../cache/auction-cache.service';
import {
  BID_HISTORY_TTL_MS,
  bidHistoryCacheKey,
  ReadThroughCacheService,
} from '../cache/read-through-cache.service';
import { OutboxEvent } from '../outbox/entities/outbox-event.entity';
import {
  AUCTION_EVENTS_QUEUE,
  AuctionEventJob,
  BID_PLACED_EVENT,
  BidPlacedPayload,
} from '../outbox/outbox.constants';
import { AccountStatus, User } from '../users/entities/user.entity';
import { Bid, BidStatus } from './entities/bid.entity';

// Luật chống bắn tỉa: bid trong 1 phút cuối sẽ reset đồng hồ về đúng 1 phút
const ANTI_SNIPER_WINDOW_MS = 60 * 1000;

@Injectable()
export class BidsService {
  private readonly logger = new Logger(BidsService.name);

  constructor(
    private dataSource: DataSource,
    @InjectRepository(Bid)
    private bidsRepository: Repository<Bid>,
    @Optional() private moduleRef?: ModuleRef,
    @Optional() private auctionCache?: AuctionCacheService,
    @Optional() private readCache?: ReadThroughCacheService,
  ) {}

  async placeBid(auctionId: string, bidderId: string, amount: number) {
    const correlationId = getCorrelationId() ?? randomUUID();
    const publishMode = evalFlags.eventPublishMode();

    const placed = await this.dataSource.transaction(async (manager) => {
      // 1. Kiểm tra trạng thái tài khoản
      const bidder = await manager.findOne(User, { where: { id: bidderId } });
      if (!bidder) {
        throw new UnauthorizedException('Người dùng không tồn tại');
      }
      if (bidder.accountStatus === AccountStatus.BANNED) {
        throw new ForbiddenException('Tài khoản của bạn đã bị khóa');
      }

      // Đánh giá K0 (BID_LOCK_MODE=pessimistic): xếp hàng chờ khóa hàng auctions.
      // Câu đọc bên dưới chạy sau khi có khóa nên thấy giá mới nhất, version luôn khớp.
      if (evalFlags.bidLockMode() === 'pessimistic') {
        await manager.query('SELECT 1 FROM auctions WHERE id = $1 FOR UPDATE', [
          auctionId,
        ]);
      }

      // 2. Kiểm tra phiên đấu giá có đang ACTIVE không
      const auction = await manager.findOne(Auction, {
        where: { id: auctionId },
        relations: { product: true },
      });
      if (!auction) {
        throw new NotFoundException(`Không tìm thấy phiên đấu giá với ID ${auctionId}`);
      }

      const now = new Date();
      if (getViewStatus(auction, now) !== 'LIVE') {
        throw new BadRequestException('Phiên đấu giá không trong thời gian diễn ra');
      }
      if (auction.product.sellerId === bidderId) {
        throw new ForbiddenException('Người bán không được đặt giá sản phẩm của mình');
      }
      if (auction.highestBidderId === bidderId) {
        throw new BadRequestException('Bạn đang là người trả giá cao nhất');
      }

      // 3. So sánh amount với giá tối thiểu
      const minAmount = getMinNextBid(auction);
      if (amount < minAmount) {
        throw new BadRequestException(`Giá đặt phải tối thiểu là ${minAmount}`);
      }

      // Anti-sniper: kéo dài thời gian nếu bid rơi vào phút cuối
      const endTime =
        auction.endTime.getTime() - now.getTime() < ANTI_SNIPER_WINDOW_MS
          ? new Date(now.getTime() + ANTI_SNIPER_WINDOW_MS)
          : auction.endTime;

      // 4. Optimistic Locking: chỉ cập nhật nếu version chưa bị người khác thay đổi
      const result = await manager
        .createQueryBuilder()
        .update(Auction)
        .set({
          status: AuctionStatus.ACTIVE,
          currentPrice: amount,
          highestBidderId: bidderId,
          endTime,
          version: () => 'version + 1',
        })
        .where('id = :id AND version = :version', {
          id: auctionId,
          version: auction.version,
        })
        .execute();

      // 5. Có người khác vừa bid nhanh hơn
      if (result.affected === 0) {
        throw new ConflictException(
          'Giá sản phẩm vừa bị người khác thay đổi. Vui lòng tải lại và thử lại!',
        );
      }

      // Lượt bid dẫn đầu trước đó bị vượt mặt
      await manager.update(
        Bid,
        { auctionId, status: BidStatus.VALID },
        { status: BidStatus.OUTBID },
      );

      const bid = await manager.save(
        manager.create(Bid, { auctionId, bidderId, amount, status: BidStatus.VALID }),
      );
      const totalBids = await manager.countBy(Bid, { auctionId });
      const bidderName = maskName(bidder.fullName);

      // 6. Ghi sự kiện cùng transaction; relay sẽ đẩy sang BullMQ để broadcast realtime
      const payload: BidPlacedPayload = {
        auctionId,
        version: auction.version + 1,
        highestBidderId: bidderId,
        productName: auction.product.title,
        previousBidderId: auction.highestBidderId,
        update: {
          auctionId,
          currentPrice: amount,
          minNextBid: amount + Number(auction.bidIncrement),
          highestBidderName: bidderName,
          totalBids,
          endTime: endTime.toISOString(),
          bid: {
            id: bid.id,
            bidderName,
            amount,
            status: BidStatus.VALID,
            createdAt: bid.createdAt.toISOString(),
          },
        },
      };
      // Đánh giá GP3 (EVENT_PUBLISH_MODE=direct): không ghi outbox, publish sau commit
      if (publishMode === 'outbox') {
        await manager.save(
          manager.create(OutboxEvent, {
            correlationId,
            aggregateType: 'AUCTION',
            aggregateId: auctionId,
            eventType: BID_PLACED_EVENT,
            payload,
          }),
        );
      }

      return { bid, endTime, payload };
    });

    const { bid, endTime, payload } = placed;

    // Đánh giá G2d/G3a: chết đúng sau commit, trước khi publish và trước khi lưu kết quả idempotency
    if (evalFlags.crashAfterBidCommit()) {
      await crashNow('after_bid_commit');
    }
    // Cập nhật cache ngay sau commit thay vì chờ outbox (~200 ms), để người đọc thấy giá mới ngay.
    // Không await: lệnh đi trước mọi lượt đọc sau đó trên cùng kết nối Redis nên vẫn đúng thứ tự,
    // và Redis chậm không làm chậm response. Worker cập nhật lại sau cũng vô hại nhờ so version.
    void this.auctionCache?.applyBidPlaced(payload);
    void this.readCache?.forget(bidHistoryCacheKey(auctionId));

    if (publishMode === 'direct') {
      await this.publishDirect(bid.id, correlationId, payload);
    }

    return {
      status: 'success',
      message: 'Placed bid successfully',
      data: { bidId: bid.id, amount, endTime, createdAt: bid.createdAt },
    };
  }

  // Phương án so sánh của GP3: lỗi publish chỉ ghi log, client vẫn nhận 201
  private async publishDirect(
    bidId: string,
    correlationId: string,
    payload: BidPlacedPayload,
  ): Promise<void> {
    try {
      const queue = this.moduleRef?.get<Queue<AuctionEventJob>>(
        getQueueToken(AUCTION_EVENTS_QUEUE),
        { strict: false },
      );
      if (!queue) throw new Error('Không tìm thấy queue auction-events');
      await queue.add(
        BID_PLACED_EVENT,
        { correlationId, payload },
        { jobId: bidId },
      );
    } catch (err) {
      this.logger.error(
        `Publish trực tiếp bid ${bidId} thất bại: ${String(err)}`,
      );
    }
  }

  // G4e: lịch sử bid cache tối đa 2 giây, bị xóa ngay khi có bid mới commit
  async findByAuction(auctionId: string) {
    const load = () => this.loadBidHistory(auctionId);
    return this.readCache
      ? this.readCache.remember(
          bidHistoryCacheKey(auctionId),
          BID_HISTORY_TTL_MS,
          load,
        )
      : load();
  }

  private async loadBidHistory(auctionId: string) {
    const bids = await this.bidsRepository.find({
      where: { auctionId },
      relations: { bidder: true },
      order: { createdAt: 'DESC' },
    });

    return bids.map((bid) => ({
      id: bid.id,
      amount: Number(bid.amount),
      status: bid.status,
      bidderName: maskName(bid.bidder.fullName),
      createdAt: bid.createdAt,
    }));
  }
}

