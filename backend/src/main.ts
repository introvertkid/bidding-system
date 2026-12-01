import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { AppModule } from './app.module';
import { CorrelationIdMiddleware } from './common/correlation-id/correlation-id.middleware';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { UPLOAD_DIR } from './modules/auctions/auctions.controller';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });

  app.disable('x-powered-by');

  const isProd = process.env.NODE_ENV === 'production';
  const swaggerEnabled = !isProd || process.env.ENABLE_SWAGGER === 'true';

  // B8: Security Headers (tương đương Helmet cơ bản)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains',
    );
    if (!swaggerEnabled || !req.url?.startsWith('/api/docs')) {
      res.setHeader('Content-Security-Policy', "default-src 'self'");
    }
    next();
  });

  // GP1 – Correlation ID: gắn ID cho mọi request trước khi vào router,
  // và thay logger mặc định bằng pino (log JSON có correlationId)
  const correlationIdMiddleware = new CorrelationIdMiddleware();
  app.use((req, res, next) => correlationIdMiddleware.use(req, res, next));
  app.useLogger(app.get(Logger));

  // Ảnh sản phẩm upload lên được phục vụ tại /uploads/<tên file> với CSP sandbox chống XSS
  mkdirSync(UPLOAD_DIR, { recursive: true });
  app.useStaticAssets(join(process.cwd(), UPLOAD_DIR), {
    prefix: `/${UPLOAD_DIR}/`,
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; sandbox",
      );
    },
  });

  // B8: Chỉ cho phép CORS từ danh sách origin cấu hình (không mở wildcard *)
  const corsOrigins = (
    process.env.CORS_ORIGIN ?? 'http://localhost:3001,http://127.0.0.1:3001'
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  app.enableCors({
    origin: corsOrigins,
    credentials: true,
  });

  // Validate request body theo DTO (class-validator)
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));

  if (swaggerEnabled) {
    // Cấu hình Swagger (chỉ bật trong môi trường dev hoặc khi ENABLE_SWAGGER=true)
    const config = new DocumentBuilder()
      .setTitle('Bidding System API')
      .setDescription('Tài liệu API cho Hệ thống Đấu giá Trực tuyến')
      .setVersion('1.0')
      .addBearerAuth()
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      explorer: true,
      swaggerOptions: {
        persistAuthorization: true,
      },
    });
  }

  await app.listen(process.env.PORT ?? 3000);
  console.log(`Application is running on: ${await app.getUrl()}`);
  console.log(`Swagger Docs available at: ${await app.getUrl()}/api/docs`);
}
bootstrap();
