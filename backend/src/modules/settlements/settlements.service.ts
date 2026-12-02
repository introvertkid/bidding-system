import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DataSource,
  EntityManager,
  In,
  LessThanOrEqual,
  Repository,
} from 'typeorm';
import { maskName } from '../../common/utils/mask-name';
import { Auction, AuctionStatus } from '../auctions/entities/auction.entity';
import { AuctionCacheService } from '../cache/auction-cache.service';
import { AuctionGateway } from '../bids/auction.gateway';
import { Bid, BidStatus } from '../bids/entities/bid.entity';
import { DepositsService } from '../deposits/deposits.service';
import { Deposit, DepositStatus } from '../deposits/entities/deposit.entity';
import { Invoice, InvoiceStatus } from '../invoices/entities/invoice.entity';
import { AccountStatus, User } from '../users/entities/user.entity';
import { Offer, OfferStatus } from './entities/offer.entity';
import { Settlement, SettlementStatus } from './entities/settlement.entity';

const DEFAULT_INVOICE_DUE_MS = 3 * 24 * 60 * 60 * 1000;
const DEFAULT_OFFER_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SETTLEMENT_POLL_MS = 5000;
const SAGA_BEFORE_COMMIT_CRASH = 'saga_before_commit';
const INTERVAL_NAMES = [
  'settlement:closeExpiredAuctions',
  'settlement:handleOverdueInvoices',
  'settlement:handleExpiredOffers',
] as const;

