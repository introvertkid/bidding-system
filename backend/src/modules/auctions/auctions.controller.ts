import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'crypto';
import { diskStorage } from 'multer';
import { CurrentUserId } from '../../common/decorators/current-user-id.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AuctionsService } from './auctions.service';
import { CreateAuctionDto } from './dto/create-auction.dto';
import { UpdateAuctionDto } from './dto/update-auction.dto';
import {
  ALLOWED_IMAGE_MIME_TO_EXT,
  ALLOWED_IMAGE_MIMES,
  safeUnlink,
  validateImageMagicBytes,
} from './image-validation';

export const UPLOAD_DIR = 'uploads';

@ApiTags('auctions')
@Controller('api/v1/auctions')
export class AuctionsController {
  constructor(private readonly auctionsService: AuctionsService) {}

  @Post()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('image', {
      storage: diskStorage({
        destination: UPLOAD_DIR,
        filename: (_req, file, cb) => {
          const ext = ALLOWED_IMAGE_MIME_TO_EXT[file.mimetype] ?? '.bin';
          cb(null, `${randomUUID()}${ext}`);
        },
      }),
      limits: { fileSize: 5 * 1024 * 1024 },
      fileFilter: (_req, file, cb) =>
        ALLOWED_IMAGE_MIMES.has(file.mimetype)
          ? cb(null, true)
          : cb(new BadRequestException('Chỉ chấp nhận ảnh JPEG, PNG, WebP hoặc GIF'), false),
    }),
  )
  async create(
    @CurrentUserId() sellerId: string,
    @Body() createAuctionDto: CreateAuctionDto,
    @UploadedFile() image?: Express.Multer.File,
  ) {
    if (image?.path) {
      validateImageMagicBytes(image.path);
    }
    const imageUrl = image ? `/${UPLOAD_DIR}/${image.filename}` : undefined;
    try {
      return await this.auctionsService.create(sellerId, createAuctionDto, imageUrl);
    } catch (err) {
      safeUnlink(image?.path);
      throw err;
    }
  }

  @Get()
  findAll() {
    return this.auctionsService.findAll();
  }

  @Get('me/history')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  findMyHistory(@CurrentUserId() userId: string) {
    return this.auctionsService.findHistory(userId);
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.auctionsService.findOne(id);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUserId() userId: string,
    @Body() updateAuctionDto: UpdateAuctionDto,
  ) {
    return this.auctionsService.update(id, updateAuctionDto, userId);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUserId() userId: string) {
    return this.auctionsService.remove(id, userId);
  }
}
