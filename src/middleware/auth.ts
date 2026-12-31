import type { MiddlewareHandler } from 'hono';
import { authenticateRequest } from '../services/auth';
import { Errors, type HonoAppEnv } from '../types';

/** Before authentication, so that it also slows down guessing a token. */
export const limitRate: MiddlewareHandler<HonoAppEnv> = async (c, next) => {
  const address = c.req.header('CF-Connecting-IP');
  if (c.env.RATE_LIMITER && address) {
    const { success } = await c.env.RATE_LIMITER.limit({ key: address });
    if (!success) throw Errors.tooManyRequests();
  }
  await next();
};

export const requireAuth: MiddlewareHandler<HonoAppEnv> = async (c, next) => {
  const principal = await authenticateRequest(c.req.raw, c.env, c.executionCtx);
  c.set('principal', principal);
  await next();
};
