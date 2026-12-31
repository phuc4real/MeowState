export interface RemoteFile {
  version: number;
  etag: string;
  deleted: boolean;
}

/** What a file was when this folder and the server last agreed on it. */
export interface SyncedFile {
  version: number;
  etag: string;
  /** null: both sides agreed that it is deleted. */
  hash: string | null;
}

export type Action = 'upload' | 'delete-remote' | 'download' | 'delete-local' | 'conflict';

/**
 * compare: both sides have it and may differ, so only the contents can tell.
 * settle: it is gone on both sides. forget: the server does not know it, and it is gone here.
 */
export type Decision = Action | 'none' | 'compare' | 'settle' | 'forget';

export function decide(
  localHash: string | undefined,
  remote: RemoteFile | undefined,
  synced: SyncedFile | undefined,
): Decision {
  const here = localHash !== undefined;

  // A deletion leaves a tombstone. A server that does not know the file at all was reset or is
  // another one, which is no reason to delete the local file.
  if (!remote) return here ? 'upload' : synced ? 'forget' : 'none';

  if (!here && remote.deleted) return remote.etag === synced?.etag ? 'none' : 'settle';

  // Versions only grow. A server that went back, e.g. to an old database backup, has nothing newer
  // to offer, so its content must not replace the local one unasked.
  if (synced && remote.etag !== synced.etag && remote.version <= synced.version) {
    if (remote.deleted) return 'upload';
    return here ? 'compare' : 'conflict';
  }

  const localChanged = localHash !== (synced?.hash ?? undefined);
  const remoteChanged = synced ? remote.etag !== synced.etag : !remote.deleted;

  if (!localChanged && !remoteChanged) return 'none';
  if (!remoteChanged) return here ? 'upload' : 'delete-remote';
  if (!localChanged) return remote.deleted ? 'delete-local' : 'download';
  return here && !remote.deleted ? 'compare' : 'conflict';
}
