import { Hono } from 'hono';
import { assertValidNamespace } from '../lib/validation';
import { assertPermission } from '../services/auth';
import { checkNamespaceBlobs } from '../services/check';
import type { HonoAppEnv } from '../types';

export const checkRoutes = new Hono<HonoAppEnv>();

// Storage integrity report: GET /v1/check/:namespace
checkRoutes.get('/:namespace', async (c) => {
  const namespace = assertValidNamespace(c.req.param('namespace'));
  assertPermission(c.get('principal'), 'admin', namespace);

  return c.json(await checkNamespaceBlobs(c.env, namespace));
});
