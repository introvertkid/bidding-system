import { BadRequestException } from '@nestjs/common';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALLOWED_IMAGE_MIMES,
  isValidImageMagicBytes,
  validateImageMagicBytes,
} from './image-validation';

describe('Image Upload Validation (B7 Security Hardening)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'img-val-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects image/svg+xml in MIME allowlist', () => {
    expect(ALLOWED_IMAGE_MIMES.has('image/svg+xml')).toBe(false);
    expect(ALLOWED_IMAGE_MIMES.has('image/png')).toBe(true);
    expect(ALLOWED_IMAGE_MIMES.has('image/jpeg')).toBe(true);
    expect(ALLOWED_IMAGE_MIMES.has('image/webp')).toBe(true);
    expect(ALLOWED_IMAGE_MIMES.has('image/gif')).toBe(true);
  });

  it('recognizes valid PNG and JPEG magic bytes', () => {
    expect(isValidImageMagicBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    expect(isValidImageMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
  });

  it('deletes spoofed script file and throws BadRequestException', () => {
    const spoofedPath = join(dir, 'spoofed.png');
    writeFileSync(spoofedPath, '#!/bin/sh\necho pwned');

    expect(() => validateImageMagicBytes(spoofedPath)).toThrow(BadRequestException);
    expect(existsSync(spoofedPath)).toBe(false);
  });

  it('keeps valid PNG file on disk', () => {
    const validPath = join(dir, 'valid.png');
    writeFileSync(validPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    expect(() => validateImageMagicBytes(validPath)).not.toThrow();
    expect(existsSync(validPath)).toBe(true);
  });
});
