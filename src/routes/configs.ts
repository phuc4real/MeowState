import { Hono } from 'hono';
import { normalizeEtag } from '../lib/crypto';
import {
  assertValidKey,
  assertValidNamespace,
  encryptionMetaSchema,
  parseJsonHeader,
  parseOptionalInt,
  putJsonEnvelopeSchema,
  rollbackSchema,
  validationDetails,
} from '../lib/validation';
import { assertPermission } from '../services/auth';
import {
  deleteConfig,
  getConfig,
  getMaxPayloadBytes,
  listConfigs,
  listVersions,
  putConfig,
  rollbackConfig,
  type LoadedConfigPayload,
  type PutConfigResult,
} from '../services/storage';
import { Errors, type EncryptionMeta, type HonoAppEnv } from '../types';

export const configsRoutes = new Hono<HonoAppEnv>();

function attachConfigHeaders(headers: Headers, loaded: LoadedConfigPayload): void {
  const r = loaded.record;
  headers.set('ETag', r.etag);
  headers.set('X-Meow-Version', String(r.version));
  headers.set('X-Meow-Seq', String(r.seq));
  headers.set('X-Meow-Format', r.format);
  headers.set('X-Meow-Checksum', r.checksum);
  headers.set('X-Meow-Storage', r.storageType);
  headers.set('X-Meow-Encrypted', r.encrypted ? 'true' : 'false');
  if (r.encryptionMeta) {
    headers.set('X-Meow-Encryption-Meta', JSON.stringify(r.encryptionMeta));
  }
}

function buildGetResponse(loaded: LoadedConfigPayload, rawMode: boolean): Response {
  const headers = new Headers();
  attachConfigHeaders(headers, loaded);

  if (loaded.record.format === 'binary') {
    headers.set('Content-Type', loaded.record.contentType);
    headers.set('Content-Length', String(loaded.record.sizeBytes));
    return new Response(loaded.r2Object?.body ?? null, {
      status: 200,
      headers,
    });
  }

  if (rawMode) {
    headers.set('Content-Type', loaded.record.contentType);
    return new Response(loaded.inlineText ?? JSON.stringify(loaded.jsonValue), {
      status: 200,
      headers,
    });
  }

  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(
    JSON.stringify({
      ...loaded.record,
      value: loaded.jsonValue,
    }),
    { status: 200, headers },
  );
}

/** 201 only when this request created the key. */
function putStatus(record: PutConfigResult): 200 | 201 {
  return record.version === 1 && !record.unchanged ? 201 : 200;
}

// List configs in namespace
configsRoutes.get('/:namespace', async (c) => {
  const namespace = assertValidNamespace(c.req.param('namespace'));
  assertPermission(c.get('principal'), 'read', namespace);

  const prefix = c.req.query('prefix') || undefined;
  const includeDeleted = c.req.query('includeDeleted') === 'true';
  const limit = parseOptionalInt(c.req.query('limit'), 'limit');
  const cursor = c.req.query('cursor') || undefined;

  const result = await listConfigs(c.env, namespace, {
    prefix,
    includeDeleted,
    limit,
    cursor,
  });

  return c.json({
    namespace,
    ...result,
  });
});

