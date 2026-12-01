import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { correlationStore } from './correlation-id.context';

export const CORRELATION_ID_HEADER = 'x-correlation-id';
export const MAX_CORRELATION_ID_LENGTH = 64;

/**
 * GP1 – Correlation ID:
 * Đọc X-Correlation-ID từ request (client/frontend tự sinh khi retry) hoặc
 * tạo UUID mới, trả lại trong response header và lưu vào AsyncLocalStorage
 * để logger (pino mixin) gắn correlationId vào mọi dòng log của request.
 * B5: loại bỏ ký tự điều khiển và giới hạn tối đa 64 ký tự để khớp outbox_events.correlation_id.
 */
@Injectable()
export class CorrelationIdMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.headers[CORRELATION_ID_HEADER];
    const sanitized =
      typeof incoming === 'string'
        ? incoming.replace(/[\r\n\x00-\x1f\x7f]/g, '').trim().slice(0, MAX_CORRELATION_ID_LENGTH)
        : '';
    const correlationId = sanitized !== '' ? sanitized : randomUUID();

    res.setHeader('X-Correlation-ID', correlationId);
    correlationStore.run({ correlationId }, () => next());
  }
}
