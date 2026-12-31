import { Hono } from 'hono';
import { decodeBase64, encodeBase64 } from '../lib/crypto';
import {
  assertValidKey,
  assertValidNamespace,
  batchSyncSchema,
  parseOptionalInt,
  validationDetails,
} from '../lib/validation';
import { assertPermission } from '../services/auth';
import { getConfig, pullSync, putConfig, ResponseBudget } from '../services/storage';
import { AppError, Errors, type HonoAppEnv } from '../types';

export const syncRoutes = new Hono<HonoAppEnv>();

// Incremental delta sync: GET /v1/sync/:namespace?since=0&includeValues=true&limit=100
syncRoutes.get('/:namespace', async (c) => {
  const namespace = assertValidNamespace(c.req.param('namespace'));
  assertPermission(c.get('principal'), 'read', namespace);

  const since = parseOptionalInt(c.req.query('since'), 'since') ?? 0;
  const limit = parseOptionalInt(c.req.query('limit'), 'limit') ?? 100;
  const includeValues = c.req.query('includeValues') === 'true';

  const result = await pullSync(c.env, namespace, {
    since,
    limit,
    includeValues,
    budget: new ResponseBudget(c.env),
  });

  return c.json(result);
});

// Batch get/put in a single round-trip: POST /v1/sync/:namespace/batch
syncRoutes.post('/:namespace/batch', async (c) => {
  const namespace = assertValidNamespace(c.req.param('namespace'));
  const principal = c.get('principal');
  // Before the body is read. The write permission for "put" is checked below; it implies read.
  assertPermission(principal, 'read', namespace);

  const body = await c.req.json().catch(() => {
    throw Errors.badRequest('Invalid JSON body');
  });

  const parsed = batchSyncSchema.safeParse(body);
  if (!parsed.success) {
    throw Errors.badRequest('Validation failed', validationDetails(parsed.error));
  }

  const getKeys = parsed.data.get ?? [];
  const putItems = parsed.data.put ?? [];

  if (putItems.length > 0) {
    assertPermission(principal, 'write', namespace);
  }

  const budget = new ResponseBudget(c.env);
  const getResults: Array<Record<string, unknown>> = [];
  for (const rawKey of getKeys) {
    const key = assertValidKey(rawKey);
    const loaded = await getConfig(c.env, namespace, key, { includePayload: true, budget });
    if (!loaded) {
      getResults.push({ key, found: false });
      continue;
    }

    if (loaded.record.format === 'binary' && loaded.r2Object) {
      const buf = new Uint8Array(await loaded.r2Object.arrayBuffer());
      getResults.push({
        found: true,
        ...loaded.record,
        binaryBase64: encodeBase64(buf),
      });
    } else {
      getResults.push({
        found: true,
        ...loaded.record,
        value: loaded.jsonValue,
      });
    }
  }

  const putResults: Array<Record<string, unknown>> = [];
  for (const item of putItems) {
    try {
      const key = assertValidKey(item.key);
      const record = await putConfig(c.env, {
        namespace,
        key,
        format: item.format,
        contentType: item.contentType,
        jsonValue: item.format === 'json' ? item.value : undefined,
        binaryBytes:
          item.format === 'binary' && item.binaryBase64 !== undefined
            ? decodeBase64(item.binaryBase64)
            : undefined,
        encrypted: item.encrypted,
        encryptionMeta: item.encryptionMeta,
        metadata: item.metadata,
        expectedVersion: item.expectedVersion,
        message: item.message,
        skipIfUnchanged: item.skipIfUnchanged,
        actorId: principal.id,
      });
      putResults.push({ ok: true, ...record });
    } catch (err) {
      if (err instanceof AppError) {
        putResults.push({
          ok: false,
          key: item.key,
          error: { code: err.code, message: err.message, details: err.details },
        });
      } else {
        throw err;
      }
    }
  }

  return c.json({
    namespace,
    get: getResults,
    put: putResults,
  });
});