// GET /:namespace/:path{.+}:
//   - /:namespace/:key/versions/:version  -> get historical version
//   - /:namespace/:key/versions           -> list version history
//   - /:namespace/:key                    -> get latest config (JSON envelope, raw JSON, or streamed Binary)
configsRoutes.get('/:namespace/:path{.+}', async (c) => {
  const namespace = assertValidNamespace(c.req.param('namespace'));
  const rawPath = c.req.param('path');
  assertPermission(c.get('principal'), 'read', namespace);

  // 1. Specific historical version: .../<key>/versions/<version>
  const versionMatch = rawPath.match(/^(.+)\/versions\/(\d+)$/);
  if (versionMatch?.[1] && versionMatch[2]) {
    const key = assertValidKey(versionMatch[1]);
    const version = Number(versionMatch[2]);
    const loaded = await getConfig(c.env, namespace, key, { version });
    if (!loaded) {
      throw Errors.notFound(`Config '${namespace}/${key}' version ${version} not found`);
    }
    if (loaded.record.deleted) {
      return c.json({ ...loaded.record, value: null }, 200);
    }
    const rawMode = c.req.query('raw') === 'true';
    return buildGetResponse(loaded, rawMode);
  }

  // 2. List version history: .../<key>/versions
  const versionsListMatch = rawPath.match(/^(.+)\/versions$/);
  if (versionsListMatch?.[1]) {
    const key = assertValidKey(versionsListMatch[1]);
    const limit = parseOptionalInt(c.req.query('limit'), 'limit') ?? 50;
    const versions = await listVersions(c.env, namespace, key, limit);
    return c.json({ namespace, key, versions });
  }

  // 3. Get latest config: .../<key>
  const key = assertValidKey(rawPath);
  const ifNoneMatch = c.req.header('If-None-Match');

  // Avoid fetching R2 body if client already has matching ETag
  if (ifNoneMatch) {
    const headOnly = await getConfig(c.env, namespace, key, { includePayload: false });
    if (!headOnly) {
      throw Errors.notFound(`Config '${namespace}/${key}' not found`);
    }
    if (normalizeEtag(ifNoneMatch) === normalizeEtag(headOnly.record.etag)) {
      const headers = new Headers();
      attachConfigHeaders(headers, headOnly);
      return new Response(null, { status: 304, headers });
    }
  }

  const loaded = await getConfig(c.env, namespace, key, { includePayload: true });
  if (!loaded) {
    throw Errors.notFound(`Config '${namespace}/${key}' not found`);
  }

  const rawMode = c.req.query('raw') === 'true';
  return buildGetResponse(loaded, rawMode);
});

// POST /:namespace/:key/rollback -> Rollback to a previous version
configsRoutes.post('/:namespace/:path{.+}', async (c) => {
  const namespace = assertValidNamespace(c.req.param('namespace'));
  const rawPath = c.req.param('path');

  const rollbackMatch = rawPath.match(/^(.+)\/rollback$/);
  if (!rollbackMatch?.[1]) {
    throw Errors.notFound(`Route POST /v1/configs/${namespace}/${rawPath} not found`);
  }

  const key = assertValidKey(rollbackMatch[1]);
  const principal = c.get('principal');
  assertPermission(principal, 'write', namespace);

  const body = await c.req.json().catch(() => {
    throw Errors.badRequest('Invalid JSON body');
  });

  const parsed = rollbackSchema.safeParse(body);
  if (!parsed.success) {
    throw Errors.badRequest('Validation failed', validationDetails(parsed.error));
  }

  const record = await rollbackConfig(c.env, {
    namespace,
    key,
    targetVersion: parsed.data.targetVersion,
    expectedVersion: parsed.data.expectedVersion,
    ifMatch: c.req.header('If-Match'),
    message: parsed.data.message,
    actorId: principal.id,
  });

  c.header('ETag', record.etag);
  c.header('X-Meow-Version', String(record.version));
  return c.json(record, 200);
});

