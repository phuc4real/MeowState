import { Hono } from 'hono';
import { assertPermission, canAccessNamespace } from '../services/auth';
import { listNamespaces } from '../services/storage';
import type { HonoAppEnv } from '../types';

export const namespacesRoutes = new Hono<HonoAppEnv>();

// List the namespaces that the token can read
namespacesRoutes.get('/', async (c) => {
  const principal = c.get('principal');
  assertPermission(principal, 'read');

  const namespaces = await listNamespaces(c.env);
  return c.json({ namespaces: namespaces.filter((item) => canAccessNamespace(principal, item.namespace)) });
});
