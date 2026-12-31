import { AppError, type AppBindings } from '../types';
import { listStoredBlobs, type StoredBlob } from './check';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A younger unreferenced blob may belong to a write that has not committed yet. */
const ORPHAN_GRACE_MS = DAY_MS;
/** R2 accepts at most 1000 keys per delete call. */
const R2_DELETE_BATCH = 1000;
/** Counts are always complete; only the listed examples are capped. */
const MAX_LISTED = 100;

/**
 * Versions outside the policy. Age counts from when a version was replaced, not from when it was
 * created: otherwise a burst of bad writes could push out a good version that was live until today.
 * The live version has rank 1 and no replacement, so it never matches.
 * Binds: namespace, keepVersions, cutoff.
 */
const PRUNABLE_VERSIONS = `
  SELECT seq, superseded_at FROM (
    SELECT seq,
      ROW_NUMBER() OVER (PARTITION BY key ORDER BY version DESC) AS newest_rank,
      LEAD(created_at) OVER (PARTITION BY key ORDER BY version) AS superseded_at
    FROM config_versions
    WHERE namespace = ?
  )
  WHERE newest_rank > ? AND superseded_at < ?`;

interface PlanRow {
  key: string;
  version: number;
  r2_key: string | null;
  superseded_at: string | null;
  is_current: number;
}

export interface PruneOptions {
  keepVersions: number;
  keepDays: number;
  dryRun: boolean;
}

export interface PruneReport extends PruneOptions {
  namespace: string;
  /** Versions removed, or that would be removed in a dry run. */
  versions: { count: number; items: Array<{ key: string; version: number; supersededAt: string }> };
  /** R2 objects removed, or that would be removed in a dry run. */
  blobs: { count: number; totalBytes: number };
}

/** Removes old versions of a namespace, then every R2 object that no version refers to. */
export async function pruneNamespace(
  env: AppBindings,
  namespace: string,
  options: PruneOptions,
  now = new Date(),
): Promise<PruneReport> {
  const { keepVersions, keepDays, dryRun } = options;
  const cutoff = new Date(now.getTime() - keepDays * DAY_MS).toISOString();

  // Nothing is deleted until both stores were read in full: an error up to here changes nothing.
  // D1 comes first, so that a blob uploaded in between is not mistaken for a missing one.
  const planned = await env.DB.prepare(
    `SELECT v.key, v.version, v.r2_key, p.superseded_at, c.key IS NOT NULL AS is_current
     FROM config_versions v
     LEFT JOIN (${PRUNABLE_VERSIONS}) p ON p.seq = v.seq
     LEFT JOIN configs c
       ON c.namespace = v.namespace AND c.key = v.key AND c.current_version = v.version
     WHERE v.namespace = ? AND (v.r2_key IS NOT NULL OR p.seq IS NOT NULL)
     ORDER BY v.seq ASC`,
  )
    .bind(namespace, keepVersions, cutoff, namespace)
    .all<PlanRow>();
  const stored = await listStoredBlobs(env, namespace);

  const prunable: PruneReport['versions']['items'] = [];
  const keptBlobs = new Set<string>();
  const lostKeys: string[] = [];
  for (const row of planned.results) {
    if (row.superseded_at !== null) {
      prunable.push({ key: row.key, version: row.version, supersededAt: row.superseded_at });
    } else if (row.r2_key) {
      keptBlobs.add(row.r2_key);
      if (row.is_current === 1 && !stored.has(row.r2_key)) lostKeys.push(row.key);
    }
  }

  // An older version may be the only way to repair these keys
  if (lostKeys.length > 0) {
    throw new AppError(
      409,
      'STORAGE_DAMAGED',
      `Refusing to prune: ${lostKeys.length} live value(s) are missing from R2. Repair or delete these keys first.`,
      -32010,
      { keys: lostKeys.slice(0, MAX_LISTED) },
    );
  }

  let versionCount = prunable.length;
  let referenced = keptBlobs;
  if (!dryRun) {
    const deleted = await env.DB.prepare(
      `DELETE FROM config_versions WHERE seq IN (SELECT seq FROM (${PRUNABLE_VERSIONS}))`,
    )
      .bind(namespace, keepVersions, cutoff)
      .run();
    versionCount = deleted.meta.changes;
    // Read again: a rollback may have started to share an old blob since the plan was made.
    // Once its rows are gone, no new reference to a blob can appear.
    referenced = await readReferencedBlobs(env, namespace);
  }

  const orphans = findOldOrphans(stored, referenced, now);
  if (!dryRun) {
    for (let i = 0; i < orphans.length; i += R2_DELETE_BATCH) {
      await env.BUCKET.delete(orphans.slice(i, i + R2_DELETE_BATCH).map((blob) => blob.r2Key));
    }
  }

  return {
    namespace,
    dryRun,
    keepVersions,
    keepDays,
    versions: { count: versionCount, items: prunable.slice(0, MAX_LISTED) },
    blobs: {
      count: orphans.length,
      totalBytes: orphans.reduce((sum, blob) => sum + blob.size, 0),
    },
  };
}

async function readReferencedBlobs(env: AppBindings, namespace: string): Promise<Set<string>> {
  const result = await env.DB.prepare(
    `SELECT r2_key FROM config_versions WHERE namespace = ? AND r2_key IS NOT NULL
     UNION
     SELECT r2_key FROM configs WHERE namespace = ? AND r2_key IS NOT NULL`,
  )
    .bind(namespace, namespace)
    .all<{ r2_key: string }>();
  return new Set(result.results.map((row) => row.r2_key));
}

function findOldOrphans(
  stored: Map<string, StoredBlob>,
  referenced: Set<string>,
  now: Date,
): Array<{ r2Key: string; size: number }> {
  const uploadedBefore = now.getTime() - ORPHAN_GRACE_MS;
  const orphans: Array<{ r2Key: string; size: number }> = [];
  for (const [r2Key, blob] of stored) {
    if (!referenced.has(r2Key) && blob.uploaded.getTime() < uploadedBefore) {
      orphans.push({ r2Key, size: blob.size });
    }
  }
  return orphans;
}
