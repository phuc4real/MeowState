import { Hono } from 'hono';
import { z } from 'zod';
import { decodeBase64, encodeBase64 } from '../lib/crypto';
import {
  assertValidKey,
  assertValidNamespace,
  boundedArray,
  createTokenSchema,
  encryptionMetaSchema,
  pruneSchema,
  validationDetails,
} from '../lib/validation';
import {
  assertPermission,
  assertTokenAdmin,
  canAccessNamespace,
  createScopedToken,
  listScopedTokens,
  revokeScopedToken,
} from '../services/auth';
import { checkNamespaceBlobs } from '../services/check';
import { pruneNamespace } from '../services/prune';
import {
  deleteConfig,
  getConfig,
  listConfigs,
  listNamespaces,
  listVersions,
  pullSync,
  putConfig,
  ResponseBudget,
  rollbackConfig,
} from '../services/storage';
import { AppBindings, AppError, AuthPrincipal, Errors, type HonoAppEnv } from '../types';

export const rpcRoutes = new Hono<HonoAppEnv>();

interface JsonRpcRequest {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
  id?: string | number | null;
}

interface JsonRpcSuccess {
  jsonrpc: '2.0';
  result: unknown;
  id: string | number | null;
}

interface JsonRpcFailure {
  jsonrpc: '2.0';
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
  id: string | number | null;
}

type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

const rpcGetSchema = z.object({
  namespace: z.string(),
  key: z.string(),
  version: z.number().int().positive().optional(),
});

const rpcSetSchema = z.object({
  namespace: z.string(),
  key: z.string(),
  format: z.enum(['json', 'binary']).optional(),
  value: z.unknown().optional(),
  binaryBase64: z.string().optional(),
  contentType: z.string().min(1).max(128).optional(),
  encrypted: z.boolean().optional(),
  encryptionMeta: encryptionMetaSchema.nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  expectedVersion: z.number().int().nonnegative().optional(),
  message: z.string().max(500).optional(),
  skipIfUnchanged: z.boolean().optional(),
});

const rpcDeleteSchema = z.object({
  namespace: z.string(),
  key: z.string(),
  expectedVersion: z.number().int().nonnegative().optional(),
  message: z.string().max(500).optional(),
});

const rpcListSchema = z.object({
  namespace: z.string(),
  prefix: z.string().optional(),
  includeDeleted: z.boolean().optional(),
  limit: z.number().int().positive().max(500).optional(),
  cursor: z.string().optional(),
});

const rpcVersionsSchema = z.object({
  namespace: z.string(),
  key: z.string(),
  limit: z.number().int().positive().max(200).optional(),
});

const rpcRollbackSchema = z.object({
  namespace: z.string(),
  key: z.string(),
  targetVersion: z.number().int().positive(),
  expectedVersion: z.number().int().nonnegative().optional(),
  message: z.string().max(500).optional(),
});

const rpcSyncPullSchema = z.object({
  namespace: z.string(),
  since: z.number().int().nonnegative().optional(),
  includeValues: z.boolean().optional(),
  limit: z.number().int().positive().max(200).optional(),
});

const rpcSyncBatchGetSchema = z.object({
  namespace: z.string(),
  keys: boundedArray(z.string().min(1).max(256), 0, 100),
});

const rpcStorageCheckSchema = z.object({
  namespace: z.string(),
});

const rpcStoragePruneSchema = pruneSchema.extend({
  namespace: z.string(),
});

const rpcTokenRevokeSchema = z.object({
  id: z.string().min(1),
});

function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  const result = schema.safeParse(params ?? {});
  if (!result.success) {
    throw Errors.badRequest('Invalid params', validationDetails(result.error));
  }
  return result.data;
}

