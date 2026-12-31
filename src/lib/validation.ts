import { z } from 'zod';
import { Errors } from '../types';

const MAX_REPORTED_ISSUES = 20;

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

/** The error details of an answer. Bounded, so that a large bad request does not get a larger answer. */
export function validationDetails(error: z.ZodError): unknown {
  return z.flattenError(new z.ZodError(error.issues.slice(0, MAX_REPORTED_ISSUES)));
}

/** Checks the length first: z.array(item).max(n) checks every item of a list that is too long. */
export function boundedArray<T extends z.ZodType>(item: T, min: number, max: number) {
  return z.array(z.any()).min(min).max(max).pipe(z.array(item));
}

export const scopeSchema = z.enum(['read', 'write', 'admin']);

export const createTokenSchema = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: boundedArray(scopeSchema, 1, 10),
  namespaces: boundedArray(
    z.string().refine((v) => NAMESPACE_PATTERN_REGEX.test(v), {
      message: 'Invalid namespace pattern (use "*", "my-ns", or "prefix/*")',
    }),
    1,
    100,
  ),
  expiresInSeconds: z.number().int().positive().max(60 * 60 * 24 * 365 * 5).optional(),
});

export const encryptionMetaSchema = z
  .looseObject({
    alg: z.string().min(1).max(64),
    iv: z.string().max(256).optional(),
    keyId: z.string().max(128).optional(),
    salt: z.string().max(256).optional(),
    kdf: z.string().max(64).optional(),
  });

export const putJsonEnvelopeSchema = z.object({
  value: z.unknown(),
  contentType: z.string().min(1).max(128).optional(),
  encrypted: z.boolean().optional(),
  encryptionMeta: encryptionMetaSchema.nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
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
export const pruneSchema = z.strictObject({
  keepVersions: z.number().int().min(1).max(10000).default(10),
  keepDays: z.number().int().min(1).max(3650).default(30),
  dryRun: z.boolean().default(true),
});

export const batchSyncSchema = z.object({
  get: boundedArray(z.string().min(1).max(256), 0, 100).optional(),
  put: boundedArray(
    z.object({
      key: z.string().min(1).max(256),
      format: z.enum(['json', 'binary']).default('json'),
      value: z.unknown().optional(),
      binaryBase64: z.string().optional(),
      contentType: z.string().min(1).max(128).optional(),
      encrypted: z.boolean().optional(),
      encryptionMeta: encryptionMetaSchema.nullable().optional(),
      metadata: z.record(z.string(), z.unknown()).nullable().optional(),
      expectedVersion: z.number().int().nonnegative().optional(),
      message: z.string().max(500).optional(),
      skipIfUnchanged: z.boolean().optional(),
    }),
    0,
    50,
  ).optional(),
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
