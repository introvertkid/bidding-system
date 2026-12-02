import { Module } from '@nestjs/common';
import { AuctionCacheService } from './auction-cache.service';
import { ReadThroughCacheService } from './read-through-cache.service';

@Module({
  providers: [AuctionCacheService, ReadThroughCacheService],
  exports: [AuctionCacheService, ReadThroughCacheService],
})
export class CacheModule {}
