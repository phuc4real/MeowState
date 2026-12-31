export interface RemoteFile {
  version: number;
  etag: string;
  deleted: boolean;
}

/** What a file was when this folder and the server last agreed on it. */
export interface SyncedFile {
  etag: string;
  hash: string;
}

export type Action = 'upload' | 'delete-remote' | 'download' | 'delete-local' | 'conflict';

/** `compare`: both sides have it and no common state is known, so only the contents can tell. */
export type Decision = Action | 'none' | 'forget' | 'compare';

export function decide(
  localHash: string | undefined,
  remote: RemoteFile | undefined,
  synced: SyncedFile | undefined,
): Decision {
  // A deletion leaves a tombstone. A server that does not know the file at all was reset or is
  // another one: what was synced before says nothing then, and must not delete local files.
  const base = remote ? synced : undefined;
  const remoteLive = remote !== undefined && !remote.deleted;

  const localChanged = localHash !== base?.hash;
  const remoteChanged = base ? remote!.etag !== base.etag : remoteLive;

  if (!localChanged && !remoteChanged) return synced && !base ? 'forget' : 'none';
  if (!remoteChanged) return localHash === undefined ? 'delete-remote' : 'upload';
  if (!localChanged) return remoteLive ? 'download' : 'delete-local';
  if (localHash === undefined) return remoteLive ? 'conflict' : 'forget';
  return remoteLive ? 'compare' : 'conflict';
}