@Injectable()
export class SettlementsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SettlementsService.name);
  private isClosingAuctions = false;
  private isProcessingOverdue = false;
  private isProcessingExpiredOffers = false;
  private readonly fallbackTimers: NodeJS.Timeout[] = [];

  constructor(
    @InjectRepository(Settlement)
    private readonly settlementsRepository: Repository<Settlement>,
    @InjectRepository(Offer)
    private readonly offersRepository: Repository<Offer>,
    @InjectRepository(Auction)
    private readonly auctionsRepository: Repository<Auction>,
    @InjectRepository(Invoice)
    private readonly invoicesRepository: Repository<Invoice>,
    private readonly depositsService: DepositsService,
    private readonly auctionGateway: AuctionGateway,
    private readonly dataSource: DataSource,
    @Optional()
    private readonly configService?: ConfigService,
    @Optional()
    private readonly schedulerRegistry?: SchedulerRegistry,
    @Optional()
    private readonly auctionCache?: AuctionCacheService,
  ) {}

  /**
   * G4f: bước Saga nào sửa hàng auctions thì phải xóa cache chi tiết phiên.
   * Đẩy vào postCommitEmits để chỉ xóa sau commit, tránh lượt đọc chen giữa nạp lại dữ liệu cũ.
   */
  private invalidateAuctionCacheAfterCommit(
    auctionId: string,
    postCommitEmits?: Array<() => void>,
  ): void {
    const invalidate = () => {
      void this.auctionCache?.invalidate(auctionId);
    };
    if (postCommitEmits) {
      postCommitEmits.push(invalidate);
    } else {
      invalidate();
    }
  }

  onModuleInit(): void {
    const pollMs = this.getSettlementPollMs();
    if (pollMs <= 0) {
      this.logger.warn(
        `SETTLEMENT_POLL_MS=${pollMs}: tắt quét định kỳ Saga để phục vụ kiểm thử thủ công`,
      );
      return;
    }

    this.registerPollInterval(INTERVAL_NAMES[0], pollMs, () => {
      void this.closeExpiredAuctions();
    });
    this.registerPollInterval(INTERVAL_NAMES[1], pollMs, () => {
      void this.handleOverdueInvoices();
    });
    this.registerPollInterval(INTERVAL_NAMES[2], pollMs, () => {
      void this.handleExpiredOffers();
    });
  }

  onModuleDestroy(): void {
    for (const name of INTERVAL_NAMES) {
      if (this.schedulerRegistry?.doesExist('interval', name)) {
        this.schedulerRegistry.deleteInterval(name);
      }
    }
    while (this.fallbackTimers.length > 0) {
      const timer = this.fallbackTimers.pop();
      if (timer) clearInterval(timer);
    }
  }

  private registerPollInterval(
    name: string,
    pollMs: number,
    callback: () => void,
  ): void {
    if (this.schedulerRegistry?.doesExist('interval', name)) {
      this.schedulerRegistry.deleteInterval(name);
    }
    const timer = setInterval(callback, pollMs);
    if (this.schedulerRegistry) {
      this.schedulerRegistry.addInterval(name, timer);
    } else {
      this.fallbackTimers.push(timer);
    }
  }

  private getPositiveMsConfig(key: string, fallback: number): number {
    const raw = this.configService?.get<string | number>(key) ?? process.env[key];
    if (raw === undefined || raw === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  private getSettlementPollMs(): number {
    const raw =
      this.configService?.get<string | number>('SETTLEMENT_POLL_MS') ??
      process.env.SETTLEMENT_POLL_MS;
    if (raw === undefined || raw === '') return DEFAULT_SETTLEMENT_POLL_MS;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0
      ? parsed
      : DEFAULT_SETTLEMENT_POLL_MS;
  }

  private getInvoiceDueMs(): number {
    return this.getPositiveMsConfig('INVOICE_DUE_MS', DEFAULT_INVOICE_DUE_MS);
  }

  private getOfferTtlMs(): number {
    return this.getPositiveMsConfig('OFFER_TTL_MS', DEFAULT_OFFER_TTL_MS);
  }

  /**
   * Phục vụ kịch bản G5c (docs/evaluation_plan.md):
   * Khi CRASH_POINT=saga_before_commit, thoát tiến trình ngay sau khi đã phát
   * thông báo realtime qua Socket.IO nhưng trước khi transaction PostgreSQL commit.
   * Ghi dấu stepKey vào tệp tạm để khi container tự khởi động lại (restart: always),
   * lần chạy phục hồi kế tiếp của cùng bước không lặp vô hạn mà commit được DB.
   */
  private async maybeCrashBeforeCommit(stepKey: string): Promise<void> {
    const crashPoint =
      this.configService?.get<string>('CRASH_POINT') ?? process.env.CRASH_POINT;
    if (crashPoint !== SAGA_BEFORE_COMMIT_CRASH) return;

    const crashAlways =
      (this.configService?.get<string>('CRASH_ALWAYS') ??
        process.env.CRASH_ALWAYS) === 'true';
    const seenFile =
      this.configService?.get<string>('CRASH_SEEN_FILE') ??
      process.env.CRASH_SEEN_FILE ??
      join(tmpdir(), 'bidding-saga-before-commit.seen');

    if (!crashAlways && existsSync(seenFile)) {
      const seen = new Set(
        readFileSync(seenFile, 'utf8')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
      );
      if (seen.has(stepKey)) {
        return;
      }
    }

    if (!crashAlways) {
      appendFileSync(seenFile, `${stepKey}\n`, { encoding: 'utf8', flag: 'a' });
    }

    const flushMs = this.getPositiveMsConfig('CRASH_FLUSH_MS', 25);
    await new Promise((resolve) => setTimeout(resolve, flushMs));

    this.logger.error(
      `[EVAL CRASH_POINT=saga_before_commit] Thoát tiến trình trước khi commit tại bước ${stepKey}`,
    );
    process.exit(1);
  }

  /**
   * CRON 1: Đóng phiên đấu giá khi hết thời gian (end_time < now)
   * Quét các phiên ACTIVE đã hết hạn:
   * - Có người thắng: ENDED + tạo Invoice + lưu Settlement + hoàn cọc người thua
   * - Không ai bid: FAILED + hoàn cọc (nếu có ai cọc mà không bid)
   */
  async closeExpiredAuctions(): Promise<void> {
    if (this.isClosingAuctions) return;
    this.isClosingAuctions = true;

    try {
      const now = new Date();
      const expiredAuctions = await this.auctionsRepository.find({
        where: {
          status: In([AuctionStatus.ACTIVE, AuctionStatus.UPCOMING]),
          endTime: LessThanOrEqual(now),
        },
        relations: { product: true },
      });

      if (!expiredAuctions.length) return;

      this.logger.log(
        `[Saga Settlement] Phát hiện ${expiredAuctions.length} phiên đã hết giờ cần chốt`,
      );

      for (const auction of expiredAuctions) {
        await this.settleExpiredAuction(auction);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger.error(
        `Lỗi trong tiến trình closeExpiredAuctions: ${error.message}`,
        error.stack,
      );
    } finally {
      this.isClosingAuctions = false;
    }
  }

  /**
   * Xử lý chốt 1 phiên đấu giá hết hạn
   */
  async settleExpiredAuction(auction: Auction): Promise<void> {
    const postCommitEmits: Array<() => void> = [];

    await this.dataSource.transaction(async (manager) => {
      // Khóa hàng phiên đấu giá trong transaction để chống chạy đè giữa nhiều replica & chống anti-sniper
      const freshAuction = await manager
        .createQueryBuilder(Auction, 'auction')
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .where('auction.id = :id', { id: auction.id })
        .getOne();

      if (!freshAuction) return;
      if (
        freshAuction.status !== AuctionStatus.ACTIVE &&
        freshAuction.status !== AuctionStatus.UPCOMING
      ) {
        return;
      }
      if (freshAuction.endTime && freshAuction.endTime > new Date()) {
        // Phiên vừa được gia hạn bởi anti-sniper bid trước khi transaction này khóa được hàng
        return;
      }

      const hasWinner = Boolean(freshAuction.highestBidderId);

      if (hasWinner) {
        // 1. Chuyển trạng thái phiên sang ENDED và tăng version để chặn bid đồng thời qua optimistic lock
        this.invalidateAuctionCacheAfterCommit(
          freshAuction.id,
          postCommitEmits,
        );
        await manager.update(
          Auction,
          { id: freshAuction.id },
          {
            status: AuctionStatus.ENDED,
            version: Number(freshAuction.version ?? 1) + 1,
          },
        );

        // Tìm bid chiến thắng
        const winningBid = await manager.findOne(Bid, {
          where: {
            auctionId: freshAuction.id,
            bidderId: freshAuction.highestBidderId,
            status: BidStatus.VALID,
          },
          order: { amount: 'DESC' },
        });

        const winner = await manager.findOne(User, {
          where: { id: freshAuction.highestBidderId },
        });
        const winnerName = winner?.fullName
          ? maskName(winner.fullName)
          : undefined;

        // 2. Tạo hóa đơn cho người trúng đấu giá (thời hạn mặc định 3 ngày, cấu hình được qua INVOICE_DUE_MS)
        const dueDate = new Date(Date.now() + this.getInvoiceDueMs());
        let invoice = await manager.findOne(Invoice, {
          where: {
            auctionId: freshAuction.id,
            winnerId: freshAuction.highestBidderId,
            status: InvoiceStatus.PENDING,
          },
        });

        if (!invoice) {
          invoice = manager.create(Invoice, {
            auctionId: freshAuction.id,
            winnerId: freshAuction.highestBidderId,
            amount: freshAuction.currentPrice,
            status: InvoiceStatus.PENDING,
            dueDate,
          });
          invoice = await manager.save(Invoice, invoice);
        }

        // 3. Khởi tạo bản ghi Saga Settlement
        let settlement = await manager.findOne(Settlement, {
          where: { auctionId: freshAuction.id },
        });

        if (!settlement) {
          settlement = manager.create(Settlement, {
            auctionId: freshAuction.id,
            winnerId: freshAuction.highestBidderId,
            winningBidId: winningBid?.id ?? null,
            status: SettlementStatus.INVOICE_PENDING,
            step: 'INITIAL_INVOICE',
          });
        } else {
          settlement.winnerId = freshAuction.highestBidderId;
          settlement.winningBidId = winningBid?.id ?? null;
          settlement.status = SettlementStatus.INVOICE_PENDING;
          settlement.step = 'INITIAL_INVOICE';
        }
        await manager.save(Settlement, settlement);

        // 4. Hoàn trả tiền cọc cho tất cả những người tham gia bị thua
        await manager
          .createQueryBuilder()
          .update(Deposit)
          .set({ status: DepositStatus.REFUNDED })
          .where('auction_id = :auctionId', { auctionId: freshAuction.id })
          .andWhere('user_id != :winnerId', {
            winnerId: freshAuction.highestBidderId,
          })
          .andWhere('status = :heldStatus', { heldStatus: DepositStatus.HELD })
          .execute();

        const createdInvoice = invoice;
        // 5. Xếp lịch phát thông báo realtime CHỈ SAU KHI transaction commit (xóa bỏ phantom notification G5c)
        postCommitEmits.push(() => {
          this.auctionGateway.emitAuctionEnded(freshAuction.id, {
            auctionId: freshAuction.id,
            status: 'ENDED',
            winnerName,
            finalPrice: Number(freshAuction.currentPrice),
          });
          this.auctionGateway.emitInvoiceCreated(freshAuction.highestBidderId, {
            invoiceId: createdInvoice.id,
            auctionId: freshAuction.id,
            amount: Number(createdInvoice.amount),
            dueDate: createdInvoice.dueDate.toISOString(),
          });
        });

        this.logger.log(
          `Phiên ${freshAuction.id} đã ENDED thành công, người thắng: ${freshAuction.highestBidderId}, tạo hóa đơn: ${invoice.id}`,
        );
        await this.maybeCrashBeforeCommit(`settle:${freshAuction.id}`);
      } else {
        // Không ai tham gia bid -> FAILED
        this.invalidateAuctionCacheAfterCommit(
          freshAuction.id,
          postCommitEmits,
        );
        await manager.update(
          Auction,
          { id: freshAuction.id },
          {
            status: AuctionStatus.FAILED,
            version: Number(freshAuction.version ?? 1) + 1,
          },
        );

        let settlement = await manager.findOne(Settlement, {
          where: { auctionId: freshAuction.id },
        });

        if (!settlement) {
          settlement = manager.create(Settlement, {
            auctionId: freshAuction.id,
            status: SettlementStatus.FAILED,
            step: 'COMPLETED',
            failureReason: 'NO_BIDS',
          });
        } else {
          settlement.status = SettlementStatus.FAILED;
          settlement.step = 'COMPLETED';
          settlement.failureReason = 'NO_BIDS';
        }
        await manager.save(Settlement, settlement);

        // Hoàn cọc nếu có ai đã cọc nhưng không bid
        await manager
          .createQueryBuilder()
          .update(Deposit)
          .set({ status: DepositStatus.REFUNDED })
          .where('auction_id = :auctionId', { auctionId: freshAuction.id })
          .andWhere('status = :heldStatus', { heldStatus: DepositStatus.HELD })
          .execute();

        postCommitEmits.push(() => {
          this.auctionGateway.emitAuctionEnded(freshAuction.id, {
            auctionId: freshAuction.id,
            status: 'FAILED',
          });
        });

        this.logger.log(
          `Phiên ${freshAuction.id} kết thúc FAILED do không có lượt đặt giá nào.`,
        );
        await this.maybeCrashBeforeCommit(`settle:${freshAuction.id}`);
      }
    });

    for (const emit of postCommitEmits) {
      emit();
    }
  }

  /**
   * CRON 2: Xử lý quá hạn thanh toán (Saga Compensating Transaction)
   * Quét hóa đơn PENDING có due_date < now:
   * 1. Hủy hóa đơn (CANCELED)
   * 2. Tịch thu cọc người thắng (FORFEITED)
   * 3. Ghi nhận vi phạm người dùng (tùy chính sách: có thể cấm hoặc ghi log vi phạm)
   * 4. Tìm Á quân (Runner-up) hợp lệ gửi offer
   * 5. Nếu không còn ai -> Chuyển phiên sang FAILED
   */
  async handleOverdueInvoices(): Promise<void> {
    if (this.isProcessingOverdue) return;
    this.isProcessingOverdue = true;

    try {
      const now = new Date();
      const overdueInvoices = await this.invoicesRepository.find({
        where: {
          status: InvoiceStatus.PENDING,
          dueDate: LessThanOrEqual(now),
        },
        relations: { auction: { product: true } },
      });

      if (!overdueInvoices.length) return;

      this.logger.warn(
        `[Saga Settlement] Phát hiện ${overdueInvoices.length} hóa đơn quá hạn cần xử lý bù trừ`,
      );

      for (const invoice of overdueInvoices) {
        await this.handleSingleOverdueInvoice(invoice);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger.error(
        `Lỗi trong tiến trình handleOverdueInvoices: ${error.message}`,
        error.stack,
      );
    } finally {
      this.isProcessingOverdue = false;
    }
  }

  /**
   * Xử lý bù trừ cho 1 hóa đơn quá hạn
   */
  async handleSingleOverdueInvoice(invoice: Invoice): Promise<void> {
    const postCommitEmits: Array<() => void> = [];

    await this.dataSource.transaction(async (manager) => {
      const freshInvoice = await manager
        .createQueryBuilder(Invoice, 'invoice')
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .where('invoice.id = :id', { id: invoice.id })
        .getOne();

      if (!freshInvoice || freshInvoice.status !== InvoiceStatus.PENDING) {
        return;
      }
      if (freshInvoice.dueDate > new Date()) {
        return;
      }

      // 1. Hủy hóa đơn
      freshInvoice.status = InvoiceStatus.CANCELED;
      await manager.save(Invoice, freshInvoice);

      // 2. Tịch thu tiền cọc người thắng (phạt vi phạm)
      await manager.update(
        Deposit,
        {
          auctionId: freshInvoice.auctionId,
          userId: freshInvoice.winnerId,
          status: DepositStatus.HELD,
        },
        { status: DepositStatus.FORFEITED },
      );

      // 3. Ghi nhận vi phạm tài khoản người thắng
      const violator = await manager.findOne(User, {
        where: { id: freshInvoice.winnerId },
      });
      if (violator) {
        this.logger.warn(
          `Ghi nhận vi phạm quá hạn thanh toán đối với user ${violator.email} (${violator.id}) tại phiên ${freshInvoice.auctionId}`,
        );
        // Tùy chính sách hệ thống: giảm điểm uy tín
        const newScore = Math.max(0, Number(violator.ratingScore) - 1.0);
        await manager.update(
          User,
          { id: violator.id },
          { ratingScore: newScore },
        );
      }

      // 4. Tìm kiếm Á quân (Runner-up) kế tiếp
      await this.findAndInviteNextRunnerUp(
        manager,
        freshInvoice.auctionId,
        invoice.auction?.product?.title,
        postCommitEmits,
      );
    });

    for (const emit of postCommitEmits) {
      emit();
    }
  }

  /**
   * CRON 3: Xử lý quá hạn lời mời mua cho Runner-up
   */
  async handleExpiredOffers(): Promise<void> {
    if (this.isProcessingExpiredOffers) return;
    this.isProcessingExpiredOffers = true;

    try {
      const now = new Date();
      const expiredOffers = await this.offersRepository.find({
        where: {
          status: OfferStatus.PENDING,
          expiresAt: LessThanOrEqual(now),
        },
        relations: { auction: { product: true } },
      });

      if (!expiredOffers.length) return;

      this.logger.log(
        `[Saga Settlement] Phát hiện ${expiredOffers.length} lời mời mua bị quá hạn`,
      );

      for (const offer of expiredOffers) {
        const postCommitEmits: Array<() => void> = [];
        await this.dataSource.transaction(async (manager) => {
          const freshOffer = await manager
            .createQueryBuilder(Offer, 'offer')
            .setLock('pessimistic_write')
            .setOnLocked('skip_locked')
            .where('offer.id = :id', { id: offer.id })
            .getOne();

          if (!freshOffer || freshOffer.status !== OfferStatus.PENDING) {
            return;
          }
          if (freshOffer.expiresAt && freshOffer.expiresAt > new Date()) {
            return;
          }

          freshOffer.status = OfferStatus.EXPIRED;
          await manager.save(Offer, freshOffer);

          this.logger.log(
            `Lời mời ${freshOffer.id} cho user ${freshOffer.bidderId} đã hết hạn. Chuyển sang người tiếp theo.`,
          );
          await this.findAndInviteNextRunnerUp(
            manager,
            freshOffer.auctionId,
            offer.auction?.product?.title,
            postCommitEmits,
          );
        });
        for (const emit of postCommitEmits) {
          emit();
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger.error(
        `Lỗi trong tiến trình handleExpiredOffers: ${error.message}`,
        error.stack,
      );
    } finally {
      this.isProcessingExpiredOffers = false;
    }
  }

  /**
   * Tìm và mời người trả giá cao hợp lệ tiếp theo (Runner-up)
   */
  async findAndInviteNextRunnerUp(
    manager: EntityManager,
    auctionId: string,
    productTitle?: string,
    postCommitEmits?: Array<() => void>,
  ): Promise<Offer | null> {
    let settlement = await manager.findOne(Settlement, {
      where: { auctionId },
    });
    if (!settlement) {
      settlement = manager.create(Settlement, {
        auctionId,
        status: SettlementStatus.FALLBACK_RUNNER_UP,
        step: 'RUNNER_UP_OFFER',
      });
      settlement = await manager.save(Settlement, settlement);
    }

    // Lấy danh sách các user đã từng bị phạt/từ chối/hết hạn offer trong phiên này
    const previousOffers = await manager.find(Offer, { where: { auctionId } });
    const existingPendingOffer = previousOffers.find(
      (off) => off.status === OfferStatus.PENDING,
    );
    if (existingPendingOffer) {
      return existingPendingOffer;
    }

    const excludedUserIds = new Set<string>();

    if (settlement.winnerId) {
      excludedUserIds.add(settlement.winnerId);
    }

    for (const off of previousOffers) {
      excludedUserIds.add(off.bidderId);
    }

    // Lấy tất cả lượt bid của phiên theo giá giảm dần
    const bids = await manager.find(Bid, {
      where: { auctionId },
      order: { amount: 'DESC', createdAt: 'ASC' },
      relations: { bidder: true },
    });

    // Lọc người trả giá cao kế tiếp hợp lệ
    let nextRunnerUpBid: Bid | null = null;
    for (const bid of bids) {
      if (!bid.bidderId) continue;
      if (excludedUserIds.has(bid.bidderId)) continue;
      if (bid.bidder?.accountStatus === AccountStatus.BANNED) continue;

      nextRunnerUpBid = bid;
      break;
    }

    if (nextRunnerUpBid) {
      // Tạo Offer cho runner-up (thời hạn mặc định 24 giờ, cấu hình được qua OFFER_TTL_MS)
      const expiresAt = new Date(Date.now() + this.getOfferTtlMs());
      const offer = manager.create(Offer, {
        settlementId: settlement.id,
        auctionId,
        bidderId: nextRunnerUpBid.bidderId,
        bidId: nextRunnerUpBid.id,
        offeredPrice: nextRunnerUpBid.amount,
        status: OfferStatus.PENDING,
        expiresAt,
      });
      const savedOffer = await manager.save(Offer, offer);

      settlement.status = SettlementStatus.FALLBACK_RUNNER_UP;
      settlement.step = 'RUNNER_UP_OFFER';
      settlement.currentOfferId = savedOffer.id;
      await manager.save(Settlement, settlement);

      // Phát sự kiện realtime offer_received (sau commit nếu được truyền postCommitEmits)
      const emitOffer = () => {
        this.auctionGateway.emitOfferReceived(nextRunnerUpBid.bidderId, {
          offerId: savedOffer.id,
          auctionId,
          productName: productTitle,
          offeredPrice: Number(savedOffer.offeredPrice),
          expiresAt: savedOffer.expiresAt.toISOString(),
        });
      };
      if (postCommitEmits) {
        postCommitEmits.push(emitOffer);
      } else {
        emitOffer();
      }

      this.logger.log(
        `Đã gửi lời mời mua (Offer ${savedOffer.id}) cho runner-up ${nextRunnerUpBid.bidderId} với giá ${savedOffer.offeredPrice}`,
      );
      await this.maybeCrashBeforeCommit(
        `runner_up:${auctionId}:${nextRunnerUpBid.id}`,
      );

      return savedOffer;
    } else {
      // Không còn ai khác để mời -> Chuyển phiên sang FAILED
      settlement.status = SettlementStatus.FAILED;
      settlement.step = 'COMPLETED';
      settlement.failureReason = 'NO_ELIGIBLE_RUNNER_UP';
      await manager.save(Settlement, settlement);

      await manager.update(
        Auction,
        { id: auctionId },
        { status: AuctionStatus.FAILED },
      );
      this.invalidateAuctionCacheAfterCommit(auctionId, postCommitEmits);

      const emitFailed = () => {
        this.auctionGateway.emitAuctionEnded(auctionId, {
          auctionId,
          status: 'FAILED',
        });
      };
      if (postCommitEmits) {
        postCommitEmits.push(emitFailed);
      } else {
        emitFailed();
      }

      this.logger.warn(
        `Phiên ${auctionId} không còn runner-up nào hợp lệ -> chuyển FAILED`,
      );
      await this.maybeCrashBeforeCommit(`failed:${auctionId}`);
      return null;
    }
  }

  /**
   * API: Lấy danh sách lời mời mua (runner-up) của tôi
   */
  async getUserOffers(userId: string): Promise<Offer[]> {
    return this.offersRepository.find({
      where: { bidderId: userId },
      relations: {
        auction: {
          product: true,
        },
      },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * API: Runner-up Chấp nhận lời mời mua
   */
  async acceptOffer(offerId: string, userId: string) {
    const postCommitEmits: Array<() => void> = [];

    const txResult = await this.dataSource.transaction(async (manager) => {
      const offer = await manager.findOne(Offer, {
        where: { id: offerId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!offer) {
        throw new NotFoundException('Lời mời không tồn tại');
      }

      if (offer.bidderId !== userId) {
        throw new ForbiddenException('Bạn không phải là người nhận lời mời này');
      }

      if (offer.status !== OfferStatus.PENDING) {
        throw new BadRequestException(
          `Lời mời đã ở trạng thái ${offer.status}, không thể chấp nhận`,
        );
      }

      const now = new Date();
      if (offer.expiresAt < now) {
        offer.status = OfferStatus.EXPIRED;
        await manager.save(Offer, offer);
        await this.findAndInviteNextRunnerUp(
          manager,
          offer.auctionId,
          undefined,
          postCommitEmits,
        );
        return { expired: true as const };
      }

      // 1. Chuyển offer sang ACCEPTED
      offer.status = OfferStatus.ACCEPTED;
      await manager.save(Offer, offer);

      // 2. Cập nhật Auction: người dẫn đầu mới và giá mới
      await manager.update(
        Auction,
        { id: offer.auctionId },
        {
          highestBidderId: offer.bidderId,
          currentPrice: offer.offeredPrice,
        },
      );
      this.invalidateAuctionCacheAfterCommit(offer.auctionId, postCommitEmits);

      // 3. Cập nhật Settlement
      await manager.update(
        Settlement,
        { auctionId: offer.auctionId },
        {
          winnerId: offer.bidderId,
          winningBidId: offer.bidId,
          status: SettlementStatus.INVOICE_PENDING,
          step: 'RUNNER_UP_INVOICE',
        },
      );

      // 4. Giữ lại tiền cọc của runner-up (G5a Đường 6: tránh bùng cọc miễn phí)
      const existingDeposit = await manager.findOne(Deposit, {
        where: { auctionId: offer.auctionId, userId: offer.bidderId },
      });
      if (existingDeposit) {
        existingDeposit.status = DepositStatus.HELD;
        await manager.save(Deposit, existingDeposit);
      } else {
        const auction = await manager.findOne(Auction, {
          where: { id: offer.auctionId },
        });
        const minDeposit = Math.max(
          Math.round(
            Number(auction?.startingPrice ?? offer.offeredPrice) * 0.1,
          ),
          50_000,
        );
        await manager.save(
          Deposit,
          manager.create(Deposit, {
            auctionId: offer.auctionId,
            userId: offer.bidderId,
            amount: minDeposit,
            status: DepositStatus.HELD,
          }),
        );
      }

      // 5. Tạo hóa đơn mới cho người chấp nhận (thời hạn mặc định 3 ngày, cấu hình được qua INVOICE_DUE_MS)
      const dueDate = new Date(Date.now() + this.getInvoiceDueMs());
      const invoice = manager.create(Invoice, {
        auctionId: offer.auctionId,
        winnerId: offer.bidderId,
        amount: offer.offeredPrice,
        status: InvoiceStatus.PENDING,
        dueDate,
      });
      const savedInvoice = await manager.save(Invoice, invoice);

      // 6. Thông báo realtime chỉ phát sau khi commit thành công
      postCommitEmits.push(() => {
        this.auctionGateway.emitInvoiceCreated(offer.bidderId, {
          invoiceId: savedInvoice.id,
          auctionId: offer.auctionId,
          amount: Number(savedInvoice.amount),
          dueDate: savedInvoice.dueDate.toISOString(),
        });
      });

      this.logger.log(
        `User ${userId} đã chấp nhận offer ${offerId} tại auction ${offer.auctionId}, tạo invoice ${savedInvoice.id}`,
      );
      await this.maybeCrashBeforeCommit(`accept_offer:${offer.id}`);

      return {
        expired: false as const,
        offer,
        invoice: savedInvoice,
      };
    });

    for (const emit of postCommitEmits) {
      emit();
    }

    if (txResult.expired) {
      throw new BadRequestException('Lời mời mua này đã hết hạn');
    }

    return {
      offer: txResult.offer,
      invoice: txResult.invoice,
    };
  }

  /**
   * API: Runner-up Từ chối lời mời mua
   */
  async declineOffer(offerId: string, userId: string) {
    const postCommitEmits: Array<() => void> = [];

    const result = await this.dataSource.transaction(async (manager) => {
      const offer = await manager.findOne(Offer, {
        where: { id: offerId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!offer) {
        throw new NotFoundException('Lời mời không tồn tại');
      }

      if (offer.bidderId !== userId) {
        throw new ForbiddenException('Bạn không phải là người nhận lời mời này');
      }

      if (offer.status !== OfferStatus.PENDING) {
        throw new BadRequestException(
          `Lời mời đã ở trạng thái ${offer.status}, không thể từ chối`,
        );
      }

      offer.status = OfferStatus.DECLINED;
      await manager.save(Offer, offer);

      this.logger.log(
        `User ${userId} đã từ chối offer ${offerId}. Chuyển sang runner-up kế tiếp.`,
      );

      // Tự động tìm và mời người kế tiếp
      const nextOffer = await this.findAndInviteNextRunnerUp(
        manager,
        offer.auctionId,
        undefined,
        postCommitEmits,
      );

      return {
        message: 'Đã từ chối lời mời mua thành công',
        hasNextRunnerUp: Boolean(nextOffer),
      };
    });

    for (const emit of postCommitEmits) {
      emit();
    }

    return result;
  }
}
