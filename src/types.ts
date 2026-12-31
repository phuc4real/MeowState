export type Scope = 'read' | 'write' | 'admin';
export type ConfigFormat = 'json' | 'binary';
export type StorageType = 'inline' | 'r2' | 'none';
export type VersionOperation = 'put' | 'delete' | 'rollback';

export interface AppBindings extends Env {
  ADMIN_MASTER_KEY?: string;
  /** Requests per client address. Without the binding there is no limit. */
  RATE_LIMITER?: RateLimit;
}

export interface AuthPrincipal {
  id: string;
  name: string;
  isMaster: boolean;
  scopes: Scope[];
  namespaces: string[];
}

export interface HonoAppEnv {
  Bindings: AppBindings;
  Variables: {
    principal: AuthPrincipal;
    requestId: string;
    rpcMethods?: string[];
  };
}

export interface EncryptionMeta {
  alg: string;
  iv?: string;
  keyId?: string;
  salt?: string;
  kdf?: string;
  [key: string]: unknown;
}

export interface ConfigRecord {
  namespace: string;
  key: string;
  version: number;
  seq: number;
  format: ConfigFormat;
  contentType: string;
  storageType: StorageType;
  sizeBytes: number;
  checksum: string;
  etag: string;
  encrypted: boolean;
  encryptionMeta: EncryptionMeta | null;
  metadata: Record<string, unknown> | null;
  deleted: boolean;
  updatedAt: string;
  updatedBy: string;
}

export interface ConfigVersionRecord {
  seq: number;
  namespace: string;
  key: string;
  version: number;
  operation: VersionOperation;
  format: ConfigFormat;
  contentType: string;
  storageType: StorageType;
  sizeBytes: number;
  checksum: string;
  etag: string;
  encrypted: boolean;
  encryptionMeta: EncryptionMeta | null;
  metadata: Record<string, unknown> | null;
  commitMessage: string | null;
  createdAt: string;
  createdBy: string;
}

export interface TokenSummary {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: Scope[];
  namespaces: string[];
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export class AppError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly rpcCode: number;
  public readonly details?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    rpcCode = -32000,
    details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.rpcCode = rpcCode;
    this.details = details;
  }
}

export const Errors = {
  unauthorized: (message = 'Missing or invalid authentication token') =>
    new AppError(401, 'UNAUTHORIZED', message, -32001),
  forbidden: (message = 'Insufficient permissions for this resource') =>
    new AppError(403, 'FORBIDDEN', message, -32003),
  notFound: (message = 'Resource not found') =>
    new AppError(404, 'NOT_FOUND', message, -32004),
  badRequest: (message: string, details?: unknown) =>
    new AppError(400, 'BAD_REQUEST', message, -32602, details),
  conflict: (message: string, details?: unknown) =>
    new AppError(409, 'VERSION_CONFLICT', message, -32009, details),
  preconditionFailed: (message: string, details?: unknown) =>
    new AppError(412, 'PRECONDITION_FAILED', message, -32009, details),
  payloadTooLarge: (message: string) =>
    new AppError(413, 'PAYLOAD_TOO_LARGE', message, -32013),
  tooManyRequests: (message = 'Too many requests; try again in a minute') =>
    new AppError(429, 'RATE_LIMITED', message),
  internal: (message = 'Internal server error') =>
    new AppError(500, 'INTERNAL_ERROR', message, -32603),
};
