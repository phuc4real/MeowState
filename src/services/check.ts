import type { AppBindings } from '../types';

/** Counts are always complete; only the listed examples are capped. */
const MAX_LISTED = 100;

interface BlobReferenceRow {
  key: string;
  version: number;
  r2_key: string;
  size_bytes: number;
  is_current: number;
}

export interface BrokenVersion {
  key: string;
  version: number;
  /** True when this is the live version, so normal reads of the key are affected. */
  current: boolean;
  r2Key: string;
}

export interface SizeMismatch extends BrokenVersion {
  expectedBytes: number;
  actualBytes: number;
}

export interface OrphanedBlob {
  r2Key: string;
  sizeBytes: number;
  uploadedAt: string;
}

export interface BlobCheckReport {
  namespace: string;
  /** False when data is missing or damaged. Orphans only waste space, so they do not count. */
  ok: boolean;
  checkedVersions: number;
  storedBlobs: number;
  missing: { count: number; items: BrokenVersion[] };
  sizeMismatch: { count: number; items: SizeMismatch[] };
  orphaned: { count: number; totalBytes: number; items: OrphanedBlob[] };
}

export interface StoredBlob {
  size: number;
  uploaded: Date;
}

/** Every R2 object of a namespace by key. Throws if any page of the listing fails. */
export async function listStoredBlobs(
  env: AppBindings,
  namespace: string,
): Promise<Map<string, StoredBlob>> {
  const stored = new Map<string, StoredBlob>();
  let cursor: string | undefined;
  do {
    const page = await env.BUCKET.list({ prefix: `blobs/${namespace}/`, cursor });
    for (const object of page.objects) {
      stored.set(object.key, { size: object.size, uploaded: object.uploaded });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return stored;
}

/** Compares the blobs that D1 versions refer to with what R2 really holds. Read-only. */
export async function checkNamespaceBlobs(
  env: AppBindings,
  namespace: string,
): Promise<BlobCheckReport> {
  // Read D1 before R2: a blob is uploaded before its row is written, so every row seen here
  // already has its blob. The other order would report writes in progress as missing.
  const result = await env.DB.prepare(
    `SELECT v.key, v.version, v.r2_key, v.size_bytes, c.key IS NOT NULL AS is_current
     FROM config_versions v
     LEFT JOIN configs c
       ON c.namespace = v.namespace AND c.key = v.key AND c.current_version = v.version
     WHERE v.namespace = ? AND v.r2_key IS NOT NULL
     ORDER BY v.seq ASC`,
  )
    .bind(namespace)
    .all<BlobReferenceRow>();
  const rows = result.results ?? [];

  const stored = await listStoredBlobs(env, namespace);

  const missing: BrokenVersion[] = [];
  const sizeMismatch: SizeMismatch[] = [];
  const referenced = new Set<string>();
  for (const row of rows) {
    referenced.add(row.r2_key);
    const version: BrokenVersion = {
      key: row.key,
      version: row.version,
      current: row.is_current === 1,
      r2Key: row.r2_key,
    };
    const blob = stored.get(row.r2_key);
    if (!blob) {
      missing.push(version);
    } else if (blob.size !== row.size_bytes) {
      sizeMismatch.push({ ...version, expectedBytes: row.size_bytes, actualBytes: blob.size });
    }
  }

  const orphaned: OrphanedBlob[] = [];
  for (const [r2Key, blob] of stored) {
    if (!referenced.has(r2Key)) {
      orphaned.push({ r2Key, sizeBytes: blob.size, uploadedAt: blob.uploaded.toISOString() });
    }
  }

  return {
    namespace,
    ok: missing.length === 0 && sizeMismatch.length === 0,
    checkedVersions: rows.length,
    storedBlobs: stored.size,
    missing: { count: missing.length, items: missing.slice(0, MAX_LISTED) },
    sizeMismatch: { count: sizeMismatch.length, items: sizeMismatch.slice(0, MAX_LISTED) },
    orphaned: {
      count: orphaned.length,
      totalBytes: orphaned.reduce((sum, blob) => sum + blob.sizeBytes, 0),
      items: orphaned.slice(0, MAX_LISTED),
    },
  };
}
