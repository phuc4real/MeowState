import { createExecutionContext, env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/index';

const MASTER_KEY = 'test-master-secret-key';

function authHeaders(token = MASTER_KEY, extra: Record<string, string> = {}): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    ADMIN_MASTER_KEY: string;
    TEST_MIGRATION_SQL: string;
  }
}

beforeAll(async () => {
  // Strip SQL line comments before splitting statements so CREATE TABLE blocks aren't skipped
  const cleanedSql = env.TEST_MIGRATION_SQL.replace(/--.*$/gm, '');
  const statements = cleanedSql
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0);

  for (const sql of statements) {
    await env.DB.prepare(sql).run();
  }
});

describe('MeowState Serverless Config Sync', () => {
  it('returns health status without authentication', async () => {
    const res = await SELF.fetch('http://localhost/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; service: string };
    expect(body.status).toBe('ok');
    expect(body.service).toBe('meowstate');
  });

  it('rejects unauthenticated requests to protected endpoints', async () => {
    const res = await SELF.fetch('http://localhost/v1/configs/default');
    expect(res.status).toBe(401);
  });

  describe('Protection and logs', () => {
    const fetchWith = (path: string, init: RequestInit, bindings: object) =>
      app.fetch(new Request(`http://localhost${path}`, init), { ...env, ...bindings }, createExecutionContext());

    it('limits requests per client address before it checks the token', async () => {
      const keys: string[] = [];
      const RATE_LIMITER = {
        limit: async ({ key }: { key: string }) => ({ success: keys.push(key) <= 1 }),
      };
      const attempt = () =>
        fetchWith('/v1/tokens', { headers: authHeaders('guess', { 'CF-Connecting-IP': '192.0.2.1' }) }, { RATE_LIMITER });
      expect((await attempt()).status).toBe(401);
      expect((await attempt()).status).toBe(429);
      expect(keys).toEqual(['192.0.2.1', '192.0.2.1']);
    });

    it('refuses the sample master key', async () => {
      const sample = 'change-me-to-a-strong-random-secret';
      const res = await fetchWith('/v1/tokens', { headers: authHeaders(sample) }, { ADMIN_MASTER_KEY: sample });
      expect(res.status).toBe(401);
    });

    it('logs who called which RPC methods', async () => {
      const log = vi.spyOn(console, 'log');
      await fetchWith('/rpc', { method: 'POST', headers: authHeaders(), body: '{"jsonrpc":"2.0","id":1,"method":"token.list"}' }, {});
      const entry = JSON.parse(log.mock.calls.at(-1)![0] as string);
      log.mockRestore();
      expect(entry).toMatchObject({ principalId: 'master', rpcMethods: ['token.list'] });
    });
  });

  describe('Scoped API Tokens & RBAC', () => {
    it('creates, enforces scope/namespace ACL, lists, and revokes tokens', async () => {
      // Create a read-only token scoped to "agent/*"
      const createRes = await SELF.fetch('http://localhost/v1/tokens', {
        method: 'POST',
        headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name: 'agent-reader',
          scopes: ['read'],
          namespaces: ['agent/*'],
          expiresInSeconds: 3600,
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id: string; token: string };
      expect(created.token.startsWith('ms_live_')).toBe(true);

      // Seed a config using master key in "agent-prod"
      const seedRes = await SELF.fetch('http://localhost/v1/configs/agent-prod/settings', {
        method: 'PUT',
        headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ value: { model: 'gemini-pro', temp: 0.2 } }),
      });
      expect(seedRes.status).toBe(201);

      // Scoped token can read "agent-prod"
      const okRead = await SELF.fetch('http://localhost/v1/configs/agent-prod/settings', {
        headers: authHeaders(created.token),
      });
      expect(okRead.status).toBe(200);

      // Scoped token cannot write to "agent-prod" (read-only)
      const deniedWrite = await SELF.fetch('http://localhost/v1/configs/agent-prod/settings', {
        method: 'PUT',
        headers: authHeaders(created.token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ value: { hacked: true } }),
      });
      expect(deniedWrite.status).toBe(403);

      // Scoped token cannot read unrelated namespace "billing"
      const deniedNs = await SELF.fetch('http://localhost/v1/configs/billing', {
        headers: authHeaders(created.token),
      });
      expect(deniedNs.status).toBe(403);

      // Revoke token
      const revokeRes = await SELF.fetch(`http://localhost/v1/tokens/${created.id}`, {
        method: 'DELETE',
        headers: authHeaders(MASTER_KEY),
      });
      expect(revokeRes.status).toBe(200);

      // Revoked token is immediately rejected
      const afterRevoke = await SELF.fetch('http://localhost/v1/configs/agent-prod/settings', {
        headers: authHeaders(created.token),
      });
      expect(afterRevoke.status).toBe(401);
    });

    it('lets only an admin of all namespaces manage tokens', async () => {
      const createToken = (token: string, namespaces: string[]) =>
        SELF.fetch('http://localhost/v1/tokens', {
          method: 'POST',
          headers: authHeaders(token, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name: 'admin', scopes: ['admin'], namespaces }),
        });
      const limited = (await (await createToken(MASTER_KEY, ['app-x'])).json()) as { id: string; token: string };
      const full = (await (await createToken(MASTER_KEY, ['*'])).json()) as { token: string };

      expect((await createToken(limited.token, ['*'])).status).toBe(403);
      expect((await createToken(limited.token, ['app-x'])).status).toBe(403);
      expect((await SELF.fetch('http://localhost/v1/tokens', { headers: authHeaders(limited.token) })).status).toBe(403);
      const revoke = await SELF.fetch(`http://localhost/v1/tokens/${limited.id}`, {
        method: 'DELETE',
        headers: authHeaders(limited.token),
      });
      expect(revoke.status).toBe(403);

      const rpc = await SELF.fetch('http://localhost/rpc', {
        method: 'POST',
        headers: authHeaders(limited.token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'token.create', params: { name: 'x', scopes: ['read'], namespaces: ['*'] } },
          { jsonrpc: '2.0', id: 2, method: 'token.list' },
          { jsonrpc: '2.0', id: 3, method: 'token.revoke', params: { id: limited.id } },
        ]),
      });
      const codes = ((await rpc.json()) as Array<{ error?: { code: number } }>).map((r) => r.error?.code);
      expect(codes).toEqual([-32003, -32003, -32003]);

      expect((await createToken(full.token, ['app-x'])).status).toBe(201);
    });
  });

  describe('JSON Configs, Nested Keys, Versioning, ETag & Rollback', () => {
    it('supports nested keys, inline vs R2 spillover, optimistic locking, 304 ETag, and rollback', async () => {
      const keyPath = 'http://localhost/v1/configs/app-prod/services/api/config.json';

      // v1 (small -> inline D1)
      const put1 = await SELF.fetch(keyPath, {
        method: 'PUT',
        headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          value: { retries: 3, timeoutMs: 5000 },
          message: 'initial config',
        }),
      });
      expect(put1.status).toBe(201);
      const v1 = (await put1.json()) as { version: number; etag: string; storageType: string };
      expect(v1.version).toBe(1);
      expect(v1.storageType).toBe('inline');

      // Conditional GET -> 304 Not Modified
      const notMod = await SELF.fetch(keyPath, {
        headers: authHeaders(MASTER_KEY, { 'If-None-Match': v1.etag }),
      });
      expect(notMod.status).toBe(304);

      // Conflict when expectedVersion is stale
      const conflict = await SELF.fetch(keyPath, {
        method: 'PUT',
        headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          value: { retries: 5 },
          expectedVersion: 0,
        }),
      });
      expect(conflict.status).toBe(409);

      // v2 (larger than 128-byte test threshold -> spills over to R2 automatically)
      const largePayload = {
        retries: 10,
        endpoints: Array.from({ length: 10 }, (_, i) => `https://edge-${i}.meowstate.dev/api`),
      };
      const put2 = await SELF.fetch(keyPath, {
        method: 'PUT',
        headers: authHeaders(MASTER_KEY, {
          'Content-Type': 'application/json',
          'If-Match': v1.etag,
        }),
        body: JSON.stringify({
          value: largePayload,
          message: 'scale out endpoints',
        }),
      });
      expect(put2.status).toBe(200);
      const v2 = (await put2.json()) as { version: number; storageType: string };
      expect(v2.version).toBe(2);
      expect(v2.storageType).toBe('r2');

      // Read v2 back transparently
      const get2 = await SELF.fetch(keyPath, { headers: authHeaders(MASTER_KEY) });
      expect(get2.status).toBe(200);
      const get2Body = (await get2.json()) as { version: number; value: typeof largePayload };
      expect(get2Body.version).toBe(2);
      expect(get2Body.value.retries).toBe(10);

      // List versions
      const verRes = await SELF.fetch(`${keyPath}/versions`, {
        headers: authHeaders(MASTER_KEY),
      });
      expect(verRes.status).toBe(200);
      const verBody = (await verRes.json()) as { versions: Array<{ version: number }> };
      expect(verBody.versions.map((v) => v.version)).toEqual([2, 1]);

      // Rollback to v1 -> creates v3 with v1 data
      const rbRes = await SELF.fetch(`${keyPath}/rollback`, {
        method: 'POST',
        headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ targetVersion: 1, expectedVersion: 2 }),
      });
      expect(rbRes.status).toBe(200);
      const v3 = (await rbRes.json()) as { version: number };
      expect(v3.version).toBe(3);

      const get3 = await SELF.fetch(`${keyPath}?raw=true`, { headers: authHeaders(MASTER_KEY) });
      expect(get3.status).toBe(200);
      expect(await get3.json()).toEqual({ retries: 3, timeoutMs: 5000 });
    });
  });

  describe('Binary Payloads & Optional E2EE Metadata', () => {
    it('stores and streams binary payloads in R2 with E2EE headers intact', async () => {
      const binaryBytes = new Uint8Array([0x00, 0x01, 0x02, 0xde, 0xad, 0xbe, 0xef, 0xff]);
      const encMeta = { alg: 'AES-256-GCM', iv: 'base64-iv-12bytes', keyId: 'laptop-key-1' };

      const putRes = await SELF.fetch('http://localhost/v1/configs/vault/ssh-bundle.bin', {
        method: 'PUT',
        headers: authHeaders(MASTER_KEY, {
          'Content-Type': 'application/octet-stream',
          'X-Meow-Encrypted': 'true',
          'X-Meow-Encryption-Meta': JSON.stringify(encMeta),
          'X-Meow-Message': 'upload encrypted bundle',
        }),
        body: binaryBytes,
      });
      expect(putRes.status).toBe(201);
      const meta = (await putRes.json()) as {
        format: string;
        storageType: string;
        encrypted: boolean;
        sizeBytes: number;
      };
      expect(meta.format).toBe('binary');
      expect(meta.storageType).toBe('r2');
      expect(meta.encrypted).toBe(true);
      expect(meta.sizeBytes).toBe(binaryBytes.byteLength);

      const getRes = await SELF.fetch('http://localhost/v1/configs/vault/ssh-bundle.bin', {
        headers: authHeaders(MASTER_KEY),
      });
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('X-Meow-Encrypted')).toBe('true');
      expect(JSON.parse(getRes.headers.get('X-Meow-Encryption-Meta') ?? '{}')).toEqual(encMeta);

      const received = new Uint8Array(await getRes.arrayBuffer());
      expect(Array.from(received)).toEqual(Array.from(binaryBytes));
    });
  });

  describe('Delta Sync & Tombstones', () => {
    it('tracks incremental changes including soft-deletes via sequence cursor', async () => {
      // Initial push of 2 keys
      await SELF.fetch('http://localhost/v1/configs/sync-ns/alpha', {
        method: 'PUT',
        headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ value: { a: 1 } }),
      });
      await SELF.fetch('http://localhost/v1/configs/sync-ns/beta', {
        method: 'PUT',
        headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ value: { b: 2 } }),
      });

      const sync1Res = await SELF.fetch(
        'http://localhost/v1/sync/sync-ns?since=0&includeValues=true',
        { headers: authHeaders(MASTER_KEY) },
      );
      expect(sync1Res.status).toBe(200);
      const sync1 = (await sync1Res.json()) as {
        cursor: number;
        changes: Array<{ key: string; deleted: boolean; value?: unknown }>;
      };
      expect(sync1.changes.length).toBe(2);
      expect(sync1.cursor).toBeGreaterThan(0);

      // Delete "alpha" -> should appear as a tombstone in next delta pull
      const delRes = await SELF.fetch('http://localhost/v1/configs/sync-ns/alpha', {
        method: 'DELETE',
        headers: authHeaders(MASTER_KEY),
      });
      expect(delRes.status).toBe(200);

      const sync2Res = await SELF.fetch(
        `http://localhost/v1/sync/sync-ns?since=${sync1.cursor}&includeValues=true`,
        { headers: authHeaders(MASTER_KEY) },
      );
      const sync2 = (await sync2Res.json()) as {
        cursor: number;
        changes: Array<{ key: string; deleted: boolean }>;
      };
      expect(sync2.changes.length).toBe(1);
      expect(sync2.changes[0]?.key).toBe('alpha');
      expect(sync2.changes[0]?.deleted).toBe(true);
    });
  });

  describe('Admin page', () => {
    it('is served with a strict content security policy', async () => {
      const res = await SELF.fetch('http://localhost/');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('<title>MeowState</title>');
      const policy = res.headers.get('Content-Security-Policy') ?? '';
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).not.toContain('unsafe');
    });

    it('lists only the namespaces that a token can read', async () => {
      const post = (path: string, body: unknown, token = MASTER_KEY) =>
        SELF.fetch(`http://localhost${path}`, {
          method: 'POST',
          headers: authHeaders(token, { 'Content-Type': 'application/json' }),
          body: JSON.stringify(body),
        });
      await post('/v1/sync/list-a/batch', { put: [{ key: 'one', value: 1 }, { key: 'two', value: 22 }] });
      await post('/v1/sync/list-b/batch', { put: [{ key: 'one', value: 1 }] });
      await SELF.fetch('http://localhost/v1/configs/list-a/one', { method: 'DELETE', headers: authHeaders() });
      const created = await post('/v1/tokens', { name: 'a', scopes: ['read'], namespaces: ['list-a'] });
      const { token } = (await created.json()) as { token: string };

      const get = async (bearer: string) => {
        const res = await SELF.fetch('http://localhost/v1/namespaces', { headers: authHeaders(bearer) });
        return ((await res.json()) as { namespaces: Array<{ namespace: string }> }).namespaces;
      };
      expect(await get(token)).toMatchObject([{ namespace: 'list-a', configs: 1, deleted: 1, sizeBytes: 2 }]);
      expect((await get(MASTER_KEY)).map((item) => item.namespace)).toEqual(expect.arrayContaining(['list-a', 'list-b']));

      const rpc = await post('/rpc', { jsonrpc: '2.0', id: 1, method: 'namespace.list' }, token);
      expect(((await rpc.json()) as { result: { namespaces: unknown[] } }).result.namespaces).toHaveLength(1);
    });
  });

  describe('Limits', () => {
    const MB = 1024 * 1024;
    const json = { 'Content-Type': 'application/json' };
    const call = (path: string, body: unknown, token = MASTER_KEY) =>
      SELF.fetch(`http://localhost${path}`, {
        method: 'POST',
        headers: authHeaders(token, json),
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });

    it('answers a large invalid request briefly', async () => {
      const res = await call('/v1/sync/limits/batch', { get: Array(300_000).fill(1) });
      expect(res.status).toBe(400);
      expect((await res.text()).length).toBeLessThan(2000);

      const items = await call('/v1/sync/limits/batch', { put: Array(50).fill({}) });
      expect(items.status).toBe(400);
      expect((await items.text()).length).toBeLessThan(4000);
    });

    it('refuses a body over the limit, with and without Content-Length', async () => {
      const body = 'x'.repeat(16 * MB);
      expect((await call('/v1/sync/limits/batch', body)).status).toBe(413);
      expect((await call('/rpc', body)).status).toBe(413);
      const streamed = await SELF.fetch('http://localhost/v1/configs/limits/big.bin', {
        method: 'PUT',
        headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/octet-stream' }),
        body: new Blob([body]).stream(),
      });
      expect(streamed.status).toBe(413);
    });

    it('checks the namespace of a batch before its body', async () => {
      const created = await call('/v1/tokens', { name: 'other', scopes: ['read'], namespaces: ['other'] });
      const { token } = (await created.json()) as { token: string };
      expect((await call('/v1/sync/limits/batch', 'not json', token)).status).toBe(403);
      expect((await call('/v1/sync/other/batch', { put: [{ key: 'a', value: 1 }] }, token)).status).toBe(403);
    });

    it('splits large values over pages, and refuses them in one batch', async () => {
      const keys = ['a.bin', 'b.bin', 'c.bin'];
      for (const key of keys) {
        const res = await SELF.fetch(`http://localhost/v1/configs/large/${key}`, {
          method: 'PUT',
          headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/octet-stream' }),
          body: new Uint8Array(7 * MB),
        });
        expect(res.status).toBe(201);
      }

      const seen: string[] = [];
      let since = 0;
      let pages = 0;
      for (let hasMore = true; hasMore; pages++) {
        const res = await SELF.fetch(`http://localhost/v1/sync/large?since=${since}&includeValues=true`, {
          headers: authHeaders(),
        });
        const page = (await res.json()) as { cursor: number; hasMore: boolean; changes: Array<{ key: string }> };
        seen.push(...page.changes.map((change) => change.key));
        ({ hasMore, cursor: since } = page);
      }
      expect(seen).toEqual(keys);
      expect(pages).toBe(2);

      expect((await call('/v1/sync/large/batch', { get: keys })).status).toBe(413);
      const get = (key: string, id: number) => ({ jsonrpc: '2.0', id, method: 'config.get', params: { namespace: 'large', key } });
      const rpc = (await (await call('/rpc', keys.map(get))).json()) as Array<{ error?: { code: number } }>;
      expect(rpc.map((r) => r.error?.code)).toEqual([undefined, undefined, -32013]);
    });

    it('limits metadata', async () => {
      const res = await SELF.fetch('http://localhost/v1/configs/limits/meta', {
        method: 'PUT',
        headers: authHeaders(MASTER_KEY, json),
        body: JSON.stringify({ value: 1, metadata: { note: 'x'.repeat(20_000) } }),
      });
      expect(res.status).toBe(413);
    });

    it('lists by exact prefix, also a long one', async () => {
      const long = 'p'.repeat(100);
      for (const key of ['a_b/1', 'aXb/2', 'A_b/3', `${long}/4`]) {
        await SELF.fetch(`http://localhost/v1/configs/prefixes/${key}`, {
          method: 'PUT',
          headers: authHeaders(MASTER_KEY, json),
          body: JSON.stringify({ value: 1 }),
        });
      }
      const list = async (prefix: string) => {
        const res = await SELF.fetch(`http://localhost/v1/configs/prefixes?prefix=${prefix}`, { headers: authHeaders() });
        return ((await res.json()) as { items: Array<{ key: string }> }).items.map((item) => item.key);
      };
      expect(await list('a_b/')).toEqual(['a_b/1']);
      expect(await list(`${long}/`)).toEqual([`${long}/4`]);
    });
  });

  describe('JSON-RPC 2.0 Endpoint', () => {
    it('handles single calls, batch calls, binary base64, and standard JSON-RPC errors', async () => {
      // Batch set (JSON + Binary) and get
      const batchRes = await SELF.fetch('http://localhost/rpc', {
        method: 'POST',
        headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/json' }),
        body: JSON.stringify([
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'config.set',
            params: {
              namespace: 'rpc-ns',
              key: 'agent-profile',
              value: { role: 'coder', maxTokens: 4096 },
            },
          },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'config.set',
            params: {
              namespace: 'rpc-ns',
              key: 'weights.bin',
              format: 'binary',
              binaryBase64: 'SGVsbG8gTWVvd1N0YXRl', // "Hello MeowState"
            },
          },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'config.get',
            params: { namespace: 'rpc-ns', key: 'weights.bin' },
          },
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'unknown.method',
            params: {},
          },
        ]),
      });

      expect(batchRes.status).toBe(200);
      const results = (await batchRes.json()) as Array<{
        id: number;
        result?: Record<string, unknown>;
        error?: { code: number; message: string };
      }>;

      expect(results.length).toBe(4);
      expect(results[0]?.result?.version).toBe(1);
      expect(results[1]?.result?.format).toBe('binary');
      expect(results[2]?.result?.binaryBase64).toBe('SGVsbG8gTWVvd1N0YXRl');
      expect(results[3]?.error?.code).toBe(-32601);
    });
  });
});
