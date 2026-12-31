import { Hono } from 'hono';
import { createTokenSchema, validationDetails } from '../lib/validation';
import {
  assertTokenAdmin,
  createScopedToken,
  listScopedTokens,
  revokeScopedToken,
} from '../services/auth';
import { Errors, type HonoAppEnv } from '../types';

export const tokensRoutes = new Hono<HonoAppEnv>();

tokensRoutes.post('/', async (c) => {
  const principal = c.get('principal');
  assertTokenAdmin(principal);

  const body = await c.req.json().catch(() => {
    throw Errors.badRequest('Invalid JSON body');
  });

  const parsed = createTokenSchema.safeParse(body);
  if (!parsed.success) {
    throw Errors.badRequest('Validation failed', validationDetails(parsed.error));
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
  assertTokenAdmin(principal);

  const tokens = await listScopedTokens(c.env);
  return c.json({ tokens });
});

tokensRoutes.delete('/:id', async (c) => {
  const principal = c.get('principal');
  assertTokenAdmin(principal);

  const id = c.req.param('id');
  const revoked = await revokeScopedToken(c.env, id);
  if (!revoked) {
    throw Errors.notFound(`Token '${id}' not found or already revoked`);
  }

  return c.json({ id, revoked: true });
});
