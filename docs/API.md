# MeowState API Reference

Base URL: `https://<your-worker>.workers.dev` (local dev: `http://localhost:8787`)

## Authentication

All `/v1/*` and `/rpc` endpoints require one of:
- `Authorization: Bearer <token>`
- `X-API-Key: <token>`

### Token Types & Permissions
- **Master Key** (`ADMIN_MASTER_KEY`): Full `read`, `write`, `admin` access across `*`.
- **Scoped API Tokens** (`ms_live_*`):
  - **Scopes**: `read`, `write` (implies `read`), `admin` (implies `read` + `write`, and token management when the token's namespaces include `"*"`).
  - **Namespace ACL**: `"*"`, exact match (`"app-prod"`), or prefix wildcard (`"agent/*"` matches `agent`, `agent/...`, `agent-...`, `agent....`).

### Naming & Validation Rules
- **Namespace**: `1–64` chars, regex `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`.
- **Key**: `1–256` chars, regex `^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$` (no `..`, no `//`, no trailing `/`). Supports nested paths like `services/api/config.json`.
- **Limits** (configurable in `wrangler.jsonc`):
  - `INLINE_THRESHOLD_BYTES`: `65536` (64 KB — JSON above this spills to R2 automatically).
  - `MAX_PAYLOAD_BYTES`: `10485760` (10 MB). A whole request, such as a batch, can be a third larger plus 1 MB (about 14 MB).
- **Fixed limits**:
  - `metadata` and `encryptionMeta`: 16 KB each.
  - Values in one JSON response: 16 MB together, or `MAX_PAYLOAD_BYTES` if that is more. Delta sync puts the rest on the next page (`hasMore: true`); batch reads answer `413`. A binary `GET` is streamed and has no such limit.

---

## Standard Response Headers (Config Endpoints)

| Header | Description |
|---|---|
| `ETag` | Quoted version + checksum prefix, e.g. `"v3-a1b2c3d4e5f67890"` |
| `X-Request-Id` | Unique UUID per request |
| `X-Meow-Version` | Monotonic integer version for `(namespace, key)` |
| `X-Meow-Seq` | Global monotonic sync sequence cursor |
| `X-Meow-Format` | `json` or `binary` |
| `X-Meow-Checksum` | SHA-256 hex digest of stored payload |
| `X-Meow-Storage` | `inline` (D1), `r2` (R2), or `none` (deleted tombstone) |
| `X-Meow-Encrypted` | `true` or `false` (client-side E2EE flag) |
| `X-Meow-Encryption-Meta` | JSON string with E2EE metadata (`alg`, `iv`, `keyId`, `salt`, `kdf`) |

---

## REST Endpoints

### Health
- `GET /health` — Public. Returns `{ status, service, version, environment }`.

### Tokens (`admin` scope on namespace `*`)
- `POST /v1/tokens`
  - Body: `{ "name": string, "scopes": ("read"|"write"|"admin")[], "namespaces": string[], "expiresInSeconds"?: number }`
  - Returns `201`: `{ token, id, name, tokenPrefix, scopes, namespaces, createdAt, expiresAt, revokedAt, lastUsedAt }`. Raw `token` is shown **once**.
- `GET /v1/tokens` — Returns `{ tokens: TokenSummary[] }`.
- `DELETE /v1/tokens/:id` — Revokes token immediately. Returns `{ id, revoked: true }`.

### Namespaces (`read`)
- `GET /v1/namespaces` — The namespaces that the token can read: `{ namespaces: { namespace, configs, deleted, sizeBytes, updatedAt }[] }`. Sizes count the latest versions.

### Configs (`read` / `write` on `:namespace`)
- `GET /v1/configs/:namespace`
  - Query: `?prefix=&includeDeleted=true&limit=100&cursor=` (`prefix` is case-sensitive)
  - Returns `{ namespace, items: ConfigRecord[], nextCursor: string | null }`.
- `GET /v1/configs/:namespace/:key`
  - Query: `?raw=true` (returns raw JSON value instead of envelope).
  - Header: `If-None-Match: <etag>` → returns `304 Not Modified` without reading R2.
  - JSON response (default): `{ ...ConfigRecord, value: unknown }`.
  - Binary response: Streams raw bytes directly from R2 with `Content-Type` and `X-Meow-*` headers.
- `PUT /v1/configs/:namespace/:key`
  - **JSON Envelope** (`Content-Type: application/json`):
    ```json
    {
      "value": { "any": "json" },
      "contentType": "application/json",
      "encrypted": false,
      "encryptionMeta": null,
      "metadata": { "env": "prod" },
      "expectedVersion": 1,
      "message": "update timeout",
      "skipIfUnchanged": false
    }
    ```
  - **Raw JSON** (`Content-Type: application/json` + `?raw=true`): Body is stored directly as `value`; pass metadata via `X-Meow-*` headers.
  - **Binary** (`Content-Type: application/octet-stream` or `?format=binary`): Body is raw bytes stored in R2.
  - **Optional Write Headers**:
    - `If-Match: <etag>` (returns `412 Precondition Failed` on mismatch)
    - `X-Meow-Expected-Version: <int>` (returns `409 Conflict` on mismatch)
    - `X-Meow-Encrypted: true|false`
    - `X-Meow-Encryption-Meta: <JSON>` (must include `alg`)
    - `X-Meow-Metadata: <JSON>`
    - `X-Meow-Message: <string>`
    - `X-Meow-Skip-If-Unchanged: true|false`
  - Returns `201` (v1) or `200` (v2+) with `ConfigRecord`.
  - **Skip unchanged writes** (`skipIfUnchanged`, off by default): if the value, format, content type, `encrypted`, `encryptionMeta` and `metadata` all match the current version, no version is created. The response is `200` with the current `ConfigRecord` plus `unchanged: true`, and `message` is not stored.
    - Version checks (`expectedVersion`, `If-Match`) still run first.
    - A deleted key, or one whose R2 object is missing or has the wrong size, is always written.
    - JSON is compared as serialized, so a different key order counts as a change. E2EE payloads encrypted with a fresh IV always differ.
- `DELETE /v1/configs/:namespace/:key`
  - Soft-deletes by writing a tombstone version (`deleted: true`).
  - Supports `If-Match`, `X-Meow-Expected-Version`, `X-Meow-Message`.
- `GET /v1/configs/:namespace/:key/versions`
  - Query: `?limit=50` (max `200`).
  - Returns `{ namespace, key, versions: ConfigVersionRecord[] }` (newest first).
- `GET /v1/configs/:namespace/:key/versions/:version`
  - Query: `?raw=true`. Fetches immutable snapshot of that version.
- `POST /v1/configs/:namespace/:key/rollback`
  - Body: `{ "targetVersion": number, "expectedVersion"?: number, "message"?: string }`
  - Header: `If-Match` optional.
  - Creates a **new** version `N+1` restoring the snapshot of `targetVersion`.

### Delta Sync
- `GET /v1/sync/:namespace`
  - Query: `?since=0&includeValues=true|false&limit=100` (max `200`).
  - Returns `{ namespace, cursor: number, hasMore: boolean, changes: SyncChangeItem[] }`.
  - When `includeValues=true`, JSON items include `value` and binary items include `binaryBase64`. Deleted keys appear with `deleted: true`.
  - `valueMissing: true` means the value was requested but its R2 object is gone. The item then has no `value` or `binaryBase64`. It is **not** a delete: keep any local copy. `cursor` still moves past the item, so it is sent again only after the key is written or rolled back.
- `POST /v1/sync/:namespace/batch`
  - Body:
    ```json
    {
      "get": ["key1", "nested/key2"],
      "put": [
        { "key": "key1", "format": "json", "value": { "a": 1 }, "expectedVersion": 2 },
        { "key": "blob.bin", "format": "binary", "binaryBase64": "SGVsbG8=" }
      ]
    }
    ```
  - Returns `{ namespace, get: [...], put: [...] }` (per-item errors in `put` do not abort the rest of the batch). `put` items also accept `skipIfUnchanged`.

### Storage Check (`admin` on `:namespace`)
- `GET /v1/check/:namespace`
  - Compares every version stored in R2 with the objects that really exist. Read-only.
  - Returns:
    ```json
    {
      "namespace": "app-prod",
      "ok": false,
      "checkedVersions": 12,
      "storedBlobs": 12,
      "missing": { "count": 1, "items": [{ "key": "blob.bin", "version": 3, "current": true, "r2Key": "blobs/..." }] },
      "sizeMismatch": { "count": 0, "items": [] },
      "orphaned": { "count": 1, "totalBytes": 2048, "items": [{ "r2Key": "blobs/...", "sizeBytes": 2048, "uploadedAt": "2026-12-31T00:00:00.000Z" }] }
    }
    ```
  - `ok` is `false` when anything is missing or has the wrong size. `current: true` marks the live version of a key.
  - `orphaned` objects belong to no version and only waste space. A very recent one may be a write still in progress.
  - Counts are complete; each `items` list stops at 100. Content is not re-hashed, so damage that keeps the size is not detected.

### Prune (`admin` on `:namespace`)
- `POST /v1/prune/:namespace`
  - Body: `{ "keepVersions"?: 10, "keepDays"?: 30, "dryRun"?: true }` (send at least `{}`). Unknown options are rejected with `400`.
  - **Permanently** deletes a version only when both are true: it is not among the newest `keepVersions` of its key, and it was replaced more than `keepDays` days ago. Age counts from the replacement, not from creation. The live version is never deleted.
  - Then deletes R2 objects that no version refers to and that are more than 24 hours old.
  - `dryRun` is on by default: it deletes nothing and reports what would go. Send `"dryRun": false` to delete.
  - Returns `{ namespace, dryRun, keepVersions, keepDays, versions: { count, items: [{ key, version, supersededAt }] }, blobs: { count, totalBytes } }`. `items` stops at 100.
  - Returns `409 STORAGE_DAMAGED` and deletes nothing if the live value of any key is missing from R2. Repair or delete the keys in `details.keys` first.
  - Delta sync is not affected. A pruned version returns `404` when read or used as a rollback target.

---

## JSON-RPC 2.0 Endpoint (`POST /rpc`)

Supports single object requests and batch array requests (up to 50 items). Requests without `id` are treated as notifications (`204 No Content`).

| Method | Scope | Params |
|---|---|---|
| `namespace.list` | `read` | `{}` |
| `config.get` | `read` | `{ namespace, key, version? }` (binary returned as `binaryBase64`) |
| `config.set` | `write` | `{ namespace, key, format?, value?, binaryBase64?, contentType?, encrypted?, encryptionMeta?, metadata?, expectedVersion?, message?, skipIfUnchanged? }` |
| `config.delete` | `write` | `{ namespace, key, expectedVersion?, message? }` |
| `config.list` | `read` | `{ namespace, prefix?, includeDeleted?, limit?, cursor? }` |
| `config.versions` | `read` | `{ namespace, key, limit? }` |
| `config.rollback` | `write` | `{ namespace, key, targetVersion, expectedVersion?, message? }` |
| `sync.pull` | `read` | `{ namespace, since?, includeValues?, limit? }` |
| `sync.batchGet` | `read` | `{ namespace, keys: string[] }` |
| `storage.check` | `admin` | `{ namespace }` |
| `storage.prune` | `admin` | `{ namespace, keepVersions?, keepDays?, dryRun? }` |
| `token.create` | `admin` on `*` | `{ name, scopes, namespaces, expiresInSeconds? }` |
| `token.list` | `admin` on `*` | `{}` |
| `token.revoke` | `admin` on `*` | `{ id }` |

---

## Error Codes

| HTTP | Error `code` | JSON-RPC `code` | Meaning |
|---|---|---|---|
| `400` | `BAD_REQUEST` | `-32602` | Invalid params, namespace/key format, or JSON |
| `401` | `UNAUTHORIZED` | `-32001` | Missing, invalid, expired, or revoked token |
| `403` | `FORBIDDEN` | `-32003` | Token lacks scope or namespace permission |
| `404` | `NOT_FOUND` | `-32004` | Config, version, or token not found |
| `404` | `METHOD_NOT_FOUND` | `-32601` | Unknown JSON-RPC method |
| `409` | `VERSION_CONFLICT` | `-32009` | `expectedVersion` mismatch or concurrent write race |
| `409` | `STORAGE_DAMAGED` | `-32010` | Prune refused because a live value is missing from R2 |
| `412` | `PRECONDITION_FAILED` | `-32009` | `If-Match` ETag mismatch |
| `413` | `PAYLOAD_TOO_LARGE` | `-32013` | Payload, request, metadata, or the values of a batch read exceed their [limit](#naming--validation-rules) |
| `429` | `RATE_LIMITED` | — | More than 1200 requests a minute from one address (`ratelimits` in `wrangler.jsonc`) |
| `500` | `INTERNAL_ERROR` | `-32603` | Unexpected server error |
