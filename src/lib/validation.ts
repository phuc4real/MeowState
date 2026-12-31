import { z } from 'zod';
import { Errors } from '../types';

const NAMESPACE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const KEY_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$/;
const NAMESPACE_PATTERN_REGEX = /^(\*|[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(\/\*)?)$/;

export function assertValidNamespace(namespace: string): string {
  if (!NAMESPACE_REGEX.test(namespace)) {
    throw Errors.badRequest(
      'Invalid namespace. Must be 1-64 chars matching [a-zA-Z0-9._-] and start with alphanumeric.',
    );
  }
  return namespace;
}

export function assertValidKey(key: string): string {
  if (!KEY_REGEX.test(key) || key.includes('..') || key.includes('//') || key.endsWith('/')) {
    throw Errors.badRequest(
      'Invalid key. Must be 1-256 chars matching [a-zA-Z0-9._/-], no ".." or trailing "/".',
    );
  }
  return key;
}

export const scopeSchema = z.enum(['read', 'write', 'admin']);

export const createTokenSchema = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z.array(scopeSchema).min(1),
  namespaces: z
    .array(
      z.string().refine((v) => NAMESPACE_PATTERN_REGEX.test(v), {
        message: 'Invalid namespace pattern (use "*", "my-ns", or "prefix/*")',
      }),
    )
    .min(1),
  expiresInSeconds: z.number().int().positive().max(60 * 60 * 24 * 365 * 5).optional(),
});

export const encryptionMetaSchema = z
  .object({
    alg: z.string().min(1).max(64),
    iv: z.string().max(256).optional(),
    keyId: z.string().max(128).optional(),
    salt: z.string().max(256).optional(),
    kdf: z.string().max(64).optional(),
  })
  .passthrough();

export const putJsonEnvelopeSchema = z.object({
  value: z.unknown(),
  contentType: z.string().min(1).max(128).optional(),
  encrypted: z.boolean().optional(),
  encryptionMeta: encryptionMetaSchema.nullable().optional(),
  metadata: z.record(z.unknown()).nullable().optional(),
  expectedVersion: z.number().int().nonnegative().optional(),
  message: z.string().max(500).optional(),
  skipIfUnchanged: z.boolean().optional(),
});

export const rollbackSchema = z.object({
  targetVersion: z.number().int().positive(),
  expectedVersion: z.number().int().nonnegative().optional(),
  message: z.string().max(500).optional(),
});

/** Strict: a misspelled option must fail instead of falling back to a default that deletes more. */
export const pruneSchema = z
  .object({
    keepVersions: z.number().int().min(1).max(10000).default(10),
    keepDays: z.number().int().min(1).max(3650).default(30),
    dryRun: z.boolean().default(true),
  })
  .strict();

export const batchSyncSchema = z.object({
  get: z.array(z.string().min(1).max(256)).max(100).optional(),
  put: z
    .array(
      z.object({
        key: z.string().min(1).max(256),
        format: z.enum(['json', 'binary']).default('json'),
        value: z.unknown().optional(),
        binaryBase64: z.string().optional(),
        contentType: z.string().min(1).max(128).optional(),
        encrypted: z.boolean().optional(),
        encryptionMeta: encryptionMetaSchema.nullable().optional(),
        metadata: z.record(z.unknown()).nullable().optional(),
        expectedVersion: z.number().int().nonnegative().optional(),
        message: z.string().max(500).optional(),
        skipIfUnchanged: z.boolean().optional(),
      }),
    )
    .max(50)
    .optional(),
});

export function parseJsonHeader<T>(raw: string | undefined, headerName: string): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw Errors.badRequest(`Header ${headerName} must contain valid JSON`);
  }
}

export function parseOptionalInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw Errors.badRequest(`${name} must be a non-negative integer`);
  }
  return parsed;
}
