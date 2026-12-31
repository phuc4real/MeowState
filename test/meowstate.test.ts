import { createExecutionContext, env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { checkNamespaceBlobs, type BlobCheckReport } from '../src/services/check';
import { pruneNamespace, type PruneReport } from '../src/services/prune';
import {
  deleteConfig,
  getConfig,
  listVersions,
  putConfig,
  rollbackConfig,
} from '../src/services/storage';
import type { AppBindings } from '../src/types';

const MASTER_KEY = 'test-master-secret-key';

/** Bindings whose D1 `batch` is replaced, to simulate failures around the commit. */
function envWithBatch(batch: (statements: D1PreparedStatement[]) => Promise<never>): AppBindings {
  const db = { prepare: (sql: string) => env.DB.prepare(sql), batch };
  return { ...env, DB: db as unknown as D1Database };
}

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

  describe('R2 blob cleanup when a write fails', () => {
    const write = (key: string, text: string) => ({
      namespace: 'blob-safety',
      key,
      format: 'binary' as const,
      binaryBytes: new TextEncoder().encode(text),
      actorId: 'test',
    });

    it('keeps the blob when D1 commits but its response is lost', async () => {
      const lostResponse = envWithBatch(async (statements) => {
        await env.DB.batch(statements);
        throw new Error('D1_ERROR: Network connection lost.');
      });

      await expect(putConfig(lostResponse, write('lost.bin', 'committed'))).rejects.toThrow(
        'Network connection lost',
      );

      const res = await SELF.fetch('http://localhost/v1/configs/blob-safety/lost.bin', {
        headers: authHeaders(),
      });
      const body = await res.text();
      expect(res.status).toBe(200);
      expect(body).toBe('committed');
    });

    it('returns a conflict and removes only the losing blob on a version race', async () => {
      const losesRace = envWithBatch(async (statements) => {
        await putConfig(env, write('race.bin', 'winner'));
        await env.DB.batch(statements);
        throw new Error('expected the losing batch to be rejected');
      });

      await expect(putConfig(losesRace, write('race.bin', 'loser'))).rejects.toMatchObject({
        status: 409,
        code: 'VERSION_CONFLICT',
      });

      const blobs = await env.BUCKET.list({ prefix: 'blobs/blob-safety/' });
      expect(blobs.objects.length).toBe(1);

      const res = await SELF.fetch('http://localhost/v1/configs/blob-safety/race.bin', {
        headers: authHeaders(),
      });
      const body = await res.text();
      expect(res.status).toBe(200);
      expect(body).toBe('winner');
    });
  });

  describe('Version races on delete and rollback', () => {
    const target = { namespace: 'race-ns', key: 'settings', actorId: 'test' };
    const write = (n: number) => putConfig(env, { ...target, format: 'json', jsonValue: { n } });

    /** Another writer commits version 2 just before this operation's own batch runs. */
    const losesRace = () =>
      envWithBatch(async (statements) => {
        await write(2);
        await env.DB.batch(statements);
        throw new Error('expected the losing batch to be rejected');
      });

    it.each([
      ['delete', () => deleteConfig(losesRace(), target)],
      ['rollback', () => rollbackConfig(losesRace(), { ...target, targetVersion: 1 })],
    ])('returns a conflict and keeps the winning write when %s loses', async (_name, operation) => {
      await write(1);

      await expect(operation()).rejects.toMatchObject({ status: 409, code: 'VERSION_CONFLICT' });

      const current = await getConfig(env, target.namespace, target.key);
      expect(current?.record.version).toBe(2);
      expect(current?.jsonValue).toEqual({ n: 2 });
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

  describe('Missing and damaged blobs', () => {
    const put = (namespace: string, key: string, text: string) =>
      putConfig(env, {
        namespace,
        key,
        format: 'binary',
        binaryBytes: new TextEncoder().encode(text),
        actorId: 'test',
      });
    const blobKeyOf = async (namespace: string, key: string, version = 1) => {
      const row = await env.DB.prepare(
        'SELECT r2_key FROM config_versions WHERE namespace = ? AND key = ? AND version = ?',
      )
        .bind(namespace, key, version)
        .first<{ r2_key: string }>();
      return row!.r2_key;
    };

    it('has R2 verify the SHA-256 of an upload', async () => {
      const record = await put('hash-ns', 'a.bin', 'payload');
      const object = await env.BUCKET.head(await blobKeyOf('hash-ns', 'a.bin'));
      expect(object?.checksums.toJSON().sha256).toBe(record.checksum);
    });

    it('flags a lost value during sync without blocking the other keys', async () => {
      await put('lost-ns', 'gone.bin', 'gone');
      await put('lost-ns', 'kept.bin', 'kept');
      await env.BUCKET.delete(await blobKeyOf('lost-ns', 'gone.bin'));

      const pull = async (query: string) => {
        const res = await SELF.fetch(`http://localhost/v1/sync/lost-ns?${query}`, {
          headers: authHeaders(),
        });
        expect(res.status).toBe(200);
        return ((await res.json()) as { changes: Array<Record<string, unknown>> }).changes;
      };

      const [gone, kept] = await pull('since=0&includeValues=true');
      expect(gone).toMatchObject({ key: 'gone.bin', deleted: false, valueMissing: true });
      expect(gone).not.toHaveProperty('binaryBase64');
      expect(kept).toMatchObject({ key: 'kept.bin', binaryBase64: btoa('kept') });
      expect(kept).not.toHaveProperty('valueMissing');

      // Without values nothing is read from R2, so nothing is claimed about it
      const [metadataOnly] = await pull('since=0');
      expect(metadataOnly).not.toHaveProperty('valueMissing');
    });

    it('reports missing, damaged and orphaned blobs per namespace', async () => {
      const check = async () => {
        const res = await SELF.fetch('http://localhost/v1/check/check-ns', {
          headers: authHeaders(),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as BlobCheckReport;
      };

      await put('check-ns', 'old.bin', 'v1');
      await put('check-ns', 'old.bin', 'v2');
      await put('check-ns', 'damaged.bin', 'full content');
      await put('check-ns', 'shared.bin', 'v1');
      // Rollback reuses the v1 blob, so two versions refer to one object
      await rollbackConfig(env, {
        namespace: 'check-ns',
        key: 'shared.bin',
        targetVersion: 1,
        actorId: 'test',
      });
      // A namespace that only shares the name prefix must not leak into the report
      await put('check-ns-2', 'other.bin', 'other');

      expect(await check()).toMatchObject({
        ok: true,
        checkedVersions: 5,
        storedBlobs: 4,
        missing: { count: 0 },
        sizeMismatch: { count: 0 },
        orphaned: { count: 0 },
      });

      // An orphan alone is harmless
      await env.BUCKET.put('blobs/check-ns/orphan', 'abc');
      expect(await check()).toMatchObject({
        ok: true,
        orphaned: { count: 1, totalBytes: 3, items: [{ r2Key: 'blobs/check-ns/orphan' }] },
      });

      await env.BUCKET.delete(await blobKeyOf('check-ns', 'old.bin', 1));
      await env.BUCKET.delete(await blobKeyOf('check-ns', 'shared.bin', 1));
      await env.BUCKET.put(await blobKeyOf('check-ns', 'damaged.bin'), 'cut');

      const broken = await check();
      expect(broken.ok).toBe(false);
      expect(broken.missing.count).toBe(3);
      expect(broken.missing.items).toMatchObject([
        { key: 'old.bin', version: 1, current: false },
        { key: 'shared.bin', version: 1, current: false },
        { key: 'shared.bin', version: 2, current: true },
      ]);
      expect(broken.sizeMismatch).toMatchObject({
        count: 1,
        items: [{ key: 'damaged.bin', current: true, expectedBytes: 12, actualBytes: 3 }],
      });
    });

    it('follows every page of the R2 listing', async () => {
      for (const key of ['a.bin', 'b.bin', 'c.bin']) await put('pages-ns', key, key);
      const bucket = {
        list: (options: R2ListOptions) => env.BUCKET.list({ ...options, limit: 1 }),
      };

      const report = await checkNamespaceBlobs(
        { ...env, BUCKET: bucket as unknown as R2Bucket },
        'pages-ns',
      );
      expect(report).toMatchObject({ ok: true, checkedVersions: 3, storedBlobs: 3 });
    });

    it('requires admin on the namespace, over both REST and RPC', async () => {
      const tokenFor = async (scope: string, namespace: string) => {
        const res = await SELF.fetch('http://localhost/v1/tokens', {
          method: 'POST',
          headers: authHeaders(MASTER_KEY, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name: 'check', scopes: [scope], namespaces: [namespace] }),
        });
        return ((await res.json()) as { token: string }).token;
      };
      const call = async (token: string) => {
        const rest = await SELF.fetch('http://localhost/v1/check/acl-ns', {
          headers: authHeaders(token),
        });
        await rest.text();
        const rpc = await SELF.fetch('http://localhost/rpc', {
          method: 'POST',
          headers: authHeaders(token, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'storage.check',
            params: { namespace: 'acl-ns' },
          }),
        });
        const body = (await rpc.json()) as { result?: BlobCheckReport; error?: { code: number } };
        return [rest.status, body.error?.code ?? body.result?.ok];
      };

      expect(await call(await tokenFor('write', 'acl-ns'))).toEqual([403, -32003]);
      expect(await call(await tokenFor('admin', 'other-ns'))).toEqual([403, -32003]);
      expect(await call(await tokenFor('admin', 'acl-ns'))).toEqual([200, true]);
    });
  });

  describe('skipIfUnchanged', () => {
    const target = { namespace: 'skip-ns', key: 'settings', actorId: 'test' };
    const base = { ...target, format: 'json' as const, jsonValue: { a: 1 }, metadata: { env: 'prod' } };
    const skip = { skipIfUnchanged: true };

    it('keeps version and seq when nothing changed, and is off by default', async () => {
      const first = await putConfig(env, base);
      const again = await putConfig(env, { ...base, ...skip, message: 'same content' });
      expect(again).toEqual({ ...first, unchanged: true });

      const byDefault = await putConfig(env, base);
      expect(byDefault.version).toBe(2);
      expect(byDefault).not.toHaveProperty('unchanged');
    });

    it.each([
      ['value', { jsonValue: { a: 2 } }],
      ['content type', { contentType: 'application/vnd.meow+json' }],
      ['encrypted flag', { encrypted: true }],
      ['encryption metadata', { encryptionMeta: { alg: 'AES-256-GCM' } }],
      ['metadata', { metadata: { env: 'dev' } }],
      ['format', { format: 'binary' as const, binaryBytes: new TextEncoder().encode('{"a":1}'), contentType: 'application/json' }],
    ])('writes a new version when the %s changed', async (_name, change) => {
      await putConfig(env, base);
      const second = await putConfig(env, { ...base, ...change, ...skip });
      expect(second.version).toBe(2);
      expect(second).not.toHaveProperty('unchanged');
    });

    it('still enforces optimistic locking and restores deleted keys', async () => {
      await putConfig(env, base);
      await expect(
        putConfig(env, { ...base, ...skip, expectedVersion: 0 }),
      ).rejects.toMatchObject({ status: 409 });

      await deleteConfig(env, target);
      const restored = await putConfig(env, { ...base, ...skip });
      expect(restored).toMatchObject({ version: 3, deleted: false });
      expect(restored).not.toHaveProperty('unchanged');
    });

    it('skips an intact blob but rewrites a missing or damaged one', async () => {
      const blob = { ...target, format: 'binary' as const, binaryBytes: new Uint8Array([1, 2, 3]) };
      const only = async () => (await env.BUCKET.list({ prefix: 'blobs/skip-ns/' })).objects;

      await putConfig(env, blob);
      expect((await putConfig(env, { ...blob, ...skip })).unchanged).toBe(true);
      expect(await only()).toHaveLength(1);

      await env.BUCKET.delete((await only())[0]!.key);
      expect((await putConfig(env, { ...blob, ...skip })).version).toBe(2);

      await env.BUCKET.put((await only())[0]!.key, 'x');
      expect((await putConfig(env, { ...blob, ...skip })).version).toBe(3);
    });

    it('is available on every write endpoint', async () => {
      const url = 'http://localhost/v1/configs/skip-api';
      const send = async (path: string, method: string, type: string, body: string, header = false) => {
        const res = await SELF.fetch(path, {
          method,
          headers: authHeaders(MASTER_KEY, {
            'Content-Type': type,
            ...(header ? { 'X-Meow-Skip-If-Unchanged': 'true' } : {}),
          }),
          body,
        });
        return { status: res.status, body: (await res.json()) as any };
      };
      const json = 'application/json';
      const unchanged = { status: 200, body: { version: 1, unchanged: true } };

      const envelope = JSON.stringify({ value: { a: 1 }, skipIfUnchanged: true });
      expect((await send(`${url}/env`, 'PUT', json, envelope)).status).toBe(201);
      expect(await send(`${url}/env`, 'PUT', json, envelope)).toMatchObject(unchanged);

      expect((await send(`${url}/raw?raw=true`, 'PUT', json, '{"a":1}', true)).status).toBe(201);
      expect(await send(`${url}/raw?raw=true`, 'PUT', json, '{"a":1}', true)).toMatchObject(unchanged);

      const octet = 'application/octet-stream';
      expect((await send(`${url}/bin`, 'PUT', octet, 'bytes', true)).status).toBe(201);
      expect(await send(`${url}/bin`, 'PUT', octet, 'bytes', true)).toMatchObject(unchanged);

      const batch = JSON.stringify({ put: [{ key: 'env', value: { a: 1 }, skipIfUnchanged: true }] });
      expect(
        (await send('http://localhost/v1/sync/skip-api/batch', 'POST', json, batch)).body.put,
      ).toMatchObject([{ ok: true, version: 1, unchanged: true }]);

      const rpc = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'config.set',
        params: { namespace: 'skip-api', key: 'env', value: { a: 1 }, skipIfUnchanged: true },
      });
      expect((await send('http://localhost/rpc', 'POST', json, rpc)).body.result).toMatchObject({
        version: 1,
        unchanged: true,
      });
    });
  });

  describe('Pruning old versions and orphaned blobs', () => {
    const ns = 'prune-ns';
    const DAY = 24 * 60 * 60 * 1000;
    /** Uploads are stamped with the real time, so the prune itself runs two days later. */
    const now = new Date(Date.now() + 2 * DAY);
    const policy = { keepVersions: 2, keepDays: 30, dryRun: false };

    /** Writes one binary version per entry, each created that many days before `now`. */
    const seed = async (key: string, daysAgo: number[]) => {
      for (const days of daysAgo) {
        const { version } = await putConfig(env, {
          namespace: ns,
          key,
          format: 'binary',
          binaryBytes: new TextEncoder().encode(`${key} ${days} days ago`),
          actorId: 'test',
        });
        await env.DB.prepare(
          'UPDATE config_versions SET created_at = ? WHERE namespace = ? AND key = ? AND version = ?',
        )
          .bind(new Date(now.getTime() - days * DAY).toISOString(), ns, key, version)
          .run();
      }
    };
    const versionsOf = async (key: string) =>
      (await listVersions(env, ns, key)).map((v) => v.version);
    const blobCount = async () =>
      (await env.BUCKET.list({ prefix: `blobs/${ns}/` })).objects.length;
    const readText = async (key: string) => (await getConfig(env, ns, key))?.r2Object?.text();
    const rollbackToV1 = (key: string, bindings: AppBindings = env) =>
      rollbackConfig(bindings, { namespace: ns, key, targetVersion: 1, actorId: 'test' });
    const envWithList = (list: (options?: R2ListOptions) => Promise<R2Objects>): AppBindings => {
      const bucket = { list, delete: (keys: string | string[]) => env.BUCKET.delete(keys) };
      return { ...env, BUCKET: bucket as unknown as R2Bucket };
    };

    it('counts age from when a version was replaced, and always keeps the newest ones', async () => {
      // v2 is 90 days old but was live until 10 days ago, so a burst of writes cannot push it out
      await seed('burst.bin', [100, 90, 10, 9, 8, 7]);
      // Everything is ancient, yet the last two stay
      await seed('ancient.bin', [400, 300, 200]);

      const planned = await pruneNamespace(env, ns, { ...policy, dryRun: true }, now);
      expect(planned).toMatchObject({ dryRun: true, versions: { count: 2 }, blobs: { count: 2 } });
      expect(await versionsOf('burst.bin')).toHaveLength(6);
      expect(await blobCount()).toBe(9);

      const done = await pruneNamespace(env, ns, policy, now);
      expect(done).toEqual({ ...planned, dryRun: false });
      expect(done.versions.items).toMatchObject([
        { key: 'burst.bin', version: 1 },
        { key: 'ancient.bin', version: 1 },
      ]);
      expect(await versionsOf('burst.bin')).toEqual([6, 5, 4, 3, 2]);
      expect(await versionsOf('ancient.bin')).toEqual([3, 2]);
      expect(await blobCount()).toBe(7);
      expect(await readText('ancient.bin')).toBe('ancient.bin 200 days ago');
      expect(await checkNamespaceBlobs(env, ns)).toMatchObject({ ok: true, orphaned: { count: 0 } });

      // A second run has nothing left to do, and numbering continues
      expect(await pruneNamespace(env, ns, policy, now)).toMatchObject({
        versions: { count: 0 },
        blobs: { count: 0 },
      });
      await seed('ancient.bin', [1]);
      expect(await versionsOf('ancient.bin')).toEqual([4, 3, 2]);
    });

    it('keeps a blob that a rollback starts to share during the prune', async () => {
      await seed('shared.bin', [100, 90, 80]);
      const racing = envWithList(async (options) => {
        await rollbackToV1('shared.bin');
        return env.BUCKET.list(options);
      });

      await pruneNamespace(racing, ns, policy, now);
      expect(await versionsOf('shared.bin')).toEqual([4, 3]);
      expect(await readText('shared.bin')).toBe('shared.bin 100 days ago');
      expect(await checkNamespaceBlobs(env, ns)).toMatchObject({ ok: true });
    });

    it('fails a rollback whose target is pruned before it commits', async () => {
      await seed('target.bin', [100, 90, 80]);
      const racing = envWithBatch(async (statements) => {
        await pruneNamespace(env, ns, policy, now);
        await env.DB.batch(statements);
        throw new Error('expected the rollback to be rejected');
      });

      await expect(rollbackToV1('target.bin', racing)).rejects.toMatchObject({ status: 404 });
      expect(await versionsOf('target.bin')).toEqual([3, 2]);
      expect(await readText('target.bin')).toBe('target.bin 80 days ago');
    });

    it('removes orphans only once they are a day old', async () => {
      await env.BUCKET.put(`blobs/${ns}/orphan`, 'abc');
      await env.BUCKET.put(`blobs/${ns}-2/orphan`, 'other namespace');

      expect((await pruneNamespace(env, ns, policy)).blobs.count).toBe(0);
      expect(await blobCount()).toBe(1);
      expect((await pruneNamespace(env, ns, policy, now)).blobs).toEqual({ count: 1, totalBytes: 3 });
      expect(await blobCount()).toBe(0);
      expect(await env.BUCKET.head(`blobs/${ns}-2/orphan`)).not.toBeNull();
    });

    it('deletes nothing when R2 cannot be listed or a live value is lost', async () => {
      await seed('a.bin', [100, 90, 80]);
      const unlistable = envWithList(() => Promise.reject(new Error('list failed')));
      await expect(pruneNamespace(unlistable, ns, policy, now)).rejects.toThrow('list failed');

      const live = await env.DB.prepare('SELECT r2_key FROM configs WHERE namespace = ?')
        .bind(ns)
        .first<{ r2_key: string }>();
      await env.BUCKET.delete(live!.r2_key);
      await expect(pruneNamespace(env, ns, policy, now)).rejects.toMatchObject({
        status: 409,
        code: 'STORAGE_DAMAGED',
        details: { keys: ['a.bin'] },
      });

      expect(await versionsOf('a.bin')).toEqual([3, 2, 1]);
      expect(await blobCount()).toBe(2);
    });

    it('is a dry run by default, rejects unknown options and requires admin', async () => {
      await seed('api.bin', [100, 90, 80]);
      const post = async (path: string, body: unknown, token = MASTER_KEY) => {
        const res = await SELF.fetch(`http://localhost${path}`, {
          method: 'POST',
          headers: authHeaders(token, { 'Content-Type': 'application/json' }),
          body: JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json()) as any };
      };
      const url = `/v1/prune/${ns}`;
      const rpc = async (params: object, token?: string) =>
        (await post('/rpc', { jsonrpc: '2.0', id: 1, method: 'storage.prune', params }, token)).body;

      const defaults = (await post(url, {})).body as PruneReport;
      expect(defaults).toMatchObject({ dryRun: true, keepVersions: 10, keepDays: 30 });
      expect((await post(url, { keepVersions: 1 })).body.versions.count).toBe(2);
      expect((await rpc({ namespace: ns, keepVersions: 1 })).result.versions.count).toBe(2);

      expect((await post(url, { keepDay: 365, dryRun: false })).status).toBe(400);
      expect((await post(url, { keepVersions: 0, dryRun: false })).status).toBe(400);
      expect((await rpc({ namespace: ns, keepDay: 365, dryRun: false })).error.code).toBe(-32602);

      const writer = { name: 'w', scopes: ['write'], namespaces: [ns] };
      const { token } = (await post('/v1/tokens', writer)).body;
      const everything = { keepVersions: 1, dryRun: false };
      expect((await post(url, everything, token)).status).toBe(403);
      expect((await rpc({ namespace: ns, ...everything }, token)).error.code).toBe(-32003);
      expect(await versionsOf('api.bin')).toEqual([3, 2, 1]);

      expect((await post(url, everything)).body).toMatchObject({
        dryRun: false,
        versions: { count: 2 },
      });
      expect(await versionsOf('api.bin')).toEqual([3]);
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
