import { encodeBase64, formatEtag, normalizeEtag, sha256Hex } from '../lib/crypto';
import {
  AppBindings,
  ConfigFormat,
  ConfigRecord,
  ConfigVersionRecord,
  EncryptionMeta,
  Errors,
  StorageType,
  VersionOperation,
} from '../types';

const textEncoder = new TextEncoder();

interface ConfigRow {
  namespace: string;
  key: string;
  current_version: number;
  last_seq: number;
  format: ConfigFormat;
  content_type: string;
  storage_type: StorageType;
  inline_data: string | null;
  r2_key: string | null;
  size_bytes: number;
  checksum_sha256: string;
  etag: string;
  encrypted: number;
  encryption_meta: string | null;
  metadata: string | null;
  deleted: number;
  updated_at: string;
  updated_by: string;
}

interface VersionRow {
  seq: number;
  namespace: string;
  key: string;
  version: number;
  operation: VersionOperation;
  format: ConfigFormat;
  content_type: string;
  storage_type: StorageType;
  inline_data: string | null;
  r2_key: string | null;
  size_bytes: number;
  checksum_sha256: string;
  etag: string;
  encrypted: number;
  encryption_meta: string | null;
  metadata: string | null;
  commit_message: string | null;
  created_at: string;
  created_by: string;
}

/** True when another writer took the same version first, so D1 rolled the whole batch back. */
function isVersionRace(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('UNIQUE constraint failed');
}

function toCommitError(err: unknown): unknown {
  return isVersionRace(err)
    ? Errors.conflict('Concurrent write conflict; please retry with latest version')
    : err;
}

function getInlineThreshold(env: AppBindings): number {
  const parsed = Number(env.INLINE_THRESHOLD_BYTES ?? '65536');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 65536;
}

export function getMaxPayloadBytes(env: AppBindings): number {
  const parsed = Number(env.MAX_PAYLOAD_BYTES ?? '10485760');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10485760;
}

/** Room for the largest payload as base64, plus the JSON around it. */
export function getMaxRequestBytes(env: AppBindings): number {
  return Math.ceil((getMaxPayloadBytes(env) * 4) / 3) + 1024 * 1024;
}

const MAX_RESPONSE_VALUE_BYTES = 16 * 1024 * 1024;
const MAX_METADATA_BYTES = 16 * 1024;

/** Limits the values that one JSON answer holds in memory. Binary downloads are streamed and need none. */
export class ResponseBudget {
  #left: number;

  constructor(env: AppBindings) {
    // A single value always fits.
    this.#left = Math.max(MAX_RESPONSE_VALUE_BYTES, getMaxPayloadBytes(env));
  }

  fits(bytes: number): boolean {
    return bytes <= this.#left;
  }

  take(bytes: number): void {
    if (!this.fits(bytes)) {
      throw Errors.payloadTooLarge('The values are too large for one response; ask for fewer at a time');
    }
    this.#left -= bytes;
  }
}

function serializeMetadata(name: string, value: object | null | undefined): string | null {
  if (!value) return null;
  const json = JSON.stringify(value);
  if (textEncoder.encode(json).byteLength > MAX_METADATA_BYTES) {
    throw Errors.payloadTooLarge(`${name} exceeds limit (${MAX_METADATA_BYTES} bytes)`);
  }
  return json;
}

