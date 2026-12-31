import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from './encryption.ts';
import { CliError, hasCode } from './errors.ts';
import { writeAtomic } from './folder.ts';
import type { SyncedFile } from './plan.ts';

/** What identifies one synced folder: the same folder with another server or prefix has its own state. */
export interface StateIdentity {
  url: string;
  namespace: string;
  prefix: string;
  root: string;
}

export class SyncState {
  readonly files: Map<string, SyncedFile>;
  readonly #dir: string;
  readonly #id: string;

  private constructor(dir: string, id: string, files: Map<string, SyncedFile>) {
    this.#dir = dir;
    this.#id = id;
    this.files = files;
  }

  static async load(dir: string, identity: StateIdentity): Promise<SyncState> {
    const { url, namespace, prefix, root } = identity;
    const folder = process.platform === 'win32' ? root.toLowerCase() : root;
    const id = sha256(JSON.stringify([url, namespace, prefix, folder])).slice(0, 16);
    const file = join(dir, 'state', `${id}.json`);
    try {
      const saved = JSON.parse(await readFile(file, 'utf8')) as { files: Record<string, SyncedFile> };
      return new SyncState(dir, id, new Map(Object.entries(saved.files)));
    } catch (err) {
      if (hasCode(err, 'ENOENT')) return new SyncState(dir, id, new Map());
      throw new CliError(`Cannot read ${file}. If it is damaged, delete it: the next run compares all files again`);
    }
  }

  async save(): Promise<void> {
    const files = Object.fromEntries([...this.files].sort(([a], [b]) => (a < b ? -1 : 1)));
    await writeAtomic(join(this.#dir, 'state', `${this.#id}.json`), JSON.stringify({ files }, null, 2));
  }

  /** Keeps a local file that is about to be replaced and that the server may not have. */
  async keepCopy(path: string, content: Uint8Array): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(this.#dir, 'replaced', this.#id, stamp, path);
    await writeAtomic(file, content);
    return file;
  }
}
