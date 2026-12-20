-- MeowState D1 Initial Schema
-- Hybrid storage: D1 holds metadata, tokens, immutable version history, and small inline JSON;
-- R2 holds binary blobs and large JSON payloads.

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  scopes TEXT NOT NULL,           -- JSON array: ["read", "write", "admin"]
  namespaces TEXT NOT NULL,       -- JSON array: ["*"] or ["app-prod", "agents/*"]
  created_at TEXT NOT NULL,
  expires_at TEXT,                -- ISO-8601 timestamp or NULL
  revoked_at TEXT,                -- ISO-8601 timestamp or NULL
  last_used_at TEXT               -- ISO-8601 timestamp or NULL
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash);

CREATE TABLE IF NOT EXISTS configs (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  current_version INTEGER NOT NULL,
  last_seq INTEGER NOT NULL,      -- Points to config_versions.seq for delta sync
  format TEXT NOT NULL,           -- 'json' | 'binary'
  content_type TEXT NOT NULL,
  storage_type TEXT NOT NULL,     -- 'inline' | 'r2' | 'none'
  inline_data TEXT,
  r2_key TEXT,
  size_bytes INTEGER NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  etag TEXT NOT NULL,
  encrypted INTEGER NOT NULL DEFAULT 0,
  encryption_meta TEXT,           -- Optional JSON string for E2EE client metadata
  metadata TEXT,                  -- Optional JSON object of custom tags/labels
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (namespace, key)
);

CREATE INDEX IF NOT EXISTS idx_configs_ns_seq ON configs(namespace, last_seq);
CREATE INDEX IF NOT EXISTS idx_configs_ns_deleted ON configs(namespace, deleted, key);

CREATE TABLE IF NOT EXISTS config_versions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  operation TEXT NOT NULL,        -- 'put' | 'delete' | 'rollback'
  format TEXT NOT NULL,           -- 'json' | 'binary'
  content_type TEXT NOT NULL,
  storage_type TEXT NOT NULL,     -- 'inline' | 'r2' | 'none'
  inline_data TEXT,
  r2_key TEXT,
  size_bytes INTEGER NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  etag TEXT NOT NULL,
  encrypted INTEGER NOT NULL DEFAULT 0,
  encryption_meta TEXT,
  metadata TEXT,
  commit_message TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  UNIQUE (namespace, key, version)
);

CREATE INDEX IF NOT EXISTS idx_versions_ns_key ON config_versions(namespace, key, version DESC);
CREATE INDEX IF NOT EXISTS idx_versions_ns_seq ON config_versions(namespace, seq);
