import { Hono, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { limitRate, requireAuth } from './middleware/auth';
import { checkRoutes } from './routes/check';
import { configsRoutes } from './routes/configs';
import { namespacesRoutes } from './routes/namespaces';
import { pruneRoutes } from './routes/prune';
import { rpcRoutes } from './routes/rpc';
import { syncRoutes } from './routes/sync';
import { tokensRoutes } from './routes/tokens';
import { getMaxRequestBytes } from './services/storage';
import { AppError, Errors, type HonoAppEnv } from './types';

const app = new Hono<HonoAppEnv>();

// CORS for browser apps, dashboards, and web agents
app.use(
  '*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Authorization',
      'X-API-Key',
      'Content-Type',
      'If-Match',
      'If-None-Match',
      'X-Meow-Expected-Version',
      'X-Meow-Encrypted',
      'X-Meow-Encryption-Meta',
      'X-Meow-Metadata',
      'X-Meow-Message',
      'X-Meow-Skip-If-Unchanged',
    ],
    exposeHeaders: [
      'ETag',
      'X-Request-Id',
      'X-Meow-Version',
      'X-Meow-Seq',
      'X-Meow-Format',
      'X-Meow-Checksum',
      'X-Meow-Storage',
      'X-Meow-Encrypted',
      'X-Meow-Encryption-Meta',
    ],
  }),
);

// Request ID & structured observability logging
app.use('*', async (c, next) => {
  const requestId = crypto.randomUUID();
  c.set('requestId', requestId);
  c.header('X-Request-Id', requestId);

  const startedAt = Date.now();
  await next();
  const durationMs = Date.now() - startedAt;

  console.log(
    JSON.stringify({
      level: 'info',
      requestId,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs,
      principalId: c.get('principal')?.id,
      rpcMethods: c.get('rpcMethods'),
    }),
  );
});

// Public health check
app.get('/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'meowstate',
    version: '1.0.0',
    environment: c.env.ENVIRONMENT ?? 'development',
  });
});

// Authenticated API routes
app.use('/v1/*', limitRate, requireAuth);
app.use('/rpc', limitRate, requireAuth);

const limitBody: MiddlewareHandler<HonoAppEnv> = (c, next) =>
  bodyLimit({
    maxSize: getMaxRequestBytes(c.env),
    onError: () => {
      throw Errors.payloadTooLarge('Request body is too large');
    },
  })(c, next);
app.use('/v1/*', limitBody);
app.use('/rpc', limitBody);

app.route('/v1/tokens', tokensRoutes);
app.route('/v1/namespaces', namespacesRoutes);
app.route('/v1/configs', configsRoutes);
app.route('/v1/sync', syncRoutes);
app.route('/v1/check', checkRoutes);
app.route('/v1/prune', pruneRoutes);
app.route('/rpc', rpcRoutes);

// 404 fallback
app.notFound((c) => {
  return c.json(
    {
      error: {
        code: 'NOT_FOUND',
        message: `Route ${c.req.method} ${c.req.path} not found`,
        requestId: c.get('requestId'),
      },
    },
    404,
  );
});

// Centralized error handler (never expose stack traces or passThroughOnException)
app.onError((err, c) => {
  const requestId = c.get('requestId');

  if (err instanceof AppError) {
    return c.json(
      {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
          requestId,
        },
      },
      err.status as 400 | 401 | 403 | 404 | 409 | 412 | 413 | 429 | 500,
    );
  }

  console.error(
    JSON.stringify({
      level: 'error',
      requestId,
      method: c.req.method,
      path: c.req.path,
      error: err instanceof Error ? err.message : String(err),
    }),
  );

  return c.json(
    {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        requestId,
      },
    },
    500,
  );
});

export default app;
