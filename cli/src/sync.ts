import { sha256 } from './encryption.ts';
import { CliError, errorMessage } from './errors.ts';
import type { Folder } from './folder.ts';
import { decide, type Action, type RemoteFile } from './plan.ts';
import { RemoteChangedError, type Remote } from './remote.ts';
import type { SyncState } from './state.ts';

export type SyncCommand = 'status' | 'push' | 'pull' | 'sync';
export type ConflictChoice = 'keep' | 'local' | 'remote';

/**
 * done: carried out · planned: would be, without --dry-run · skipped: belongs to the other direction,
 * or is a link · unresolved: a conflict, nothing touched · failed: see detail
 */
export type Outcome = 'done' | 'planned' | 'skipped' | 'unresolved' | 'failed';

export interface SyncItem {
  path: string;
  /** check: it failed before it was clear what to do. link: links are not followed. */
  action: Action | 'check' | 'link';
  outcome: Outcome;
  detail?: string;
  /** Where the local file that was replaced or deleted is kept. */
  copy?: string;
}

export interface SyncRequest {
  command: SyncCommand;
  folder: Folder;
  remote: Remote;
  state: SyncState;
  onConflict: ConflictChoice;
  allowMassDelete: boolean;
  dryRun: boolean;
}

interface Step {
  path: string;
  action: Action;
  localHash: string | undefined;
  remote: RemoteFile | undefined;
}

interface Local {
  hashes: Map<string, string>;
  links: string[];
  unreadable: Map<string, string>;
}

const MASS_DELETE_MIN = 10;

const DIRECTIONS: Record<SyncCommand, readonly Action[]> = {
  status: ['upload', 'delete-remote', 'download', 'delete-local'],
  push: ['upload', 'delete-remote'],
  pull: ['download', 'delete-local'],
  sync: ['upload', 'delete-remote', 'download', 'delete-local'],
};

export async function runSync(request: SyncRequest): Promise<SyncItem[]> {
  const { command, folder, state } = request;
  const dryRun = request.dryRun || command === 'status';

  const local = await readLocal(folder, command);

  // Someone who pulls into an empty folder wants the files back, not to hear that they are deleted here.
  if (local.hashes.size === 0 && command === 'pull') {
    for (const [path, synced] of state.files) {
      if (synced.hash !== null && folder.covers(path)) state.files.delete(path);
    }
  }

  const remoteFiles = await request.remote.list();
  const { steps, items } = await planSteps(request, local, remoteFiles);
  if (!dryRun && !request.allowMassDelete) {
    // Both sides together, so that renaming a folder, which adds as many files, is no mass deletion.
    const remotePaths = [...remoteFiles].filter(([path, file]) => !file.deleted && folder.covers(path)).map(([path]) => path);
    const total = new Set([...local.hashes.keys(), ...remotePaths]).size;
    refuseMassDelete(steps, 'delete-remote', total, 'on the server', 'If they are missing by mistake, restore them (with pull if the folder is empty).');
    refuseMassDelete(steps, 'delete-local', total, 'in this folder', 'They were deleted on the server.');
  }

  try {
    for (const step of steps) items.push(await carryOut(request, step, dryRun));
  } finally {
    if (!dryRun) await state.save();
  }
  // Not worth failing for; the next run tries again.
  if (!dryRun) await state.deleteOldCopies().catch(() => {});
  return items.sort((a, b) => (a.path < b.path ? -1 : 1));
}

async function readLocal(folder: Folder, command: SyncCommand): Promise<Local> {
  const listing = await folder.list();
  if (listing === null && command === 'push') throw new CliError(`Folder not found: ${folder.root}`);

  const local: Local = { hashes: new Map(), links: listing?.links ?? [], unreadable: new Map() };
  for (const path of listing?.files ?? []) {
    try {
      const content = await folder.read(path);
      // Not a deletion: an editor may be replacing it right now.
      if (!content) throw new CliError('It disappeared while it was read; run it again');
      local.hashes.set(path, sha256(content));
    } catch (err) {
      local.unreadable.set(path, errorMessage(err));
    }
  }
  return local;
}

async function planSteps(
  request: SyncRequest,
  local: Local,
  remoteFiles: Map<string, RemoteFile>,
): Promise<{ steps: Step[]; items: SyncItem[] }> {
  const { folder, remote, state } = request;
  const steps: Step[] = [];
  const items: SyncItem[] = [
    ...local.links.map((path): SyncItem => ({ path, action: 'link', outcome: 'skipped', detail: 'Links are not followed' })),
    ...[...local.unreadable].map(([path, detail]): SyncItem => ({ path, action: 'check', outcome: 'failed', detail })),
  ];

  for (const path of new Set([...local.hashes.keys(), ...remoteFiles.keys(), ...state.files.keys()])) {
    if (!folder.covers(path) || local.unreadable.has(path)) continue;
    // What is behind a link looks deleted but is not.
    if (local.links.some((link) => path === link || path.startsWith(`${link}/`))) continue;

    const localHash = local.hashes.get(path);
    const remoteFile = remoteFiles.get(path);
    let decision = decide(localHash, remoteFile, state.files.get(path));

    if (decision === 'compare') {
      try {
        const content = await remote.download(path, remoteFile!.version);
        decision = sha256(content) === localHash ? 'none' : 'conflict';
      } catch (err) {
        items.push({ path, action: 'check', outcome: 'failed', detail: errorMessage(err) });
        continue;
      }
      if (decision === 'none') remember(state, path, remoteFile!, localHash!);
    }
    if (decision === 'settle') remember(state, path, remoteFile!, null);
    if (decision === 'forget') state.files.delete(path);
    if (decision === 'none' || decision === 'settle' || decision === 'forget') continue;

    const action = decision === 'conflict' ? resolveConflict(request, localHash, remoteFile!) : decision;
    steps.push({ path, action, localHash, remote: remoteFile });
  }

  // Deletions first: where case does not count, renaming a.md to A.md is a deletion and a
  // download of what is one file on disk.
  const order = (step: Step) => (step.action.startsWith('delete') ? 0 : 1);
  return { steps: steps.sort((a, b) => order(a) - order(b)), items };
}