async function dispatchMethod(
  method: string,
  params: unknown,
  env: AppBindings,
  principal: AuthPrincipal,
  budget: ResponseBudget,
): Promise<unknown> {
  switch (method) {
    case 'namespace.list': {
      assertPermission(principal, 'read');
      const namespaces = await listNamespaces(env);
      return { namespaces: namespaces.filter((item) => canAccessNamespace(principal, item.namespace)) };
    }

    case 'config.get': {
      const p = parseParams(rpcGetSchema, params);
      const namespace = assertValidNamespace(p.namespace);
      const key = assertValidKey(p.key);
      assertPermission(principal, 'read', namespace);

      const loaded = await getConfig(env, namespace, key, {
        version: p.version,
        includePayload: true,
        budget,
      });
      if (!loaded) {
        throw Errors.notFound(`Config '${namespace}/${key}' not found`);
      }

      if (loaded.record.format === 'binary' && loaded.r2Object) {
        const buf = new Uint8Array(await loaded.r2Object.arrayBuffer());
        return {
          ...loaded.record,
          binaryBase64: encodeBase64(buf),
        };
      }
      return {
        ...loaded.record,
        value: loaded.jsonValue ?? null,
      };
    }

    case 'config.set': {
      const p = parseParams(rpcSetSchema, params);
      const namespace = assertValidNamespace(p.namespace);
      const key = assertValidKey(p.key);
      assertPermission(principal, 'write', namespace);

      const format = p.format ?? (p.binaryBase64 !== undefined ? 'binary' : 'json');
      return putConfig(env, {
        namespace,
        key,
        format,
        contentType: p.contentType,
        jsonValue: format === 'json' ? p.value : undefined,
        binaryBytes:
          format === 'binary' && p.binaryBase64 !== undefined
            ? decodeBase64(p.binaryBase64)
            : undefined,
        encrypted: p.encrypted,
        encryptionMeta: p.encryptionMeta,
        metadata: p.metadata,
        expectedVersion: p.expectedVersion,
        message: p.message,
        skipIfUnchanged: p.skipIfUnchanged,
        actorId: principal.id,
      });
    }

    case 'config.delete': {
      const p = parseParams(rpcDeleteSchema, params);
      const namespace = assertValidNamespace(p.namespace);
      const key = assertValidKey(p.key);
      assertPermission(principal, 'write', namespace);

      return deleteConfig(env, {
        namespace,
        key,
        expectedVersion: p.expectedVersion,
        message: p.message,
        actorId: principal.id,
      });
    }

    case 'config.list': {
      const p = parseParams(rpcListSchema, params);
      const namespace = assertValidNamespace(p.namespace);
      assertPermission(principal, 'read', namespace);

      return listConfigs(env, namespace, {
        prefix: p.prefix,
        includeDeleted: p.includeDeleted,
        limit: p.limit,
        cursor: p.cursor,
      });
    }

    case 'config.versions': {
      const p = parseParams(rpcVersionsSchema, params);
      const namespace = assertValidNamespace(p.namespace);
      const key = assertValidKey(p.key);
      assertPermission(principal, 'read', namespace);

      const versions = await listVersions(env, namespace, key, p.limit);
      return { namespace, key, versions };
    }

    case 'config.rollback': {
      const p = parseParams(rpcRollbackSchema, params);
      const namespace = assertValidNamespace(p.namespace);
      const key = assertValidKey(p.key);
      assertPermission(principal, 'write', namespace);

      return rollbackConfig(env, {
        namespace,
        key,
        targetVersion: p.targetVersion,
        expectedVersion: p.expectedVersion,
        message: p.message,
        actorId: principal.id,
      });
    }

    case 'sync.pull': {
      const p = parseParams(rpcSyncPullSchema, params);
      const namespace = assertValidNamespace(p.namespace);
      assertPermission(principal, 'read', namespace);

      return pullSync(env, namespace, {
        since: p.since,
        includeValues: p.includeValues,
        limit: p.limit,
        budget,
      });
    }

    case 'sync.batchGet': {
      const p = parseParams(rpcSyncBatchGetSchema, params);
      const namespace = assertValidNamespace(p.namespace);
      assertPermission(principal, 'read', namespace);

      const items: Array<Record<string, unknown>> = [];
      for (const rawKey of p.keys) {
        const key = assertValidKey(rawKey);
        const loaded = await getConfig(env, namespace, key, { includePayload: true, budget });
        if (!loaded) {
          items.push({ key, found: false });
          continue;
        }
        if (loaded.record.format === 'binary' && loaded.r2Object) {
          const buf = new Uint8Array(await loaded.r2Object.arrayBuffer());
          items.push({ found: true, ...loaded.record, binaryBase64: encodeBase64(buf) });
        } else {
          items.push({ found: true, ...loaded.record, value: loaded.jsonValue ?? null });
        }
      }
      return { namespace, items };
    }

    case 'storage.check': {
      const p = parseParams(rpcStorageCheckSchema, params);
      const namespace = assertValidNamespace(p.namespace);
      assertPermission(principal, 'admin', namespace);

      return checkNamespaceBlobs(env, namespace);
    }

    case 'storage.prune': {
      const { namespace: rawNamespace, ...options } = parseParams(rpcStoragePruneSchema, params);
      const namespace = assertValidNamespace(rawNamespace);
      assertPermission(principal, 'admin', namespace);

      return pruneNamespace(env, namespace, options);
    }

    case 'token.create': {
      assertTokenAdmin(principal);
      const p = parseParams(createTokenSchema, params);
      const created = await createScopedToken(env, p);
      return { token: created.token, ...created.summary };
    }

    case 'token.list': {
      assertTokenAdmin(principal);
      const tokens = await listScopedTokens(env);
      return { tokens };
    }

    case 'token.revoke': {
      assertTokenAdmin(principal);
      const p = parseParams(rpcTokenRevokeSchema, params);
      const revoked = await revokeScopedToken(env, p.id);
      if (!revoked) {
        throw Errors.notFound(`Token '${p.id}' not found or already revoked`);
      }
      return { id: p.id, revoked: true };
    }

    default:
      throw new AppError(404, 'METHOD_NOT_FOUND', `Method '${method}' not found`, -32601);
  }
}

