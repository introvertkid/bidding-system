import { ConfigService } from '@nestjs/config';
import { resolveJwtSecret } from './auth.module';

describe('resolveJwtSecret (B1 Security Hardening)', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('throws in production when JWT_SECRET is missing', () => {
    const config = new ConfigService({ NODE_ENV: 'production' });
    expect(() => resolveJwtSecret(config)).toThrow(/JWT_SECRET/);
  });

  it('throws in production when JWT_SECRET is the insecure default secret', () => {
    const config = new ConfigService({
      NODE_ENV: 'production',
      JWT_SECRET: 'dev-secret-change-me',
    });
    expect(() => resolveJwtSecret(config)).toThrow(/JWT_SECRET/);
  });

  it('throws in production when JWT_SECRET is shorter than 32 characters', () => {
    const config = new ConfigService({
      NODE_ENV: 'production',
      JWT_SECRET: 'short-secret',
    });
    expect(() => resolveJwtSecret(config)).toThrow(/32 characters/);
  });

  it('returns configured strong secret in production', () => {
    const strong = 'super-strong-production-secret-at-least-32-chars';
    const config = new ConfigService({
      NODE_ENV: 'production',
      JWT_SECRET: strong,
    });
    expect(resolveJwtSecret(config)).toBe(strong);
  });

  it('never returns dev-secret-change-me even in non-production', () => {
    const config = new ConfigService({
      NODE_ENV: 'test',
      JWT_SECRET: 'dev-secret-change-me',
    });
    const secret = resolveJwtSecret(config);
    expect(secret).not.toBe('dev-secret-change-me');
    expect(secret.length).toBeGreaterThanOrEqual(32);
  });
});
