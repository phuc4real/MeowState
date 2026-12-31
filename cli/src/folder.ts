import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, matchesGlob } from 'node:path';
import { hasCode } from './errors.ts';
import { assertSafePath } from './paths.ts';

const TEMP_SUFFIX = '.meowstate-tmp';

export class Folder {
  readonly root: string;
  readonly #include: string[];
  readonly #exclude: string[];

  constructor(root: string, include: string[] = [], exclude: string[] = []) {
    this.root = root;
    this.#include = include;
    this.#exclude = exclude;
  }

  covers(path: string): boolean {
    if (path.endsWith(TEMP_SUFFIX)) return false;
    if (this.#exclude.some((glob) => matchesGlob(path, glob))) return false;
    return this.#include.length === 0 || this.#include.some((glob) => matchesGlob(path, glob));
  }

  /** Relative paths with "/". Links are left out. Returns null when the folder is not there. */
  async list(): Promise<string[] | null> {
    const paths: string[] = [];
    const walk = async (relative: string): Promise<void> => {
      for (const entry of await readdir(join(this.root, relative), { withFileTypes: true })) {
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && this.covers(path)) paths.push(path);
      }
    };
    try {
      await readdir(this.root);
    } catch (err) {
      if (hasCode(err, 'ENOENT')) return null;
      throw err;
    }
    await walk('');
    return paths.sort();
  }

  /** Returns undefined when the file is not there. */
  async read(path: string): Promise<Buffer | undefined> {
    try {
      return await readFile(this.#locate(path));
    } catch (err) {
      if (hasCode(err, 'ENOENT')) return undefined;
      throw err;
    }
  }

  async write(path: string, content: Uint8Array): Promise<void> {
    await writeAtomic(this.#locate(path), content);
  }

  async delete(path: string): Promise<void> {
    await rm(this.#locate(path));
  }

  #locate(path: string): string {
    assertSafePath(path);
    return join(this.root, path);
  }
}

/** A reader sees the old file or the new one, never half of it. */
export async function writeAtomic(file: string, content: Uint8Array | string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}${TEMP_SUFFIX}`;
  try {
    await writeFile(temp, content);
    await rename(temp, file);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}
