import { Hono } from 'hono';
import { assertValidNamespace, pruneSchema, validationDetails } from '../lib/validation';
import { assertPermission } from '../services/auth';
import { pruneNamespace } from '../services/prune';
import { Errors, type HonoAppEnv } from '../types';

export const pruneRoutes = new Hono<HonoAppEnv>();

// Remove old versions and orphaned blobs: POST /v1/prune/:namespace (dry run by default)
pruneRoutes.post('/:namespace', async (c) => {
  const namespace = assertValidNamespace(c.req.param('namespace'));
  assertPermission(c.get('principal'), 'admin', namespace);

  const body = await c.req.json().catch(() => {
    throw Errors.badRequest('Invalid JSON body');
  });
  const parsed = pruneSchema.safeParse(body);
  if (!parsed.success) {
    throw Errors.badRequest('Validation failed', validationDetails(parsed.error));
  }

  return c.json(await pruneNamespace(c.env, namespace, parsed.data));
});
