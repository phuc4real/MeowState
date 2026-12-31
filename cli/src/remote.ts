import { decrypt, encrypt, sha256, type EncryptionKey, type EncryptionMeta } from './encryption.ts';
import { CliError, errorMessage } from './errors.ts';
import type { RemoteFile } from './plan.ts';
import { keyToPath, pathToKey } from './paths.ts';

const TIMEOUT_MS = 60_000;
const PAGE_SIZE = 500;

export interface RemoteOptions {
  url: string;
  token: string;
  namespace: string;
  prefix: string;
  /** null: contents are stored unencrypted. */
  key: EncryptionKey | null;
}

export interface FileVersion {
  version: number;
  operation: string;
  sizeBytes: number;
  createdAt: string;
}

interface ConfigRecord {
  key: string;
  version: number;
  etag: string;
  deleted: boolean;
}

/** The server changed a file after it was listed. */
export class RemoteChangedError extends CliError {}

/** The files under one namespace and prefix of a MeowState server. */
export class Remote {
  readonly #options: RemoteOptions;

  constructor(options: RemoteOptions) {
    this.#options = options;
  }

  /** Deleted files are included: their version is needed to write them again. */
  async list(): Promise<Map<string, RemoteFile>> {
    const { namespace, prefix } = this.#options;
    const files = new Map<string, RemoteFile>();
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ prefix: `${prefix}/`, includeDeleted: 'true', limit: String(PAGE_SIZE) });
      if (cursor) query.set('cursor', cursor);
      const response = await this.#send('GET', `/v1/configs/${namespace}?${query}`);
      const page = (await response.json()) as { items: ConfigRecord[]; nextCursor: string | null };
      for (const item of page.items) {
        // The server matches a prefix without regard to case, so other keys can be in the page.
        const path = keyToPath(prefix, item.key);
        if (path !== null) files.set(path, { version: item.version, etag: item.etag, deleted: item.deleted });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return files;
  }

  async download(path: string, version?: number): Promise<{ content: Buffer; etag: string }> {
    const suffix = version === undefined ? '' : `/versions/${version}`;
    const response = await this.#send('GET', this.#fileUrl(path) + suffix);
    if (response.headers.get('X-Meow-Format') !== 'binary') {
      throw new CliError(
        version === undefined ? 'Not a file that this tool stored' : `Version ${version} is a deletion or not a file`,
      );
    }
    const body = Buffer.from(await response.arrayBuffer());
    if (sha256(body) !== response.headers.get('X-Meow-Checksum')) {
      throw new CliError('The download is damaged; try again');
    }
    return { content: this.#open(path, body, response.headers), etag: strongEtag(response.headers.get('ETag')) };
  }

  /** `expectedVersion` is 0 for a file the server never had. */
  async upload(path: string, content: Uint8Array, expectedVersion: number): Promise<{ etag: string }> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-Meow-Expected-Version': String(expectedVersion),
    };
    let body = content;
    if (this.#options.key) {
      const encrypted = encrypt(this.#options.key, this.#context(path), content);
      body = encrypted.body;
      headers['X-Meow-Encrypted'] = 'true';
      headers['X-Meow-Encryption-Meta'] = JSON.stringify(encrypted.meta);
    }
    const response = await this.#send('PUT', this.#fileUrl(path), headers, body);
    return { etag: ((await response.json()) as ConfigRecord).etag };
  }

  async delete(path: string, expectedVersion: number): Promise<void> {
    await this.#send('DELETE', this.#fileUrl(path), { 'X-Meow-Expected-Version': String(expectedVersion) });
  }

  async versions(path: string): Promise<FileVersion[]> {
    const response = await this.#send('GET', `${this.#fileUrl(path)}/versions?limit=200`);
    const { versions } = (await response.json()) as { versions: FileVersion[] };
    return versions.map(({ version, operation, sizeBytes, createdAt }) => ({ version, operation, sizeBytes, createdAt }));
  }

  /**
   * With a key, content that is not encrypted is refused: else whoever can write to the server
   * could put text of their own into the folder.
   */
  #open(path: string, body: Buffer, headers: Headers): Buffer {
    const { key } = this.#options;
    const encrypted = headers.get('X-Meow-Encrypted') === 'true';
    if (!key) {
      if (encrypted) throw new CliError('This file is encrypted; give the key instead of --plain');
      return body;
    }
    if (!encrypted) throw new CliError('This file is not encrypted on the server; read it with --plain if you trust it');
    const meta = JSON.parse(headers.get('X-Meow-Encryption-Meta') ?? '{}') as EncryptionMeta;
    return decrypt(key, this.#context(path), body, meta);
  }

  #context(path: string): string {
    return `${this.#options.namespace}/${pathToKey(this.#options.prefix, path)}`;
  }

  #fileUrl(path: string): string {
    return `/v1/configs/${this.#context(path)}`;
  }

  async #send(method: string, url: string, headers: Record<string, string> = {}, body?: Uint8Array): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(this.#options.url + url, {
        method,
        headers: { ...headers, Authorization: `Bearer ${this.#options.token}` },
        body: body as RequestInit['body'],
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const cause = err instanceof Error && err.cause ? ` (${errorMessage(err.cause)})` : '';
      throw new CliError(`Cannot reach ${this.#options.url}: ${errorMessage(err)}${cause}`);
    }
    if (response.ok) return response;

    const text = await response.text();
    let message = '';
    try {
      message = (JSON.parse(text) as { error: { message: string } }).error.message;
    } catch {
      // Not an answer of MeowState itself, e.g. an error page of a proxy.
    }
    if (response.status === 409) throw new RemoteChangedError('Changed on the server meanwhile; run it again');
    throw new CliError(`Server answered ${response.status}${message ? `: ${message}` : ''}`);
  }
}

/** A proxy may mark an ETag as weak. */
function strongEtag(etag: string | null): string {
  return (etag ?? '').replace(/^W\//, '');
}
