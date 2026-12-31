import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, matchesGlob } from 'node:path';
import { CliError, hasCode } from './errors.ts';
import { assertSafePath } from './paths.ts';

const TEMP_SUFFIX = '.meowstate-tmp';
const PRIVATE_FILE = 0o600;
const PRIVATE_DIR = 0o700;

export interface Listing {
  files: string[];
  /** Links and other entries that are neither file nor folder. Nothing at or behind them is synced. */
  links: string[];
}

export class Folder {
  readonly root: string;
  readonly #include: string[];
  readonly #exclude: string[];

  constructor(root: string, include: string[] = [], exclude: string[] = []) {
    this.root = root;
    this.#include = include.map(maskDots);
    this.#exclude = exclude.map(maskDots);
  }

  covers(path: string): boolean {
    return !this.#excludes(path) && (this.#include.length === 0 || matchesAny(path, this.#include));
  }

  /** Relative paths with "/". Returns null when the folder is not there. */
  async list(): Promise<Listing | null> {
    const listing: Listing = { files: [], links: [] };
    const walk = async (relative: string): Promise<void> => {
      for (const entry of await readdir(join(this.root, relative), { withFileTypes: true })) {
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(path);
        else if (!entry.isFile()) {
          if (!this.#excludes(path)) listing.links.push(path);
        } else if (this.covers(path)) listing.files.push(path);
      }
    };
    try {
      await readdir(this.root);
    } catch (err) {
      if (hasCode(err, 'ENOENT')) return null;
      throw err;
    }
    await walk('');
    return listing;
  }

  /** Returns undefined when the file is not there. */
  async read(path: string): Promise<Buffer | undefined> {
    const file = await this.#locate(path);
    try {
      return await readFile(file);
    } catch (err) {
      if (hasCode(err, 'ENOENT')) return undefined;
      throw err;
    }
  }

  /** A file that is replaced keeps its permissions. */
  async write(path: string, content: Uint8Array): Promise<void> {
    const file = await this.#locate(path);
    let mode: number | undefined;
    try {
      mode = (await stat(file)).mode & 0o777;
    } catch (err) {
      if (!hasCode(err, 'ENOENT')) throw err;
    }
    await mkdir(dirname(file), { recursive: true });
    await replaceFile(file, content, mode);
  }

  async delete(path: string): Promise<void> {
    await rm(await this.#locate(path));
  }

  #excludes(path: string): boolean {
    return path.endsWith(TEMP_SUFFIX) || matchesAny(path, this.#exclude);
  }

  /** Refuses a path that leads out of the folder, by its name or through a link. */
  async #locate(path: string): Promise<string> {
    assertSafePath(path);
    let current = this.root;
    for (const segment of path.split('/')) {
      current = join(current, segment);
      try {
        if ((await lstat(current)).isSymbolicLink()) throw new CliError('Behind a link, which is not followed');
      } catch (err) {
        if (hasCode(err, 'ENOENT')) break;
        throw err;
      }
    }
    return join(this.root, path);
  }
}

/** Writes a file that only this user may read, in a folder that only this user may open. */
export async function writePrivate(file: string, content: Uint8Array | string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: PRIVATE_DIR });
  await replaceFile(file, content, PRIVATE_FILE);
}

/** A reader sees the old file or the new one, never half of it. */
async function replaceFile(file: string, content: Uint8Array | string, mode?: number): Promise<void> {
  const temp = `${file}.${randomUUID()}${TEMP_SUFFIX}`;
  try {
    await writeFile(temp, content, mode === undefined ? {} : { mode: PRIVATE_FILE });
    if (mode !== undefined) await chmod(temp, mode);
    await rename(temp, file);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

function matchesAny(path: string, masked: string[]): boolean {
  return masked.some((glob) => matchesGlob(maskDots(path), glob));
}

/**
 * matchesGlob lets "*" and "**" skip names that start with a dot, so --exclude "drafts/**" would
 * send drafts/.secret. With the dot replaced on both sides, such names match like any other.
 */
function maskDots(text: string): string {
  return text.replace(/(^|[/{,])\./g, '$1\uE000');
}
