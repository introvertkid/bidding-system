import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Bid } from '../bids/entities/bid.entity';
import { AuctionCacheService } from '../cache/auction-cache.service';
import {
  AUCTION_LIST_CACHE_KEY,
  AUCTION_LIST_TTL_MS,
  ReadThroughCacheService,
} from '../cache/read-through-cache.service';
import { Product } from '../products/entities/product.entity';
import { User, UserRole } from '../users/entities/user.entity';
import {
  defaultBidIncrement,
  getViewStatus,
  toAuctionSnapshot,
  toAuctionView,
  type AuctionSnapshot,
} from './auction-view';
import { CreateAuctionDto } from './dto/create-auction.dto';
import { UpdateAuctionDto } from './dto/update-auction.dto';
import { Auction, AuctionStatus } from './entities/auction.entity';

@Injectable()
export class AuctionsService {
  constructor(
    private dataSource: DataSource,
    @InjectRepository(Auction)
    private auctionsRepository: Repository<Auction>,
    private auctionCache: AuctionCacheService,
    @Optional() private listCache?: ReadThroughCacheService,
  ) {}

  // Tạo sản phẩm + phiên đấu giá trong 1 transaction
  async create(sellerId: string, dto: CreateAuctionDto, imageUrl?: string) {
    if (dto.endTime <= dto.startTime) {
      throw new BadRequestException('Thời gian kết thúc phải sau thời gian bắt đầu');
    }
    if (dto.endTime <= new Date()) {
      throw new BadRequestException('Thời gian kết thúc phải ở tương lai');
    }

    const auctionId = await this.dataSource.transaction(async (manager) => {
      const product = await manager.save(
        manager.create(Product, {
          sellerId,
          title: dto.title.trim(),
          description: dto.description.trim(),
          images: imageUrl ? [imageUrl] : [],
        }),
      );
      const auction = await manager.save(
        manager.create(Auction, {
          productId: product.id,
          status: AuctionStatus.UPCOMING,
          startTime: dto.startTime,
          endTime: dto.endTime,
          startingPrice: dto.startingPrice,
          currentPrice: dto.startingPrice,
          bidIncrement: dto.bidIncrement ?? defaultBidIncrement(dto.startingPrice),
        }),
      );
      return auction.id;
    });

    void this.listCache?.forget(AUCTION_LIST_CACHE_KEY);
    return this.findOne(auctionId);
  }

  // G4e: cache dữ liệu thô của cả danh sách trong 1 giây; trạng thái hiển thị vẫn tính lúc đọc
  async findAll() {
    const now = new Date();
    const load = async () =>
      this.toSnapshots(
        await this.baseQuery().orderBy('auction.startTime', 'ASC').getMany(),
      );
    const snapshots = this.listCache
      ? await this.listCache.remember(
          AUCTION_LIST_CACHE_KEY,
          AUCTION_LIST_TTL_MS,
          load,
        )
      : await load();
    return snapshots.map((snapshot) =>
      toAuctionView(reviveSnapshot(snapshot), now),
    );
  }

  // GP4 Cache-Aside: ưu tiên Redis, miss thì đọc DB rồi nạp lại
  async findOne(id: string) {
    const cached = await this.auctionCache.get(id);
    if (cached) {
      return toAuctionView(cached);
    }

    const auction = await this.baseQuery().where('auction.id = :id', { id }).getOne();
    if (!auction) {
      throw new NotFoundException(`Không tìm thấy phiên đấu giá với ID ${id}`);
    }
    const [snapshot] = await this.toSnapshots([auction]);
    await this.auctionCache.save(snapshot);
    return toAuctionView(snapshot);
  }

  // Lịch sử của user: các phiên đã tham gia đặt giá và các phiên đã tạo
  async findHistory(userId: string) {
    const now = new Date();
    const userBids = await this.dataSource
      .getRepository(Bid)
      .createQueryBuilder('bid')
      .select('bid.auctionId', 'auctionId')
      .addSelect('MAX(bid.amount)', 'userBid')
      .where('bid.bidderId = :userId', { userId })
      .groupBy('bid.auctionId')
      .getRawMany<{ auctionId: string; userBid: string }>();

    const participatedIds = userBids.map((bid) => bid.auctionId);
    const auctions = await this.baseQuery()
      .where('product.sellerId = :userId', { userId })
      .orWhere(participatedIds.length ? 'auction.id IN (:...participatedIds)' : 'FALSE', {
        participatedIds,
      })
      .orderBy('auction.startTime', 'DESC')
      .getMany();

    const participated = userBids.flatMap(({ auctionId, userBid }) => {
      const auction = auctions.find((item) => item.id === auctionId);
      if (!auction) return [];
      const isLeading = auction.highestBidderId === userId;
      const ended = getViewStatus(auction, now) === 'ENDED';
      return [
        {
          auctionId,
          userBid: Number(userBid),
          result: ended ? (isLeading ? 'WON' : 'LOST') : isLeading ? 'LEADING' : 'OUTBID',
        },
      ];
    });

    return {
      auctions: await this.toViews(auctions, now),
      participated,
      createdAuctionIds: auctions
        .filter((auction) => auction.product.sellerId === userId)
        .map((auction) => auction.id),
    };
  }