function mapConfigRow(row: ConfigRow): ConfigRecord {
  return {
    namespace: row.namespace,
    key: row.key,
    version: row.current_version,
    seq: row.last_seq,
    format: row.format,
    contentType: row.content_type,
    storageType: row.storage_type,
    sizeBytes: row.size_bytes,
    checksum: row.checksum_sha256,
    etag: row.etag,
    encrypted: row.encrypted === 1,
    encryptionMeta: row.encryption_meta ? (JSON.parse(row.encryption_meta) as EncryptionMeta) : null,
    metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
    deleted: row.deleted === 1,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

function mapVersionRow(row: VersionRow): ConfigVersionRecord {
  return {
    seq: row.seq,
    namespace: row.namespace,
    key: row.key,
    version: row.version,
    operation: row.operation,
    format: row.format,
    contentType: row.content_type,
    storageType: row.storage_type,
    sizeBytes: row.size_bytes,
    checksum: row.checksum_sha256,
    etag: row.etag,
    encrypted: row.encrypted === 1,
    encryptionMeta: row.encryption_meta ? (JSON.parse(row.encryption_meta) as EncryptionMeta) : null,
    metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
    commitMessage: row.commit_message,
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

function checkOptimisticLock(
  existing: ConfigRow | null,
  expectedVersion?: number,
  ifMatch?: string,
): void {
  const currentVersion = existing ? existing.current_version : 0;

  if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
    throw Errors.conflict(
      `Version conflict: expected version ${expectedVersion}, but current version is ${currentVersion}`,
      {
        expectedVersion,
        currentVersion,
        currentEtag: existing?.etag ?? null,
      },
    );
  }

  if (ifMatch !== undefined && ifMatch.trim() !== '') {
    const trimmed = ifMatch.trim();
    if (trimmed === '*') {
      if (!existing || existing.deleted === 1) {
        throw Errors.preconditionFailed('Precondition failed: config does not exist');
      }
      return;
    }
    if (!existing || normalizeEtag(trimmed) !== normalizeEtag(existing.etag)) {
      throw Errors.preconditionFailed('Precondition failed: ETag mismatch', {
        expectedEtag: trimmed,
        currentEtag: existing?.etag ?? null,
        currentVersion,
      });
    }
  }
}

export interface PutConfigInput {
  namespace: string;
  key: string;
  format: ConfigFormat;
  contentType?: string;
  jsonValue?: unknown;
  binaryBytes?: Uint8Array;
  encrypted?: boolean;
  encryptionMeta?: EncryptionMeta | null;
  metadata?: Record<string, unknown> | null;
  expectedVersion?: number;
  ifMatch?: string;
  message?: string;
  /** Return the current version instead of creating a new one when nothing would change. */
  skipIfUnchanged?: boolean;
  actorId: string;
}

export interface PutConfigResult extends ConfigRecord {
  /** Set when `skipIfUnchanged` applied and no version was created. */
  unchanged?: true;
}

/** Whether the stored value of an R2-backed row can still be read. */
async function hasIntactBlob(env: AppBindings, row: ConfigRow): Promise<boolean> {
  if (row.storage_type !== 'r2') return true;
  const blob = row.r2_key ? await env.BUCKET.head(row.r2_key) : null;
  return blob?.size === row.size_bytes;
}

export async function putConfig(
  env: AppBindings,
  input: PutConfigInput,
): Promise<PutConfigResult> {
  const maxBytes = getMaxPayloadBytes(env);
  const inlineThreshold = getInlineThreshold(env);

  let rawBytes: Uint8Array;
  let serializedJson: string | null = null;
  let contentType: string;

  if (input.format === 'json') {
    if (input.jsonValue === undefined) {
      throw Errors.badRequest('JSON config requires a value');
    }
    serializedJson = JSON.stringify(input.jsonValue);
    rawBytes = textEncoder.encode(serializedJson);
    contentType = input.contentType ?? 'application/json';
  } else {
    if (!input.binaryBytes) {
      throw Errors.badRequest('Binary config requires binary payload');
    }
    rawBytes = input.binaryBytes;
    contentType = input.contentType ?? 'application/octet-stream';
  }

  if (rawBytes.byteLength > maxBytes) {
    throw Errors.payloadTooLarge(
      `Payload size (${rawBytes.byteLength} bytes) exceeds limit (${maxBytes} bytes)`,
    );
  }

  const encryptionMetaJson = serializeMetadata('encryptionMeta', input.encryptionMeta);
  const metadataJson = serializeMetadata('metadata', input.metadata);

  const existing = await env.DB.prepare(
    `SELECT * FROM configs WHERE namespace = ? AND key = ?`,
  )
    .bind(input.namespace, input.key)
    .first<ConfigRow>();

  checkOptimisticLock(existing, input.expectedVersion, input.ifMatch);

  const nextVersion = (existing?.current_version ?? 0) + 1;
  const checksum = await sha256Hex(rawBytes);
  const encryptedFlag = input.encrypted ? 1 : 0;

  if (
    input.skipIfUnchanged &&
    existing &&
    existing.deleted === 0 &&
    existing.checksum_sha256 === checksum &&
    existing.format === input.format &&
    existing.content_type === contentType &&
    existing.encrypted === encryptedFlag &&
    existing.encryption_meta === encryptionMetaJson &&
    existing.metadata === metadataJson &&
    // Writing the same value again is how a lost blob gets repaired, so never skip that
    (await hasIntactBlob(env, existing))
  ) {
    return { ...mapConfigRow(existing), unchanged: true };
  }

  const etag = formatEtag(nextVersion, checksum);
  const nowIso = new Date().toISOString();

  const useR2 = input.format === 'binary' || rawBytes.byteLength > inlineThreshold;
  const storageType: StorageType = useR2 ? 'r2' : 'inline';
  let r2Key: string | null = null;
  const inlineData: string | null = useR2 ? null : serializedJson;

  if (useR2) {
    const keyHash = await sha256Hex(input.key);
    r2Key = `blobs/${input.namespace}/${keyHash}/v${nextVersion}-${crypto.randomUUID()}`;
    await env.BUCKET.put(r2Key, rawBytes, {
      // R2 rejects the upload if the bytes it received do not match
      sha256: checksum,
      httpMetadata: {
        contentType,
      },
      customMetadata: {
        namespace: input.namespace,
        key: input.key,
        version: String(nextVersion),
        checksum,
        encrypted: input.encrypted ? '1' : '0',
      },
    });
  }

  try {
    const insertVersionStmt = env.DB.prepare(
      `INSERT INTO config_versions (
        namespace, key, version, operation, format, content_type,
        storage_type, inline_data, r2_key, size_bytes, checksum_sha256, etag,
        encrypted, encryption_meta, metadata, commit_message, created_at, created_by
      ) VALUES (?, ?, ?, 'put', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING seq`,
    ).bind(
      input.namespace,
      input.key,
      nextVersion,
      input.format,
      contentType,
      storageType,
      inlineData,
      r2Key,
      rawBytes.byteLength,
      checksum,
      etag,
      encryptedFlag,
      encryptionMetaJson,
      metadataJson,
      input.message ?? null,
      nowIso,
      input.actorId,
    );

    const upsertConfigStmt = env.DB.prepare(
      `INSERT INTO configs (
        namespace, key, current_version, last_seq, format, content_type,
        storage_type, inline_data, r2_key, size_bytes, checksum_sha256, etag,
        encrypted, encryption_meta, metadata, deleted, updated_at, updated_by
      ) VALUES (
        ?, ?, ?,
        (SELECT seq FROM config_versions WHERE namespace = ? AND key = ? AND version = ?),
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?
      )
      ON CONFLICT(namespace, key) DO UPDATE SET
        current_version = excluded.current_version,
        last_seq = excluded.last_seq,
        format = excluded.format,
        content_type = excluded.content_type,
        storage_type = excluded.storage_type,
        inline_data = excluded.inline_data,
        r2_key = excluded.r2_key,
        size_bytes = excluded.size_bytes,
        checksum_sha256 = excluded.checksum_sha256,
        etag = excluded.etag,
        encrypted = excluded.encrypted,
        encryption_meta = excluded.encryption_meta,
        metadata = excluded.metadata,
        deleted = 0,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by`,
    ).bind(
      input.namespace,
      input.key,
      nextVersion,
      input.namespace,
      input.key,
      nextVersion,
      input.format,
      contentType,
      storageType,
      inlineData,
      r2Key,
      rawBytes.byteLength,
      checksum,
      etag,
      encryptedFlag,
      encryptionMetaJson,
      metadataJson,
      nowIso,
      input.actorId,
    );

    const results = await env.DB.batch([insertVersionStmt, upsertConfigStmt]);
    const insertedRow = results[0]?.results?.[0] as { seq: number } | undefined;
    const seq = insertedRow?.seq ?? 0;

    return {
      namespace: input.namespace,
      key: input.key,
      version: nextVersion,
      seq,
      format: input.format,
      contentType,
      storageType,
      sizeBytes: rawBytes.byteLength,
      checksum,
      etag,
      encrypted: input.encrypted ?? false,
      encryptionMeta: input.encryptionMeta ?? null,
      metadata: input.metadata ?? null,
      deleted: false,
      updatedAt: nowIso,
      updatedBy: input.actorId,
    };
  } catch (err) {
    // Only a lost version race proves the batch rolled back and nothing references this blob.
    // Any other error may arrive after D1 committed (e.g. lost response), so keep the blob:
    // an orphan only wastes space, a missing blob loses the config
    if (r2Key && isVersionRace(err)) {
      await env.BUCKET.delete(r2Key).catch(() => {});
    }
    throw toCommitError(err);
  }
}

export interface LoadedConfigPayload {
  record: ConfigRecord;
  jsonValue?: unknown;
  r2Object?: R2ObjectBody | null;
  inlineText?: string | null;
}

export async function getConfig(
  env: AppBindings,
  namespace: string,
  key: string,
  options?: {
    version?: number;
    includePayload?: boolean;
    includeDeleted?: boolean;
    budget?: ResponseBudget;
  },
): Promise<LoadedConfigPayload | null> {
  const includePayload = options?.includePayload ?? true;

  if (options?.version !== undefined) {
    const verRow = await env.DB.prepare(
      `SELECT * FROM config_versions WHERE namespace = ? AND key = ? AND version = ?`,
    )
      .bind(namespace, key, options.version)
      .first<VersionRow>();

    if (!verRow) return null;

    const record: ConfigRecord = {
      namespace: verRow.namespace,
      key: verRow.key,
      version: verRow.version,
      seq: verRow.seq,
      format: verRow.format,
      contentType: verRow.content_type,
      storageType: verRow.storage_type,
      sizeBytes: verRow.size_bytes,
      checksum: verRow.checksum_sha256,
      etag: verRow.etag,
      encrypted: verRow.encrypted === 1,
      encryptionMeta: verRow.encryption_meta
        ? (JSON.parse(verRow.encryption_meta) as EncryptionMeta)
        : null,
      metadata: verRow.metadata ? (JSON.parse(verRow.metadata) as Record<string, unknown>) : null,
      deleted: verRow.operation === 'delete',
      updatedAt: verRow.created_at,
      updatedBy: verRow.created_by,
    };

    if (!includePayload || record.deleted) {
      return { record };
    }

    options?.budget?.take(record.sizeBytes);
    return hydratePayload(env, record, verRow.inline_data, verRow.r2_key);
  }

  const row = await env.DB.prepare(
    `SELECT * FROM configs WHERE namespace = ? AND key = ?`,
  )
    .bind(namespace, key)
    .first<ConfigRow>();

  if (!row) return null;
  if (row.deleted === 1 && !options?.includeDeleted) return null;

  const record = mapConfigRow(row);
  if (!includePayload || record.deleted) {
    return { record };
  }

  options?.budget?.take(record.sizeBytes);
  return hydratePayload(env, record, row.inline_data, row.r2_key);
}

async function hydratePayload(
  env: AppBindings,
  record: ConfigRecord,
  inlineData: string | null,
  r2Key: string | null,
): Promise<LoadedConfigPayload> {
  if (record.storageType === 'inline' && inlineData !== null) {
    return {
      record,
      inlineText: inlineData,
      jsonValue: record.format === 'json' ? JSON.parse(inlineData) : undefined,
    };
  }

  if (record.storageType === 'r2' && r2Key) {
    const r2Object = await env.BUCKET.get(r2Key);
    if (!r2Object) {
      throw Errors.internal(`Backing R2 object missing for ${record.namespace}/${record.key}@v${record.version}`);
    }
    if (record.format === 'json') {
      const text = await r2Object.text();
      return {
        record,
        inlineText: text,
        jsonValue: JSON.parse(text),
      };
    }
    return {
      record,
      r2Object,
    };
  }

  return { record };
}

export async function deleteConfig(
  env: AppBindings,
  input: {
    namespace: string;
    key: string;
    expectedVersion?: number;
    ifMatch?: string;
    message?: string;
    actorId: string;
  },
): Promise<ConfigRecord> {
  const existing = await env.DB.prepare(
    `SELECT * FROM configs WHERE namespace = ? AND key = ?`,
  )
    .bind(input.namespace, input.key)
    .first<ConfigRow>();

  if (!existing || existing.deleted === 1) {
    throw Errors.notFound(`Config '${input.namespace}/${input.key}' not found`);
  }

  checkOptimisticLock(existing, input.expectedVersion, input.ifMatch);

  const nextVersion = existing.current_version + 1;
  const emptyChecksum = await sha256Hex('');
  const etag = formatEtag(nextVersion, emptyChecksum);
  const nowIso = new Date().toISOString();

  const insertVersionStmt = env.DB.prepare(
    `INSERT INTO config_versions (
      namespace, key, version, operation, format, content_type,
      storage_type, inline_data, r2_key, size_bytes, checksum_sha256, etag,
      encrypted, encryption_meta, metadata, commit_message, created_at, created_by
    ) VALUES (?, ?, ?, 'delete', ?, ?, 'none', NULL, NULL, 0, ?, ?, 0, NULL, NULL, ?, ?, ?)
    RETURNING seq`,
  ).bind(
    input.namespace,
    input.key,
    nextVersion,
    existing.format,
    existing.content_type,
    emptyChecksum,
    etag,
    input.message ?? null,
    nowIso,
    input.actorId,
  );

  const updateConfigStmt = env.DB.prepare(
    `UPDATE configs SET
      current_version = ?,
      last_seq = (SELECT seq FROM config_versions WHERE namespace = ? AND key = ? AND version = ?),
      storage_type = 'none',
      inline_data = NULL,
      r2_key = NULL,
      size_bytes = 0,
      checksum_sha256 = ?,
      etag = ?,
      encrypted = 0,
      encryption_meta = NULL,
      deleted = 1,
      updated_at = ?,
      updated_by = ?
     WHERE namespace = ? AND key = ?`,
  ).bind(
    nextVersion,
    input.namespace,
    input.key,
    nextVersion,
    emptyChecksum,
    etag,
    nowIso,
    input.actorId,
    input.namespace,
    input.key,
  );

  const results = await env.DB.batch([insertVersionStmt, updateConfigStmt]).catch((err) => {
    throw toCommitError(err);
  });
  const insertedRow = results[0]?.results?.[0] as { seq: number } | undefined;

  return {
    namespace: input.namespace,
    key: input.key,
    version: nextVersion,
    seq: insertedRow?.seq ?? 0,
    format: existing.format,
    contentType: existing.content_type,
    storageType: 'none',
    sizeBytes: 0,
    checksum: emptyChecksum,
    etag,
    encrypted: false,
    encryptionMeta: null,
    metadata: null,
    deleted: true,
    updatedAt: nowIso,
    updatedBy: input.actorId,
  };
}

export async function listConfigs(
  env: AppBindings,
  namespace: string,
  options?: { prefix?: string; includeDeleted?: boolean; limit?: number; cursor?: string },
): Promise<{ items: ConfigRecord[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
  const conditions = ['namespace = ?'];
  const params: unknown[] = [namespace];

  if (!options?.includeDeleted) {
    conditions.push('deleted = 0');
  }
  if (options?.prefix) {
    // Not LIKE: it ignores case, reads "_" as a wildcard, and D1 refuses patterns over 50 bytes.
    conditions.push('substr(key, 1, length(?)) = ?');
    params.push(options.prefix, options.prefix);
  }
  if (options?.cursor) {
    conditions.push('key > ?');
    params.push(options.cursor);
  }

  params.push(limit + 1);

  const sql = `SELECT * FROM configs WHERE ${conditions.join(' AND ')} ORDER BY key ASC LIMIT ?`;
  const result = await env.DB.prepare(sql).bind(...params).all<ConfigRow>();
  const rows = result.results ?? [];

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? page[page.length - 1]!.key : null;

  return {
    items: page.map(mapConfigRow),
    nextCursor,
  };
}

export interface NamespaceSummary {
  namespace: string;
  configs: number;
  deleted: number;
  sizeBytes: number;
  updatedAt: string;
}

/** Namespaces exist through their configs. Sizes count the latest versions only. */
export async function listNamespaces(env: AppBindings): Promise<NamespaceSummary[]> {
  const result = await env.DB.prepare(
    `SELECT namespace,
            SUM(deleted = 0) AS configs,
            SUM(deleted = 1) AS deleted,
            SUM(size_bytes) AS sizeBytes,
            MAX(updated_at) AS updatedAt
     FROM configs
     GROUP BY namespace
     ORDER BY namespace`,
  ).all<NamespaceSummary>();
  return result.results ?? [];
}

export async function listVersions(
  env: AppBindings,
  namespace: string,
  key: string,
  limit = 50,
): Promise<ConfigVersionRecord[]> {
  const safeLimit = Math.min(Math.max(limit, 1), 200);
  const result = await env.DB.prepare(
    `SELECT * FROM config_versions
     WHERE namespace = ? AND key = ?
     ORDER BY version DESC
     LIMIT ?`,
  )
    .bind(namespace, key, safeLimit)
    .all<VersionRow>();

  return (result.results ?? []).map(mapVersionRow);
}

export async function rollbackConfig(
  env: AppBindings,
  input: {
    namespace: string;
    key: string;
    targetVersion: number;
    expectedVersion?: number;
    ifMatch?: string;
    message?: string;
    actorId: string;
  },
): Promise<ConfigRecord> {
  const [existing, target] = await Promise.all([
    env.DB.prepare(`SELECT * FROM configs WHERE namespace = ? AND key = ?`)
      .bind(input.namespace, input.key)
      .first<ConfigRow>(),
    env.DB.prepare(
      `SELECT * FROM config_versions WHERE namespace = ? AND key = ? AND version = ?`,
    )
      .bind(input.namespace, input.key, input.targetVersion)
      .first<VersionRow>(),
  ]);

  if (!target) {
    throw Errors.notFound(
      `Version ${input.targetVersion} not found for '${input.namespace}/${input.key}'`,
    );
  }
  if (target.operation === 'delete') {
    throw Errors.badRequest('Cannot rollback to a deleted tombstone version');
  }

  checkOptimisticLock(existing, input.expectedVersion, input.ifMatch);

  const nextVersion = (existing?.current_version ?? 0) + 1;
  const etag = formatEtag(nextVersion, target.checksum_sha256);
  const nowIso = new Date().toISOString();
  const commitMessage = input.message ?? `Rollback to v${input.targetVersion}`;

  // Reading the checksum again inside the batch makes it fail if a prune removed the target in the
  // meantime (NULL is not allowed here), so a rollback can never point at a deleted blob
  const insertVersionStmt = env.DB.prepare(
    `INSERT INTO config_versions (
      namespace, key, version, operation, format, content_type,
      storage_type, inline_data, r2_key, size_bytes, checksum_sha256, etag,
      encrypted, encryption_meta, metadata, commit_message, created_at, created_by
    ) VALUES (
      ?, ?, ?, 'rollback', ?, ?, ?, ?, ?, ?,
      (SELECT checksum_sha256 FROM config_versions WHERE namespace = ? AND key = ? AND version = ?),
      ?, ?, ?, ?, ?, ?, ?
    )
    RETURNING seq`,
  ).bind(
    input.namespace,
    input.key,
    nextVersion,
    target.format,
    target.content_type,
    target.storage_type,
    target.inline_data,
    target.r2_key,
    target.size_bytes,
    input.namespace,
    input.key,
    input.targetVersion,
    etag,
    target.encrypted,
    target.encryption_meta,
    target.metadata,
    commitMessage,
    nowIso,
    input.actorId,
  );

  const upsertConfigStmt = env.DB.prepare(
    `INSERT INTO configs (
      namespace, key, current_version, last_seq, format, content_type,
      storage_type, inline_data, r2_key, size_bytes, checksum_sha256, etag,
      encrypted, encryption_meta, metadata, deleted, updated_at, updated_by
    ) VALUES (
      ?, ?, ?,
      (SELECT seq FROM config_versions WHERE namespace = ? AND key = ? AND version = ?),
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?
    )
    ON CONFLICT(namespace, key) DO UPDATE SET
      current_version = excluded.current_version,
      last_seq = excluded.last_seq,
      format = excluded.format,
      content_type = excluded.content_type,
      storage_type = excluded.storage_type,
      inline_data = excluded.inline_data,
      r2_key = excluded.r2_key,
      size_bytes = excluded.size_bytes,
      checksum_sha256 = excluded.checksum_sha256,
      etag = excluded.etag,
      encrypted = excluded.encrypted,
      encryption_meta = excluded.encryption_meta,
      metadata = excluded.metadata,
      deleted = 0,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by`,
  ).bind(
    input.namespace,
    input.key,
    nextVersion,
    input.namespace,
    input.key,
    nextVersion,
    target.format,
    target.content_type,
    target.storage_type,
    target.inline_data,
    target.r2_key,
    target.size_bytes,
    target.checksum_sha256,
    etag,
    target.encrypted,
    target.encryption_meta,
    target.metadata,
    nowIso,
    input.actorId,
  );

  const results = await env.DB.batch([insertVersionStmt, upsertConfigStmt]).catch((err) => {
    if (String(err).includes('NOT NULL constraint failed: config_versions.checksum_sha256')) {
      throw Errors.notFound(
        `Version ${input.targetVersion} of '${input.namespace}/${input.key}' was pruned`,
      );
    }
    throw toCommitError(err);
  });
  const insertedRow = results[0]?.results?.[0] as { seq: number } | undefined;

  return {
    namespace: input.namespace,
    key: input.key,
    version: nextVersion,
    seq: insertedRow?.seq ?? 0,
    format: target.format,
    contentType: target.content_type,
    storageType: target.storage_type,
    sizeBytes: target.size_bytes,
    checksum: target.checksum_sha256,
    etag,
    encrypted: target.encrypted === 1,
    encryptionMeta: target.encryption_meta
      ? (JSON.parse(target.encryption_meta) as EncryptionMeta)
      : null,
    metadata: target.metadata ? (JSON.parse(target.metadata) as Record<string, unknown>) : null,
    deleted: false,
    updatedAt: nowIso,
    updatedBy: input.actorId,
  };
}

export interface SyncChangeItem extends ConfigRecord {
  value?: unknown;
  binaryBase64?: string;
  /** Set when values were requested but the backing R2 object is gone. */
  valueMissing?: true;
}

export async function pullSync(
  env: AppBindings,
  namespace: string,
  options?: { since?: number; includeValues?: boolean; limit?: number; budget?: ResponseBudget },
): Promise<{ namespace: string; cursor: number; hasMore: boolean; changes: SyncChangeItem[] }> {
  const since = Math.max(options?.since ?? 0, 0);
  const limit = Math.min(Math.max(options?.limit ?? 100, 1), 200);
  const includeValues = options?.includeValues ?? false;

  const result = await env.DB.prepare(
    `SELECT * FROM configs
     WHERE namespace = ? AND last_seq > ?
     ORDER BY last_seq ASC
     LIMIT ?`,
  )
    .bind(namespace, since, limit + 1)
    .all<ConfigRow>();

  const rows = result.results ?? [];
  const page = rows.slice(0, limit);

  const changes: SyncChangeItem[] = [];
  for (const row of page) {
    const record = mapConfigRow(row);
    if (includeValues && options?.budget) {
      // The rest goes on the next page.
      if (changes.length > 0 && !options.budget.fits(record.sizeBytes)) break;
      options.budget.take(record.sizeBytes);
    }
    const item: SyncChangeItem = { ...record };

    if (includeValues && !record.deleted) {
      if (record.storageType === 'inline' && row.inline_data !== null) {
        item.value = JSON.parse(row.inline_data);
      } else if (record.storageType === 'r2' && row.r2_key) {
        const obj = await env.BUCKET.get(row.r2_key);
        if (obj) {
          if (record.format === 'json') {
            item.value = JSON.parse(await obj.text());
          } else {
            const buf = new Uint8Array(await obj.arrayBuffer());
            item.binaryBase64 = encodeBase64(buf);
          }
        } else {
          // Flag instead of throwing: one lost blob must not block the whole namespace
          item.valueMissing = true;
        }
      }
    }

    changes.push(item);
  }

  const hasMore = changes.length < rows.length;
  const cursor = changes.at(-1)?.seq ?? since;

  return {
    namespace,
    cursor,
    hasMore,
    changes,
  };
}
