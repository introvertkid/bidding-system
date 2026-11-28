import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Optional } from '@nestjs/common';
import { Job } from 'bullmq';
import { DataSource } from 'typeorm';
import { correlationStore } from '../../common/correlation-id/correlation-id.context';
import { evalFlags } from '../../common/eval/eval-flags';
import { AuctionGateway } from '../bids/auction.gateway';
import { AuctionCacheService } from '../cache/auction-cache.service';
import {
  AUCTION_EVENTS_QUEUE,
  AuctionEventJob,
  BidPlacedPayload,
} from './outbox.constants';

/**
 * Consumer của queue auction-events. Worker chạy ngoài request nên phải khôi phục
 * correlationId từ job, log ở đây mới nối được với log của API.
 */
@Processor(AUCTION_EVENTS_QUEUE)
export class AuctionEventsProcessor extends WorkerHost {
  private readonly logger = new Logger(AuctionEventsProcessor.name);

  constructor(
    private readonly auctionGateway: AuctionGateway,
    private readonly auctionCache: AuctionCacheService,
    @Optional() private readonly dataSource?: DataSource,
  ) {
    super();
  }

  async process(job: Job<AuctionEventJob>): Promise<void> {
    const { correlationId, payload } = job.data;
    await correlationStore.run({ correlationId }, async () => {
      await this.maybeDelay();
      this.logger.log(`Xử lý ${job.name} của phiên ${payload.auctionId}`);
      await this.handleBidPlaced(payload);
      await this.recordProcessed(payload);
    });
  }

  // Đánh giá G1a: chèn độ trễ cho một phần job
  private async maybeDelay() {
    const delayMs = evalFlags.workerDelayMs();
    if (delayMs > 0 && Math.random() < evalFlags.workerDelayRatio()) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  // Đánh giá GP3: đếm sự kiện mất và trùng bằng bảng eval_processed_events (script đo tự tạo bảng)
  private async recordProcessed(payload: BidPlacedPayload) {
    const bidId = payload.update?.bid?.id;
    if (!evalFlags.recordProcessedEvents() || !this.dataSource || !bidId)
      return;
    try {
      await this.dataSource.query(
        'INSERT INTO eval_processed_events (bid_id, processed_at) VALUES ($1, clock_timestamp())',
        [bidId],
      );
    } catch (err) {
      this.logger.warn(`Không ghi được eval_processed_events: ${String(err)}`);
    }
  }

  private async handleBidPlaced(payload: BidPlacedPayload) {
    await this.auctionCache.applyBidPlaced(payload);
    this.auctionGateway.emitAuctionUpdated(payload.update);
    if (
      payload.previousBidderId &&
      payload.previousBidderId !== payload.highestBidderId
    ) {
      this.auctionGateway.emitOutbid(payload.previousBidderId, {
        auctionId: payload.auctionId,
        productName: payload.productName,
        currentPrice: payload.update.currentPrice,
      });
    }
  }
}
