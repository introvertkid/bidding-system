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
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { Auction, AuctionStatus } from '../auctions/entities/auction.entity';
import { AccountStatus, User } from '../users/entities/user.entity';
import { Deposit, DepositStatus } from './entities/deposit.entity';

@Injectable()
export class DepositsService {
  private readonly logger = new Logger(DepositsService.name);

  constructor(
    @InjectRepository(Deposit)
    private readonly depositsRepository: Repository<Deposit>,
    @InjectRepository(Auction)
    private readonly auctionsRepository: Repository<Auction>,
    @Optional()
    @InjectRepository(User)
    private readonly usersRepository?: Repository<User>,
  ) {}

  /**
   * Đặt cọc giả lập để tham gia phiên đấu giá
   */
  async deposit(
    auctionId: string,
    userId: string,
    customAmount?: number,
  ): Promise<Deposit> {
    if (this.usersRepository) {
      const user = await this.usersRepository.findOne({ where: { id: userId } });
      if (!user) {
        throw new UnauthorizedException('Người dùng không tồn tại');
      }
      if (user.accountStatus === AccountStatus.BANNED) {
        throw new ForbiddenException('Tài khoản của bạn đã bị khóa');
      }
    }

    const auction = await this.auctionsRepository.findOne({
      where: { id: auctionId },
    });

    if (!auction) {
      throw new NotFoundException('Phiên đấu giá không tồn tại');
    }

    if (
      auction.status !== AuctionStatus.UPCOMING &&
      auction.status !== AuctionStatus.ACTIVE
    ) {
      throw new BadRequestException(
        'Phiên đấu giá không ở trạng thái chấp nhận đặt cọc',
      );
    }

    const existingDeposit = await this.depositsRepository.findOne({
      where: { auctionId, userId },
    });

    if (existingDeposit && existingDeposit.status === DepositStatus.HELD) {
      throw new ConflictException('Bạn đã đặt cọc cho phiên đấu giá này rồi');
    }

    // Tiền cọc tối thiểu: 10% giá khởi điểm (tối thiểu 50.000đ)
    const minDepositAmount = Math.max(
      Math.round(Number(auction.startingPrice) * 0.1),
      50_000,
    );
    if (customAmount !== undefined && customAmount < minDepositAmount) {
      throw new BadRequestException(
        `Số tiền đặt cọc tối thiểu là ${minDepositAmount}đ`,
      );
    }
    const amount = customAmount ?? minDepositAmount;

    if (existingDeposit) {
      existingDeposit.amount = amount;
      existingDeposit.status = DepositStatus.HELD;
      return this.depositsRepository.save(existingDeposit);
    }

    const deposit = this.depositsRepository.create({
      auctionId,
      userId,
      amount,
      status: DepositStatus.HELD,
    });

    return this.depositsRepository.save(deposit);
  }

  /**
   * Lấy thông tin tiền cọc của user tại phiên đấu giá
   */
  async getDeposit(auctionId: string, userId: string): Promise<Deposit | null> {
    return this.depositsRepository.findOne({
      where: { auctionId, userId },
    });
  }

  /**
   * Kiểm tra người dùng đã có tiền cọc hợp lệ (HELD) chưa
   */
  async hasActiveDeposit(auctionId: string, userId: string): Promise<boolean> {
    const deposit = await this.depositsRepository.findOne({
      where: { auctionId, userId, status: DepositStatus.HELD },
    });
    return Boolean(deposit);
  }

  /**
   * Hoàn cọc cho tất cả những người tham gia bị thua cuộc
   */
  async refundNonWinners(
    auctionId: string,
    winnerId?: string,
    manager?: EntityManager,
  ): Promise<number> {
    const qb = manager
      ? manager.createQueryBuilder()
      : this.depositsRepository.createQueryBuilder();

    const query = qb
      .update(Deposit)
      .set({ status: DepositStatus.REFUNDED })
      .where('auction_id = :auctionId', { auctionId })
      .andWhere('status = :heldStatus', { heldStatus: DepositStatus.HELD });

    if (winnerId) {
      query.andWhere('user_id != :winnerId', { winnerId });
    }

    const result = await query.execute();
    this.logger.log(
      `Hoàn cọc thành công cho ${result.affected ?? 0} người thua tại phiên ${auctionId}`,
    );
    return result.affected ?? 0;
  }

  /**
   * Tịch thu tiền cọc của người trúng đấu giá do vi phạm không thanh toán
   */
  async forfeitDeposit(
    auctionId: string,
    userId: string,
    manager?: EntityManager,
  ): Promise<boolean> {
    const criteria = { auctionId, userId, status: DepositStatus.HELD };
    const values = { status: DepositStatus.FORFEITED };
    const result = manager
      ? await manager.update(Deposit, criteria, values)
      : await this.depositsRepository.update(criteria, values);
    const success = (result.affected ?? 0) > 0;
    if (success) {
      this.logger.warn(
        `Đã tịch thu tiền cọc của user ${userId} tại phiên ${auctionId}`,
      );
    }
    return success;
  }

  /**
   * Hoàn cọc cho người thắng sau khi thanh toán hóa đơn đầy đủ
   */
  async refundWinner(
    auctionId: string,
    winnerId: string,
    manager?: EntityManager,
  ): Promise<boolean> {
    const criteria = {
      auctionId,
      userId: winnerId,
      status: DepositStatus.HELD,
    };
    const values = { status: DepositStatus.REFUNDED };
    const result = manager
      ? await manager.update(Deposit, criteria, values)
      : await this.depositsRepository.update(criteria, values);
    return (result.affected ?? 0) > 0;
  }
}
