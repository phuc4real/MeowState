import { generateApiToken, sha256Hex, timingSafeEqualString } from '../lib/crypto';
import { AppBindings, AuthPrincipal, Errors, Scope, TokenSummary } from '../types';

interface ApiTokenRow {
  id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  scopes: string;
  namespaces: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

const SAMPLE_MASTER_KEY = 'change-me-to-a-strong-random-secret'; // .dev.vars.example
const MIN_MASTER_KEY_LENGTH = 32;
let warnedAboutMasterKey = false;

/** Returns null when no usable master key is set. */
function getMasterKey(env: AppBindings): string | null {
  const key = env.ADMIN_MASTER_KEY;
  if (!key) return null;
  const isSample = key === SAMPLE_MASTER_KEY;
  if ((isSample || key.length < MIN_MASTER_KEY_LENGTH) && !warnedAboutMasterKey) {
    warnedAboutMasterKey = true;
    const message = isSample
      ? 'ADMIN_MASTER_KEY is the public sample value and is refused; set a random one'
      : `ADMIN_MASTER_KEY is shorter than ${MIN_MASTER_KEY_LENGTH} characters and could be guessed; set a random one`;
    console.warn(JSON.stringify({ level: 'warn', message }));
  }
  return isSample ? null : key;
}

export function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.get('Authorization');
  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  const apiKeyHeader = request.headers.get('X-API-Key');
  if (apiKeyHeader?.trim()) {
    return apiKeyHeader.trim();
  }
  return null;
}

export async function authenticateRequest(
  request: Request,
  env: AppBindings,
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
): Promise<AuthPrincipal> {
  const rawToken = extractBearerToken(request);
  if (!rawToken) {
    throw Errors.unauthorized('Missing Authorization: Bearer <token> or X-API-Key header');
  }

  // 1. Check bootstrap master key first (constant-time comparison)
  const masterKey = getMasterKey(env);
  if (masterKey) {
    const isMaster = await timingSafeEqualString(rawToken, masterKey);
    if (isMaster) {
      return {
        id: 'master',
        name: 'master-admin',
        isMaster: true,
        scopes: ['read', 'write', 'admin'],
        namespaces: ['*'],
      };
    }
  }

  // 2. Look up hashed scoped API token in D1
  const tokenHash = await sha256Hex(rawToken);
  const row = await env.DB.prepare(
    `SELECT id, name, token_hash, token_prefix, scopes, namespaces, created_at, expires_at, revoked_at, last_used_at
     FROM api_tokens
     WHERE token_hash = ?`,
  )
    .bind(tokenHash)
    .first<ApiTokenRow>();

  if (!row) {
    throw Errors.unauthorized('Invalid API token');
  }

  if (row.revoked_at) {
    throw Errors.unauthorized('API token has been revoked');
  }

  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    throw Errors.unauthorized('API token has expired');
  }

  // Update last_used_at asynchronously so it does not add latency to the request
  const nowIso = new Date().toISOString();
  const updatePromise = env.DB.prepare(`UPDATE api_tokens SET last_used_at = ? WHERE id = ?`)
    .bind(nowIso, row.id)
    .run()
    .catch(() => {
      // Non-critical telemetry update
    });

  if (ctx) {
    ctx.waitUntil(updatePromise);
  } else {
    await updatePromise;
  }

  return {
    id: row.id,
    name: row.name,
    isMaster: false,
    scopes: JSON.parse(row.scopes) as Scope[],
    namespaces: JSON.parse(row.namespaces) as string[],
  };
}

export function hasScope(principal: AuthPrincipal, required: Scope): boolean {
  if (principal.isMaster || principal.scopes.includes('admin')) {
    return true;
  }
  if (required === 'read' && principal.scopes.includes('write')) {
    return true;
  }
  return principal.scopes.includes(required);
}

export function canAccessNamespace(principal: AuthPrincipal, namespace: string): boolean {
  if (principal.isMaster) return true;
  for (const pattern of principal.namespaces) {
    if (pattern === '*') return true;
    if (pattern === namespace) return true;
    if (pattern.endsWith('/*')) {
      const prefix = pattern.slice(0, -1); // keep trailing '/'
      const base = pattern.slice(0, -2);
      if (namespace === base || namespace.startsWith(prefix) || namespace.startsWith(`${base}-`) || namespace.startsWith(`${base}.`)) {
        return true;
      }
    }
  }
  return false;
}

export function assertPermission(
  principal: AuthPrincipal,
  requiredScope: Scope,
  namespace?: string,
): void {
  if (!hasScope(principal, requiredScope)) {
    throw Errors.forbidden(`Token lacks required scope: '${requiredScope}'`);
  }
  if (namespace !== undefined && !canAccessNamespace(principal, namespace)) {
    throw Errors.forbidden(`Token does not have access to namespace '${namespace}'`);
  }
}

/**
 * Managing tokens reaches every namespace: a new token can name any of them, and the list and
 * revocation cover all tokens. So a namespace-limited admin token must not do it.
 */
export function assertTokenAdmin(principal: AuthPrincipal): void {
  assertPermission(principal, 'admin');
  if (!principal.isMaster && !principal.namespaces.includes('*')) {
    throw Errors.forbidden("Managing tokens requires access to all namespaces ('*')");
  }
}

export interface CreateTokenInput {
  name: string;
  scopes: Scope[];
  namespaces: string[];
  expiresInSeconds?: number;
}

export async function createScopedToken(
  env: AppBindings,
  input: CreateTokenInput,
): Promise<{ token: string; summary: TokenSummary }> {
  const id = `tok_${crypto.randomUUID().replace(/-/g, '')}`;
  const { rawToken, prefix } = generateApiToken();
  const tokenHash = await sha256Hex(rawToken);
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = input.expiresInSeconds
    ? new Date(now.getTime() + input.expiresInSeconds * 1000).toISOString()
    : null;

  const uniqueScopes = Array.from(new Set(input.scopes));
  const uniqueNamespaces = Array.from(new Set(input.namespaces));

  await env.DB.prepare(
    `INSERT INTO api_tokens (id, name, token_hash, token_prefix, scopes, namespaces, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.name,
      tokenHash,
      prefix,
      JSON.stringify(uniqueScopes),
      JSON.stringify(uniqueNamespaces),
      createdAt,
      expiresAt,
    )
    .run();

  return {
    token: rawToken,
    summary: {
      id,
      name: input.name,
      tokenPrefix: prefix,
      scopes: uniqueScopes,
      namespaces: uniqueNamespaces,
      createdAt,
      expiresAt,
      revokedAt: null,
      lastUsedAt: null,
    },
  };
}

export async function listScopedTokens(env: AppBindings): Promise<TokenSummary[]> {
  const result = await env.DB.prepare(
    `SELECT id, name, token_prefix, scopes, namespaces, created_at, expires_at, revoked_at, last_used_at
     FROM api_tokens
     ORDER BY created_at DESC`,
  ).all<Omit<ApiTokenRow, 'token_hash'>>();

  return (result.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    scopes: JSON.parse(row.scopes) as Scope[],
    namespaces: JSON.parse(row.namespaces) as string[],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  }));
}

export async function revokeScopedToken(env: AppBindings, tokenId: string): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const result = await env.DB.prepare(
    `UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
  )
    .bind(nowIso, tokenId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}
