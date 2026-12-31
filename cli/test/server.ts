import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const TOKEN = 'test-token';

interface Version {
  key: string;
  version: number;
  operation: 'put' | 'delete';
  body: Buffer;
  encrypted: string;
  meta: string;
  etag: string;
  createdAt: string;
}

/** The part of the MeowState API that the CLI uses, in memory. Mirrors src/routes/configs.ts. */
export class FakeServer {
  readonly versions = new Map<string, Version[]>();
  readonly #server: Server;
  url = '';

  constructor() {
    this.#server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const header = (name: string) => String(request.headers[name.toLowerCase()] ?? '');
        const { status, body, headers } = this.#answer(request.method!, request.url!, header, Buffer.concat(chunks));
        response.writeHead(status, headers).end(body);
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((done) => this.#server.listen(0, '127.0.0.1', done));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }

  latest(key: string): Version | undefined {
    return this.versions.get(key)?.at(-1);
  }

  put(key: string, body: Buffer, encrypted = '', meta = '', operation: 'put' | 'delete' = 'put'): Version {
    const history = this.versions.get(key) ?? [];
    const version = history.length + 1;
    const checksum = sha256(body);
    const saved = {
      key, version, operation, body, encrypted, meta,
      etag: `"v${version}-${checksum.slice(0, 16)}"`,
      createdAt: new Date().toISOString(),
    };
    this.versions.set(key, [...history, saved]);
    return saved;
  }

  delete(key: string): Version {
    return this.put(key, Buffer.alloc(0), '', '', 'delete');
  }

  /** What POST .../rollback does: the old content becomes the latest version. */
  rollback(key: string, version: number): void {
    const old = this.versions.get(key)![version - 1]!;
    this.put(key, old.body, old.encrypted, old.meta);
  }

  #answer(method: string, rawUrl: string, header: (name: string) => string, body: Buffer) {
    const json = (status: number, data: unknown) => ({ status, body: JSON.stringify(data), headers: {} });
    const error = (status: number, message: string) => json(status, { error: { message } });
    if (header('Authorization') !== `Bearer ${TOKEN}`) return error(401, 'Invalid token');

    const url = new URL(rawUrl, this.url);
    const [, namespace, key] = url.pathname.match(/^\/v1\/configs\/([^/]+)(?:\/(.+))?$/) ?? [];
    if (!namespace) return error(404, 'No such route');

    if (!key) {
      const cursor = url.searchParams.get('cursor') ?? '';
      const prefix = url.searchParams.get('prefix')!.toLowerCase();
      const keys = [...this.versions.keys()].filter((k) => k.toLowerCase().startsWith(prefix) && k > cursor).sort();
      const page = keys.slice(0, 2); // small, so that the tests go through several pages
      return json(200, {
        items: page.map((k) => ({ ...this.latest(k)!, body: undefined, deleted: this.latest(k)!.operation === 'delete' })),
        nextCursor: keys.length > page.length ? page.at(-1) : null,
      });
    }

    const list = key.match(/^(.+)\/versions$/);
    if (list) return json(200, { versions: [...(this.versions.get(list[1]!) ?? [])].reverse().map((v) => ({ ...v, sizeBytes: v.body.length })) });
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$/.test(key) || key.includes('..') || key.includes('//')) return error(400, 'Invalid key');

    const one = key.match(/^(.+)\/versions\/(\d+)$/);
    const current = this.latest(key);
    if (method === 'GET') {
      const found = one ? this.versions.get(one[1]!)?.[Number(one[2]) - 1] : current;
      if (!found) return error(404, 'Not found');
      if (found.operation === 'delete') return one ? json(200, { value: null }) : error(404, 'Not found');
      return {
        status: 200,
        body: found.body,
        headers: {
          'X-Meow-Format': 'binary',
          'X-Meow-Checksum': sha256(found.body),
          'X-Meow-Encrypted': found.encrypted || 'false',
          ...(found.meta ? { 'X-Meow-Encryption-Meta': found.meta } : {}),
        },
      };
    }
    if (Number(header('X-Meow-Expected-Version')) !== (current?.version ?? 0)) return error(409, 'Version conflict');
    if (method === 'DELETE' && current?.operation !== 'put') return error(404, 'Not found');
    return json(200, method === 'PUT'
      ? this.put(key, body, header('X-Meow-Encrypted'), header('X-Meow-Encryption-Meta'))
      : this.delete(key));
  }
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
