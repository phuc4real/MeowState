import type { MiddlewareHandler } from 'hono';
import { authenticateRequest } from '../services/auth';
import type { HonoAppEnv } from '../types';

export const requireAuth: MiddlewareHandler<HonoAppEnv> = async (c, next) => {
  const principal = await authenticateRequest(c.req.raw, c.env, c.executionCtx);
  c.set('principal', principal);
  await next();
};