/** A choice that this command cannot carry out, such as push with "remote", leaves the conflict. */
function resolveConflict(request: SyncRequest, localHash: string | undefined, remote: RemoteFile): Action {
  let action: Action = 'conflict';
  if (request.onConflict === 'local') action = localHash === undefined ? 'delete-remote' : 'upload';
  if (request.onConflict === 'remote') action = remote.deleted ? 'delete-local' : 'download';
  return DIRECTIONS[request.command].includes(action) ? action : 'conflict';
}

/** Many files gone at once is far more often a wrong path, a lost disk or a stolen token than a wish. */
function refuseMassDelete(steps: Step[], action: Action, total: number, where: string, hint: string): void {
  const count = steps.filter((step) => step.action === action).length;
  const isMass = count > 0 && (count >= total || (count >= MASS_DELETE_MIN && count > total / 2));
  if (isMass) {
    throw new CliError(`This would delete ${count} files ${where}, all or most of them. ${hint} To delete them, add --allow-mass-delete`);
  }
}

async function carryOut(request: SyncRequest, step: Step, dryRun: boolean): Promise<SyncItem> {
  const { path, action } = step;
  if (action === 'conflict') return { path, action, outcome: 'unresolved', detail: 'Changed here and on the server' };
  if (!DIRECTIONS[request.command].includes(action)) return { path, action, outcome: 'skipped' };
  if (dryRun) return { path, action, outcome: 'planned' };
  try {
    const copy = await apply(request, step);
    return { path, action, outcome: 'done', ...(copy ? { copy } : {}) };
  } catch (err) {
    if (err instanceof RemoteChangedError) {
      return { path, action: 'conflict', outcome: 'unresolved', detail: err.message };
    }
    return { path, action, outcome: 'failed', detail: errorMessage(err) };
  }
}

/** Returns where the replaced local file is kept, if there was one. */
async function apply({ folder, remote, state }: SyncRequest, step: Step): Promise<string | undefined> {
  const { path } = step;
  if (step.action === 'upload') {
    const content = await folder.read(path);
    if (!content) throw new CliError('The file is gone; run it again');
    remember(state, path, await remote.upload(path, content, step.remote?.version ?? 0), sha256(content));
    return undefined;
  }
  if (step.action === 'delete-remote') {
    remember(state, path, await remote.delete(path, step.remote!.version), null);
    return undefined;
  }

  const incoming = step.action === 'download' ? await remote.download(path, step.remote!.version) : undefined;

  // Read again right before replacing it: it may have been edited since it was listed. This also
  // catches two names that are one file on this disk.
  const current = await folder.read(path);
  if ((current && sha256(current)) !== step.localHash) throw new CliError('The local file changed meanwhile; run it again');
  const copy = current && (await state.keepCopy(path, current));

  if (incoming) await folder.write(path, incoming);
  else if (current) await folder.delete(path);
  remember(state, path, step.remote!, incoming ? sha256(incoming) : null);
  return copy;
}

function remember(state: SyncState, path: string, { version, etag }: Omit<RemoteFile, 'deleted'>, hash: string | null): void {
  state.files.set(path, { version, etag, hash });
}

/**
 * Puts an earlier version (or the latest one) back into the folder. The next push or sync uploads
 * it, also when the server has a newer version or a deletion that this folder never got.
 */
export async function restoreFile(
  { folder, remote, state }: Pick<SyncRequest, 'folder' | 'remote' | 'state'>,
  path: string,
  version: number | undefined,
): Promise<{ copy?: string }> {
  const latest = (await remote.list()).get(path);
  if (!latest) throw new CliError(`The server has no file ${path}`);
  if (version === undefined && latest.deleted) {
    throw new CliError(`${path} is deleted on the server. Add --to ${latest.version - 1} for the version before that`);
  }
  const wanted = version ?? latest.version;
  const content = await remote.download(path, wanted);

  const current = await folder.read(path);
  const isSame = current?.equals(content) ?? false;
  const copy = current && !isSame ? await state.keepCopy(path, current) : undefined;
  if (!isSame) await folder.write(path, content);

  // An older version is a local change to the latest one, whose hash is not known here: "" matches
  // no content.
  remember(state, path, latest, wanted === latest.version ? sha256(content) : '');
  await state.save();
  return copy ? { copy } : {};
}
