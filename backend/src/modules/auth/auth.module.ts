import { Global, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import { User } from '../users/entities/user.entity';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';

const DEFAULT_INSECURE_SECRET = 'dev-secret-change-me';
const logger = new Logger('AuthModule');
let ephemeralDevSecret: string | undefined;

/**
 * Bảo đảm không bao giờ dùng secret mặc định công khai 'dev-secret-change-me'.
 * Trong production bắt buộc cấu hình JWT_SECRET >= 32 ký tự;
 * ở môi trường dev/test nếu thiếu thì sinh secret ngẫu nhiên theo tiến trình.
 */
export function resolveJwtSecret(configService: ConfigService): string {
  const secret = configService.get<string>('JWT_SECRET')?.trim();
  const nodeEnv =
    configService.get<string>('NODE_ENV') ?? process.env.NODE_ENV;

  if (nodeEnv === 'production') {
    if (!secret || secret.length < 32 || secret === DEFAULT_INSECURE_SECRET) {
      throw new Error(
        'JWT_SECRET must be configured with at least 32 characters in production and cannot use the default dev secret',
      );
    }
    return secret;
  }

  if (secret && secret !== DEFAULT_INSECURE_SECRET) {
    return secret;
  }

  if (!ephemeralDevSecret) {
    ephemeralDevSecret = randomBytes(32).toString('hex');
    logger.warn(
      'JWT_SECRET chưa được cấu hình hoặc đang dùng giá trị mặc định; đã sinh khóa ngẫu nhiên tạm thời cho tiến trình này.',
    );
  }
  return ephemeralDevSecret;
}

// Global để các module khác dùng được JwtAuthGuard mà không cần import lại
@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([User]),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: resolveJwtSecret(configService),
        signOptions: { expiresIn: '7d', algorithm: 'HS256' },
        verifyOptions: { algorithms: ['HS256'] },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, JwtAuthGuard],
  exports: [JwtModule, JwtAuthGuard],
})
export class AuthModule {}
