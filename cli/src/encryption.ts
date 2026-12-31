import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { CliError } from './errors.ts';

const ALGORITHM = 'AES-256-GCM';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface EncryptionKey {
  id: string;
  bytes: Buffer;
}

export interface EncryptionMeta {
  alg: string;
  iv: string;
  keyId: string;
}

export function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function generateKey(): string {
  return randomBytes(KEY_BYTES).toString('base64');
}

export function parseKey(text: string): EncryptionKey {
  const bytes = Buffer.from(text.trim(), 'base64');
  if (bytes.length !== KEY_BYTES) {
    throw new CliError('The encryption key must be 32 bytes in base64. Make one with: meowstate keygen <file>');
  }
  return { bytes, id: sha256(bytes).slice(0, 12) };
}

/**
 * `context` (namespace, key and version) is authenticated, so the server cannot pass off one file
 * as another, or an old version as the latest.
 */
export function encrypt(key: EncryptionKey, context: string, plain: Uint8Array): { body: Buffer; meta: EncryptionMeta } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key.bytes, iv).setAAD(Buffer.from(context));
  // The tag goes last, as Web Crypto does it.
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { body, meta: { alg: ALGORITHM, iv: iv.toString('base64'), keyId: key.id } };
}

export function decrypt(key: EncryptionKey, context: string, body: Uint8Array, meta: EncryptionMeta): Buffer {
  if (meta.alg !== ALGORITHM) throw new CliError(`Unknown encryption: ${meta.alg}`);
  if (meta.keyId !== key.id) {
    throw new CliError(`Encrypted with another key (${meta.keyId}, yours is ${key.id})`);
  }
  if (body.length < TAG_BYTES) throw new CliError('The encrypted content is damaged');
  const split = body.length - TAG_BYTES;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key.bytes, Buffer.from(meta.iv, 'base64'), {
      authTagLength: TAG_BYTES,
    })
      .setAAD(Buffer.from(context))
      .setAuthTag(body.subarray(split));
    return Buffer.concat([decipher.update(body.subarray(0, split)), decipher.final()]);
  } catch {
    throw new CliError('Cannot be verified: it was damaged, changed or rolled back on the server. Put a good version back with: restore --to');
  }
}
