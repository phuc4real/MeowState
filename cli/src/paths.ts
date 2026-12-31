import { CliError } from './errors.ts';

const MAX_KEY_LENGTH = 256;

/**
 * Maps a relative path ("lessons/ghi chú.md") to a server key and back.
 *
 * The server accepts only [a-zA-Z0-9._/-], so other characters are written as _xHH per UTF-8 byte.
 * Three allowed spellings are escaped too:
 *  - the "_" of "_x", so that decoding is unambiguous;
 *  - a "." after a ".", because the server refuses "..";
 *  - a segment "versions", because GET <key>/versions means the version list.
 */
export function pathToKey(prefix: string, path: string): string {
  const encoded = path
    .split('/')
    .map((segment) =>
      segment === 'versions'
        ? '_x76ersions'
        : segment.replace(/[^a-zA-Z0-9._-]|_(?=x)|(?<=\.)\./gu, escapeCharacter),
    )
    .join('/');
  const key = `${prefix}/${encoded}`;
  if (key.length > MAX_KEY_LENGTH) {
    throw new CliError(`Path is too long for the server (${key.length} of ${MAX_KEY_LENGTH} characters): ${path}`);
  }
  return key;
}

/**
 * Returns null for a key that pathToKey did not make. The path is not checked: a key can name a file
 * outside the folder, so call assertSafePath before touching the disk.
 */
export function keyToPath(prefix: string, key: string): string | null {
  if (!key.startsWith(`${prefix}/`)) return null;
  const encoded = key.slice(prefix.length + 1);
  const path = Buffer.concat(
    encoded
      .split(/(_x[0-9A-F]{2})/)
      .map((part) => (/^_x[0-9A-F]{2}$/.test(part) ? Buffer.from(part.slice(2), 'hex') : Buffer.from(part))),
  ).toString('utf8');
  try {
    return pathToKey(prefix, path) === key ? path : null;
  } catch {
    return null; // Too long when written our way.
  }
}

/** The server is not trusted to name files: a path must stay inside the folder on every OS. */
export function assertSafePath(path: string): void {
  const unsafe =
    path === '' ||
    /[\\\0]/.test(path) ||
    path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..') ||
    (process.platform === 'win32' && path.includes(':'));
  if (unsafe) throw new CliError(`Unsafe path: ${JSON.stringify(path)}`);
}

function escapeCharacter(character: string): string {
  return [...Buffer.from(character, 'utf8')]
    .map((byte) => `_x${byte.toString(16).toUpperCase().padStart(2, '0')}`)
    .join('');
}
