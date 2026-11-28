import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDate, IsNumber, IsOptional, IsPositive, Max } from 'class-validator';

/**
 * Chỉ cho phép seller sửa các trường lịch trình/bước giá an toàn khi phiên chưa kết thúc;
 * không cho phép ghi đè status, currentPrice, highestBidderId hay version qua API.
 */
export class UpdateAuctionDto {
  @ApiPropertyOptional({ example: '2026-10-06T09:00:00+07:00' })
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  startTime?: Date;

  @ApiPropertyOptional({ example: '2026-10-06T21:00:00+07:00' })
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  endTime?: Date;

  @ApiPropertyOptional({ example: 100000 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  @Max(9_999_999_999.99)
  bidIncrement?: number;
}
