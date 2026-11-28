import { ExecutionContext, HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { RateLimitGuard } from './rate-limit.guard';

describe('RateLimitGuard (B4)', () => {
  function createContext(userId: string, ip = '127.0.0.1'): ExecutionContext {
    const headers: Record<string, string> = {};
    return {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({
        getRequest: () => ({
          ip,
          user: { id: userId },
          body: {},
        }),
        getResponse: () => ({
          setHeader: (k: string, v: string) => {
            headers[k] = v;
          },
        }),
      }),
    } as unknown as ExecutionContext;
  }

  it('allows up to limit and throws 429 per user without blocking other users on same IP', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue({
        limit: 2,
        windowMs: 1000,
        keyPrefix: 'bid',
        keyBy: 'user',
      }),
    } as unknown as Reflector;
    const guard = new RateLimitGuard(reflector, undefined, new ConfigService({}));

    await expect(guard.canActivate(createContext('attacker'))).resolves.toBe(true);
    await expect(guard.canActivate(createContext('attacker'))).resolves.toBe(true);

    try {
      await guard.canActivate(createContext('attacker'));
      throw new Error('Should have thrown 429');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    }

    // Honest user on the exact same IP is unaffected
    await expect(guard.canActivate(createContext('honest'))).resolves.toBe(true);
  });

  it('bypasses rate limit when RATE_LIMIT_ENABLED=false', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue({
        limit: 1,
        windowMs: 1000,
        keyPrefix: 'bid',
        keyBy: 'user',
      }),
    } as unknown as Reflector;
    const guard = new RateLimitGuard(
      reflector,
      undefined,
      new ConfigService({ RATE_LIMIT_ENABLED: 'false' }),
    );

    await expect(guard.canActivate(createContext('u1'))).resolves.toBe(true);
    await expect(guard.canActivate(createContext('u1'))).resolves.toBe(true);
    await expect(guard.canActivate(createContext('u1'))).resolves.toBe(true);
  });
});