/** For the request log. The names come from the client, so they are cut to size. */
function methodNames(payload: unknown): string[] {
  const items = Array.isArray(payload) ? payload.slice(0, 50) : [payload];
  return items.map((item) => String((item as Partial<JsonRpcRequest> | null)?.method).slice(0, 40));
}

async function handleSingleRpc(
  raw: unknown,
  env: AppBindings,
  principal: AuthPrincipal,
  budget: ResponseBudget,
  requestId: string,
): Promise<JsonRpcResponse | null> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      jsonrpc: '2.0',
      error: { code: -32600, message: 'Invalid Request' },
      id: null,
    };
  }

  const req = raw as Partial<JsonRpcRequest>;
  const hasId = 'id' in req;
  const id = req.id ?? null;

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' || req.method.length === 0) {
    return {
      jsonrpc: '2.0',
      error: { code: -32600, message: 'Invalid Request: must specify jsonrpc "2.0" and method' },
      id,
    };
  }

  try {
    const result = await dispatchMethod(req.method, req.params, env, principal, budget);
    // JSON-RPC 2.0 notification (no "id" member) receives no response
    if (!hasId) return null;
    return {
      jsonrpc: '2.0',
      result,
      id,
    };
  } catch (err) {
    if (!(err instanceof AppError)) {
      console.error(
        JSON.stringify({
          level: 'error',
          requestId,
          rpcMethod: req.method,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    if (!hasId) return null;
    if (err instanceof AppError) {
      return {
        jsonrpc: '2.0',
        error: {
          code: err.rpcCode,
          message: err.message,
          ...(err.details !== undefined ? { data: err.details } : { data: { code: err.code } }),
        },
        id,
      };
    }
    return {
      jsonrpc: '2.0',
      error: {
        code: -32603,
        message: 'Internal error',
      },
      id,
    };
  }
}

rpcRoutes.post('/', async (c) => {
  const principal = c.get('principal');
  // One for the whole batch: its answers are sent together.
  const budget = new ResponseBudget(c.env);

  let payload: unknown;
  try {
    payload = await c.req.json();
  } catch {
    return c.json(
      {
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error: invalid JSON' },
        id: null,
      },
      200,
    );
  }

  c.set('rpcMethods', methodNames(payload));

  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return c.json(
        {
          jsonrpc: '2.0',
          error: { code: -32600, message: 'Invalid Request: empty batch' },
          id: null,
        },
        200,
      );
    }
    if (payload.length > 50) {
      return c.json(
        {
          jsonrpc: '2.0',
          error: { code: -32600, message: 'Batch size exceeds maximum of 50 requests' },
          id: null,
        },
        200,
      );
    }

    const responses: JsonRpcResponse[] = [];
    for (const item of payload) {
      const res = await handleSingleRpc(item, c.env, principal, budget, c.get('requestId'));
      if (res !== null) {
        responses.push(res);
      }
    }

    if (responses.length === 0) {
      return c.body(null, 204);
    }
    return c.json(responses, 200);
  }

  const response = await handleSingleRpc(payload, c.env, principal, budget, c.get('requestId'));
  if (response === null) {
    return c.body(null, 204);
  }
  return c.json(response, 200);
});
