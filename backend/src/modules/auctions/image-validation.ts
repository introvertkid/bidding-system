import { BadRequestException } from '@nestjs/common';
import { openSync, readSync, closeSync, unlinkSync } from 'node:fs';

export const ALLOWED_IMAGE_MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

export const ALLOWED_IMAGE_MIMES = new Set(
  Object.keys(ALLOWED_IMAGE_MIME_TO_EXT),
);

export function safeUnlink(filePath?: string): void {
  if (!filePath) return;
  try {
    unlinkSync(filePath);
  } catch {
    // ignore cleanup errors
  }
}

export function isValidImageMagicBytes(buf: Buffer): boolean {
  if (buf.length < 4) return false;

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return true;
  }

  // PNG: 89 50 4E 47
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return true;
  }

  // GIF: 47 49 46 38 ("GIF8")
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    return true;
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }

  return false;
}

/**
 * Kiểm tra magic bytes thực tế của file vừa upload để chặn giả mạo Content-Type.
 * Nếu không hợp lệ, xóa file ngay khỏi đĩa và ném BadRequestException.
 */
export function validateImageMagicBytes(filePath: string): void {
  const buf = Buffer.alloc(12);
  let bytesRead = 0;
  let fd: number | undefined;

  try {
    fd = openSync(filePath, 'r');
    bytesRead = readSync(fd, buf, 0, 12, 0);
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }

  if (!isValidImageMagicBytes(buf.subarray(0, bytesRead))) {
    safeUnlink(filePath);
    throw new BadRequestException('Nội dung file không phải ảnh hợp lệ');
  }
}
