import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumber, IsOptional, IsPositive, Max } from 'class-validator';

export class CreateDepositDto {
  @ApiPropertyOptional({
    description: 'Số tiền đặt cọc (mặc định 10% giá khởi điểm)',
    example: 1000000,
  })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(9_999_999_999.99)
  amount?: number;
}