// Put config (supports JSON envelope, raw JSON, or raw Binary payload)
configsRoutes.put('/:namespace/:key{.+}', async (c) => {
  const namespace = assertValidNamespace(c.req.param('namespace'));
  const key = assertValidKey(c.req.param('key'));
  const principal = c.get('principal');
  assertPermission(principal, 'write', namespace);

  const contentLengthHeader = c.req.header('Content-Length');
  const maxBytes = getMaxPayloadBytes(c.env);
  if (contentLengthHeader) {
    const declaredSize = Number(contentLengthHeader);
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
      throw Errors.payloadTooLarge(
        `Content-Length (${declaredSize} bytes) exceeds limit (${maxBytes} bytes)`,
      );
    }
  }

  const contentTypeHeader = c.req.header('Content-Type') ?? 'application/json';
  const formatQuery = c.req.query('format');
  const rawMode = c.req.query('raw') === 'true';
  const isJsonContentType = contentTypeHeader.toLowerCase().includes('application/json');
  const isBinary =
    formatQuery === 'binary' || (formatQuery !== 'json' && !isJsonContentType);

  const headerExpectedVersion = parseOptionalInt(
    c.req.header('X-Meow-Expected-Version'),
    'X-Meow-Expected-Version',
  );
  const ifMatch = c.req.header('If-Match');
  const headerEncrypted = c.req.header('X-Meow-Encrypted') === 'true';
  const headerMessage = c.req.header('X-Meow-Message') || undefined;
  const headerSkipIfUnchanged = c.req.header('X-Meow-Skip-If-Unchanged') === 'true';

  const rawEncryptionMeta = parseJsonHeader<unknown>(
    c.req.header('X-Meow-Encryption-Meta'),
    'X-Meow-Encryption-Meta',
  );
  let headerEncryptionMeta: EncryptionMeta | null = null;
  if (rawEncryptionMeta !== null) {
    const parsedMeta = encryptionMetaSchema.safeParse(rawEncryptionMeta);
    if (!parsedMeta.success) {
      throw Errors.badRequest('Invalid X-Meow-Encryption-Meta header', validationDetails(parsedMeta.error));
    }
    headerEncryptionMeta = parsedMeta.data;
  }

  const headerMetadata = parseJsonHeader<Record<string, unknown>>(
    c.req.header('X-Meow-Metadata'),
    'X-Meow-Metadata',
  );

  if (isBinary) {
    const buffer = await c.req.arrayBuffer();
    const record = await putConfig(c.env, {
      namespace,
      key,
      format: 'binary',
      contentType: contentTypeHeader.split(';')[0]?.trim() || 'application/octet-stream',
      binaryBytes: new Uint8Array(buffer),
      encrypted: headerEncrypted,
      encryptionMeta: headerEncryptionMeta,
      metadata: headerMetadata,
      expectedVersion: headerExpectedVersion,
      ifMatch,
      message: headerMessage,
      skipIfUnchanged: headerSkipIfUnchanged,
      actorId: principal.id,
    });

    c.header('ETag', record.etag);
    c.header('X-Meow-Version', String(record.version));
    return c.json(record, putStatus(record));
  }

  const parsedJson = await c.req.json().catch(() => {
    throw Errors.badRequest('Invalid JSON body');
  });

  if (rawMode) {
    const record = await putConfig(c.env, {
      namespace,
      key,
      format: 'json',
      contentType: 'application/json',
      jsonValue: parsedJson,
      encrypted: headerEncrypted,
      encryptionMeta: headerEncryptionMeta,
      metadata: headerMetadata,
      expectedVersion: headerExpectedVersion,
      ifMatch,
      message: headerMessage,
      skipIfUnchanged: headerSkipIfUnchanged,
      actorId: principal.id,
    });

    c.header('ETag', record.etag);
    c.header('X-Meow-Version', String(record.version));
    return c.json(record, putStatus(record));
  }

  const envelope = putJsonEnvelopeSchema.safeParse(parsedJson);
  if (!envelope.success) {
    throw Errors.badRequest(
      'Invalid JSON envelope. Pass { "value": ... } or use ?raw=true for raw JSON.',
      validationDetails(envelope.error),
    );
  }

  const record = await putConfig(c.env, {
    namespace,
    key,
    format: 'json',
    contentType: envelope.data.contentType ?? 'application/json',
    jsonValue: envelope.data.value,
    encrypted: envelope.data.encrypted ?? headerEncrypted,
    encryptionMeta: envelope.data.encryptionMeta ?? headerEncryptionMeta,
    metadata: envelope.data.metadata ?? headerMetadata,
    expectedVersion: envelope.data.expectedVersion ?? headerExpectedVersion,
    ifMatch,
    message: envelope.data.message ?? headerMessage,
    skipIfUnchanged: envelope.data.skipIfUnchanged ?? headerSkipIfUnchanged,
    actorId: principal.id,
  });

  c.header('ETag', record.etag);
  c.header('X-Meow-Version', String(record.version));
  return c.json(record, putStatus(record));
});

// Soft-delete config (records tombstone for delta sync)
configsRoutes.delete('/:namespace/:key{.+}', async (c) => {
  const namespace = assertValidNamespace(c.req.param('namespace'));
  const key = assertValidKey(c.req.param('key'));
  const principal = c.get('principal');
  assertPermission(principal, 'write', namespace);

  const expectedVersion = parseOptionalInt(
    c.req.header('X-Meow-Expected-Version'),
    'X-Meow-Expected-Version',
  );
  const ifMatch = c.req.header('If-Match');
  const message = c.req.header('X-Meow-Message') || undefined;

  const record = await deleteConfig(c.env, {
    namespace,
    key,
    expectedVersion,
    ifMatch,
    message,
    actorId: principal.id,
  });

  return c.json(record, 200);
});
