import { sha256 } from './encryption.ts';
import { CliError, errorMessage } from './errors.ts';
import type { Folder } from './folder.ts';
import { decide, type Action, type RemoteFile } from './plan.ts';
import { RemoteChangedError, type Remote } from './remote.ts';
import type { SyncState } from './state.ts';

export type SyncCommand = 'status' | 'push' | 'pull' | 'sync';
export type ConflictChoice = 'keep' | 'local' | 'remote';

/**
 * done: carried out · planned: would be, without --dry-run · skipped: belongs to the other direction
 * unresolved: a conflict, nothing touched · failed: see detail
 */
export type Outcome = 'done' | 'planned' | 'skipped' | 'unresolved' | 'failed';

export interface SyncItem {
  path: string;
  action: Action;
  outcome: Outcome;
  detail?: string;
}

export interface SyncRequest {
  command: SyncCommand;
  folder: Folder;
  remote: Remote;
  state: SyncState;
  onConflict: ConflictChoice;
  allowEmpty: boolean;
  dryRun: boolean;
}

interface Step {
  path: string;
  action: Action;
  localHash: string | undefined;
  remote: RemoteFile | undefined;
  /** The local file has changes that the server never got. */
  losesLocal: boolean;
}

const DIRECTIONS: Record<SyncCommand, readonly Action[]> = {
  status: ['upload', 'delete-remote', 'download', 'delete-local'],
  push: ['upload', 'delete-remote'],
  pull: ['download', 'delete-local'],
  sync: ['upload', 'delete-remote', 'download', 'delete-local'],
};

export async function runSync(request: SyncRequest): Promise<SyncItem[]> {
  const { command, folder, state } = request;
  const dryRun = request.dryRun || command === 'status';

  const paths = await folder.list();
  if (paths === null && command === 'push') throw new CliError(`Folder not found: ${folder.root}`);
  const local = new Map<string, string>();
  for (const path of paths ?? []) {
    const content = await folder.read(path);
    if (content) local.set(path, sha256(content));
  }

  // A folder that lost everything is far more often a wrong path or a lost disk than a wish to
  // delete the backup. Pull then fetches all of it again.
  if (local.size === 0 && command === 'pull') {
    for (const path of [...state.files.keys()].filter((path) => folder.covers(path))) state.files.delete(path);
  }

  const steps = await planSteps(request, local);
  if (local.size === 0 && !request.allowEmpty && !dryRun && steps.some((step) => step.action === 'delete-remote')) {
    throw new CliError(
      `${folder.root} has no files left. Run pull to get them back, or add --allow-empty to delete them on the server too`,
    );
  }

  const items: SyncItem[] = [];
  try {
    for (const step of steps) items.push(await carryOut(request, step, dryRun));
  } finally {
    if (!dryRun) await state.save();
  }
  return items.sort((a, b) => (a.path < b.path ? -1 : 1));
}

async function planSteps(request: SyncRequest, local: Map<string, string>): Promise<Step[]> {
  const { folder, remote, state, onConflict } = request;
  const remoteFiles = await remote.list();
  const paths = new Set([...local.keys(), ...remoteFiles.keys(), ...state.files.keys()]);

  const steps: Step[] = [];
  for (const path of paths) {
    if (!folder.covers(path)) continue;
    const localHash = local.get(path);
    const remoteFile = remoteFiles.get(path);
    let decision = decide(localHash, remoteFile, state.files.get(path));

    if (decision === 'compare') {
      const { content, etag } = await remote.download(path);
      if (sha256(content) === localHash) {
        state.files.set(path, { etag, hash: localHash });
        decision = 'none';
      } else {
        decision = 'conflict';
      }
    }
    if (decision === 'forget') state.files.delete(path);
    if (decision === 'none' || decision === 'forget') continue;

    const losesLocal = decision === 'conflict' && localHash !== undefined;
    if (decision === 'conflict' && onConflict === 'local') {
      decision = localHash === undefined ? 'delete-remote' : 'upload';
    } else if (decision === 'conflict' && onConflict === 'remote') {
      decision = remoteFile?.deleted ? 'delete-local' : 'download';
    }
    steps.push({ path, action: decision, localHash, remote: remoteFile, losesLocal });
  }

  // Deletions first: where case does not count, renaming a.md to A.md is a deletion and a
  // download of what is one file on disk.
  const isDeletion = (step: Step) => (step.action.startsWith('delete') ? 0 : 1);
  return steps.sort((a, b) => isDeletion(a) - isDeletion(b));
}

async function carryOut(request: SyncRequest, step: Step, dryRun: boolean): Promise<SyncItem> {
  const { path, action } = step;
  if (action === 'conflict') return { path, action, outcome: 'unresolved', detail: 'Changed here and on the server' };
  if (!DIRECTIONS[request.command].includes(action)) return { path, action, outcome: 'skipped' };
  if (dryRun) return { path, action, outcome: 'planned' };
  try {
    const detail = await apply(request, step);
    return { path, action, outcome: 'done', ...(detail ? { detail } : {}) };
  } catch (err) {
    if (err instanceof RemoteChangedError) {
      return { path, action: 'conflict', outcome: 'unresolved', detail: err.message };
    }
    return { path, action, outcome: 'failed', detail: errorMessage(err) };
  }
}

async function apply({ folder, remote, state }: SyncRequest, step: Step): Promise<string | undefined> {
  const { path } = step;
  if (step.action === 'upload') {
    const content = await folder.read(path);
    if (!content) throw new CliError('The file is gone; run it again');
    const { etag } = await remote.upload(path, content, step.remote?.version ?? 0);
    state.files.set(path, { etag, hash: sha256(content) });
    return undefined;
  }
  if (step.action === 'delete-remote') {
    await remote.delete(path, step.remote!.version);
    state.files.delete(path);
    return undefined;
  }

  const incoming = step.action === 'download' ? await remote.download(path) : undefined;

  // Read again right before replacing it: it may have been edited since it was listed. This also
  // catches two names that are one file on this disk.
  const current = await folder.read(path);
  if ((current && sha256(current)) !== step.localHash) throw new CliError('The local file changed meanwhile; run it again');
  const copy = step.losesLocal && current ? await state.keepCopy(path, current) : undefined;

  if (incoming) {
    await folder.write(path, incoming.content);
    state.files.set(path, { etag: incoming.etag, hash: sha256(incoming.content) });
  } else {
    if (current) await folder.delete(path);
    state.files.delete(path);
  }
  return copy && `Your version is kept in ${copy}`;
}

/** Puts an earlier version (or the latest one) back into the folder. The next push uploads it. */
export async function restoreFile(
  { folder, remote, state }: Pick<SyncRequest, 'folder' | 'remote' | 'state'>,
  path: string,
  version: number | undefined,
): Promise<{ copy?: string }> {
  const { content } = await remote.download(path, version);
  const current = await folder.read(path);
  if (current?.equals(content)) return {};
  const copy = current && (await state.keepCopy(path, current));
  await folder.write(path, content);
  return copy ? { copy } : {};
}