  async update(id: string, updateData: UpdateAuctionDto, userId: string): Promise<Auction> {
    const auction = await this.auctionsRepository.findOne({
      where: { id },
      relations: { product: true },
    });
    if (!auction) {
      throw new NotFoundException(`Không tìm thấy phiên đấu giá với ID ${id}`);
    }
    await this.ensureOwnerOrAdmin(auction.product?.sellerId, userId);

    if (
      auction.status === AuctionStatus.ENDED ||
      auction.status === AuctionStatus.FAILED ||
      auction.status === AuctionStatus.CANCELED
    ) {
      throw new BadRequestException('Không thể chỉnh sửa phiên đấu giá đã kết thúc');
    }

    const nextStart = updateData.startTime ?? auction.startTime;
    const nextEnd = updateData.endTime ?? auction.endTime;
    if (nextEnd <= nextStart) {
      throw new BadRequestException('Thời gian kết thúc phải sau thời gian bắt đầu');
    }

    const updated = this.auctionsRepository.merge(auction, updateData);
    const saved = await this.auctionsRepository.save(updated);
    await this.auctionCache.invalidate(id);
    void this.listCache?.forget(AUCTION_LIST_CACHE_KEY);
    return saved;
  }

  async remove(id: string, userId: string): Promise<void> {
    const auction = await this.auctionsRepository.findOne({
      where: { id },
      relations: { product: true },
    });
    if (!auction) {
      throw new NotFoundException(`Không tìm thấy phiên đấu giá với ID ${id}`);
    }
    await this.ensureOwnerOrAdmin(auction.product?.sellerId, userId);
    await this.auctionsRepository.remove(auction);
    await this.auctionCache.invalidate(id);
    void this.listCache?.forget(AUCTION_LIST_CACHE_KEY);
  }

  private async ensureOwnerOrAdmin(
    ownerId: string | undefined,
    userId: string,
  ): Promise<void> {
    if (ownerId === userId) return;
    const actor = await this.dataSource.getRepository(User).findOneBy({ id: userId });
    if (actor?.role === UserRole.ADMIN) return;
    throw new ForbiddenException('Bạn không có quyền thao tác trên phiên đấu giá này');
  }

  private baseQuery() {
    return this.auctionsRepository
      .createQueryBuilder('auction')
      .innerJoinAndSelect('auction.product', 'product')
      .leftJoinAndSelect('auction.highestBidder', 'highestBidder');
  }

  private async toViews(auctions: Auction[], now = new Date()) {
    const snapshots = await this.toSnapshots(auctions);
    return snapshots.map((snapshot) => toAuctionView(snapshot, now));
  }

  // Đếm số lượt bid của các phiên bằng 1 query GROUP BY
  private async toSnapshots(auctions: Auction[]) {
    const ids = auctions.map((auction) => auction.id);
    const counts = ids.length
      ? await this.dataSource
          .getRepository(Bid)
          .createQueryBuilder('bid')
          .select('bid.auctionId', 'auctionId')
          .addSelect('COUNT(*)', 'count')
          .where('bid.auctionId IN (:...ids)', { ids })
          .groupBy('bid.auctionId')
          .getRawMany<{ auctionId: string; count: string }>()
      : [];
    const countById = new Map(counts.map((row) => [row.auctionId, Number(row.count)]));

    return auctions.map((auction) =>
      toAuctionSnapshot(auction, countById.get(auction.id) ?? 0),
    );
  }
}

// Bản đọc từ cache là JSON nên ngày tháng thành chuỗi, phải dựng lại Date
function reviveSnapshot(snapshot: AuctionSnapshot): AuctionSnapshot {
  return {
    ...snapshot,
    startTime: new Date(snapshot.startTime),
    endTime: new Date(snapshot.endTime),
  };
}
