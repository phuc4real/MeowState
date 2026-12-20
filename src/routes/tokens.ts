import { Hono } from 'hono';
import { createTokenSchema } from '../lib/validation';
import {
  assertPermission,
  createScopedToken,
  listScopedTokens,
  revokeScopedToken,
} from '../services/auth';
import { Errors, type HonoAppEnv } from '../types';

export const tokensRoutes = new Hono<HonoAppEnv>();

tokensRoutes.post('/', async (c) => {
  const principal = c.get('principal');
  assertPermission(principal, 'admin');

  const body = await c.req.json().catch(() => {
    throw Errors.badRequest('Invalid JSON body');
  });

  const parsed = createTokenSchema.safeParse(body);
  if (!parsed.success) {
    throw Errors.badRequest('Validation failed', parsed.error.flatten());
  }

  const created = await createScopedToken(c.env, parsed.data);
  return c.json(
    {
      token: created.token,
      ...created.summary,
    },
    201,
  );
});

tokensRoutes.get('/', async (c) => {
  const principal = c.get('principal');
  assertPermission(principal, 'admin');

  const tokens = await listScopedTokens(c.env);
  return c.json({ tokens });
});

tokensRoutes.delete('/:id', async (c) => {
  const principal = c.get('principal');
  assertPermission(principal, 'admin');

  const id = c.req.param('id');
  const revoked = await revokeScopedToken(c.env, id);
  if (!revoked) {
    throw Errors.notFound(`Token '${id}' not found or already revoked`);
  }

  return c.json({ id, revoked: true });
});
