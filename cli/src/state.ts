import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from './encryption.ts';
import { CliError, hasCode } from './errors.ts';
import { writePrivate } from './folder.ts';
import type { SyncedFile } from './plan.ts';

const KEEP_COPIES_DAYS = 30;

/** What identifies one synced folder: the same folder with another server or prefix has its own state. */
export interface StateIdentity {
  url: string;
  namespace: string;
  prefix: string;
  root: string;
}

export class SyncState {
  readonly files: Map<string, SyncedFile>;
  readonly #stateFile: string;
  readonly #copiesDir: string;
  /** One folder per run, named by its time. */
  readonly #run = new Date().toISOString().replace(/[:.]/g, '-');

  private constructor(stateFile: string, copiesDir: string, files: Map<string, SyncedFile>) {
    this.#stateFile = stateFile;
    this.#copiesDir = copiesDir;
    this.files = files;
  }

  static async load(dir: string, identity: StateIdentity): Promise<SyncState> {
    const { url, namespace, prefix, root } = identity;
    const folder = process.platform === 'win32' ? root.toLowerCase() : root;
    const id = sha256(JSON.stringify([url, namespace, prefix, folder])).slice(0, 16);
    const file = join(dir, 'state', `${id}.json`);
    let files = new Map<string, SyncedFile>();
    try {
      const saved = JSON.parse(await readFile(file, 'utf8')) as { files: Record<string, SyncedFile> };
      files = new Map(Object.entries(saved.files));
    } catch (err) {
      if (!hasCode(err, 'ENOENT')) {
        throw new CliError(`Cannot read ${file}. If it is damaged, delete it: the next run compares all files again`);
      }
    }
    return new SyncState(file, join(dir, 'replaced', id), files);
  }

  async save(): Promise<void> {
    const files = Object.fromEntries([...this.files].sort(([a], [b]) => (a < b ? -1 : 1)));
    await writePrivate(this.#stateFile, JSON.stringify({ files }, null, 2));
  }

  /** Keeps a local file that is about to be replaced or deleted. */
  async keepCopy(path: string, content: Uint8Array): Promise<string> {
    const file = join(this.#copiesDir, this.#run, path);
    await writePrivate(file, content);
    return file;
  }

  async deleteOldCopies(now = Date.now()): Promise<void> {
    let runs: string[];
    try {
      runs = await readdir(this.#copiesDir);
    } catch (err) {
      if (hasCode(err, 'ENOENT')) return;
      throw err;
    }
    const oldest = new Date(now - KEEP_COPIES_DAYS * 24 * 60 * 60 * 1000).toISOString().replace(/[:.]/g, '-');
    for (const run of runs) {
      if (/^\d{4}-\d\d-\d\dT[\d-]+Z$/.test(run) && run < oldest) {
        await rm(join(this.#copiesDir, run), { recursive: true });
      }
    }
  }
}
