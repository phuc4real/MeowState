# MeowState API Reference

Every endpoint, field, limit and error code of a MeowState server. For step-by-step examples, see the [usage guide](./USAGE_GUIDE.md).

Base URL: `https://<your-worker>.workers.dev` (local dev: `http://localhost:8787`). Browser apps on other sites can call the API too (CORS allows every origin). `/` serves the [admin page](./USAGE_GUIDE.md#use-the-admin-page).

## Authentication

All `/v1/*` and `/rpc` endpoints need the master key or a token in one of these headers:
- `Authorization: Bearer <token>`
- `X-API-Key: <token>`

| Credential | Access |
|---|---|
| Master key (`ADMIN_MASTER_KEY`) | Everything |
| Token (`ms_live_*`) | Its scopes, in its namespaces |

| Scope | Allows |
|---|---|
| `read` | Reading |
| `write` | `read`, and writing |
| `admin` | `write`, and storage check and prune. Managing tokens too, if the namespaces of the token include `*` |

A token names its namespaces as `*` (all), an exact name (`app-prod`), or a prefix: `agent/*` matches `agent`, `agent-...` and `agent....`.

## Names and limits

| Name | Rule |
|---|---|
| Namespace | 1–64 characters, `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$` |
| Key | 1–256 characters, `^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$`, without `..`, `//` or a `/` at the end |

With REST, a `GET` cannot reach a key that itself ends in `/versions` or `/versions/<number>`. Use the JSON-RPC method `config.get` for it.

| Limit | Value |
|---|---|
| One value | 10 MB (`MAX_PAYLOAD_BYTES` in `wrangler.jsonc`) |
| One request, such as a batch | A third more than `MAX_PAYLOAD_BYTES`, plus 1 MB (about 14 MB) |
| Values in one JSON response | 16 MB together, or `MAX_PAYLOAD_BYTES` if that is more. Delta sync puts the rest on the next page; other reads answer `413`. Reading one config with REST has no such limit |
| `metadata`, `encryptionMeta` | 16 KB each |
| `message` in a JSON body or JSON-RPC | 500 characters |
| Requests | About 1200 a minute from one address, counted per Cloudflare location (`ratelimits` in `wrangler.jsonc`) |

JSON over 64 KB (`INLINE_THRESHOLD_BYTES` in `wrangler.jsonc`) is stored in R2 instead of D1, as are all binary values. Clients do not notice.

## Records

### Config record

Writes, deletions, lists and reads return this:

| Field | Type | Meaning |
|---|---|---|
| `namespace`, `key` | string | |
| `version` | number | Counts up by one with each write, deletion and rollback of the key |
| `seq` | number | Position of the change among all changes on the server. Delta sync uses it |
| `format` | `json` or `binary` | |
| `contentType` | string | |
| `storageType` | `inline`, `r2` or `none` | In D1, in R2, or deleted |
| `sizeBytes` | number | |
| `checksum` | string | SHA-256 of the value, as hex |
| `etag` | string | Version and start of the checksum, with quotes: `"v3-a1b2c3d4e5f67890"` |
| `encrypted` | boolean | Set by the client. The server does not check it |
| `encryptionMeta` | object or `null` | `alg` (required), `iv`, `keyId`, `salt`, `kdf`, and your own fields |
| `metadata` | object or `null` | Any JSON object |
| `deleted` | boolean | |
| `updatedAt` | string | ISO 8601 |
| `updatedBy` | string | ID of the token, or `master` |

### Version record

Lists of versions return the same fields, with these differences: `operation` (`put`, `delete` or `rollback`) instead of `deleted`, `createdAt` and `createdBy` instead of `updatedAt` and `updatedBy`, and `commitMessage` (the `message` of the write, or `null`).

### Response headers

Every answer of the API has `X-Request-Id`, which is also in the server log. These come with a config:

| Header | On | Value |
|---|---|---|
| `ETag` | reads, writes, rollbacks | `etag` |
| `X-Meow-Version` | reads, writes, rollbacks | `version` |
| `X-Meow-Seq` | reads | `seq` |
| `X-Meow-Format` | reads | `format` |
| `X-Meow-Checksum` | reads | `checksum` |
| `X-Meow-Storage` | reads | `storageType` |
| `X-Meow-Encrypted` | reads | `true` or `false` |
| `X-Meow-Encryption-Meta` | reads, if set | `encryptionMeta` as JSON |

---

## REST endpoints

### Health

- `GET /health` — Public. Returns `{ status, service, version, environment }`.

### Tokens (`admin` on `*`)

- `POST /v1/tokens`
  - Body: `{ "name": string, "scopes": ("read"|"write"|"admin")[], "namespaces": string[], "expiresInSeconds"?: number }`. A name has up to 100 characters, a token up to 100 namespaces, and the longest expiry is 5 years. Without `expiresInSeconds` it does not expire.
  - Returns `201`: `{ token, id, name, tokenPrefix, scopes, namespaces, createdAt, expiresAt, revokedAt, lastUsedAt }`. `token` is shown **once**.
- `GET /v1/tokens` — Returns `{ tokens }`, newest first: the same fields without `token`, also for revoked and expired tokens.
- `DELETE /v1/tokens/:id` — Revokes the token at once. Returns `{ id, revoked: true }`, or `404` if it is unknown or already revoked.

### Namespaces (`read`)

- `GET /v1/namespaces` — The namespaces that the token can read: `{ namespaces: { namespace, configs, deleted, sizeBytes, updatedAt }[] }`. Sizes count the latest versions. A namespace appears with its first config.

### Configs (`read` or `write` on `:namespace`)

- `GET /v1/configs/:namespace` — Lists configs without their values.
  - Query: `prefix` (case-sensitive), `includeDeleted=true`, `limit` (default `100`, max `500`), `cursor` (the `nextCursor` of the page before).
  - Returns `{ namespace, items: ConfigRecord[], nextCursor: string | null }`, sorted by key.
- `GET /v1/configs/:namespace/:key` — Reads the latest version. A deleted key answers `404`.
  - JSON: `{ ...ConfigRecord, value }`. With `?raw=true`, only the value.
  - Binary: the bytes, streamed from R2, with their `Content-Type`.
  - Header `If-None-Match: <etag>`: answers `304 Not Modified` if that is still the latest version.
- `PUT /v1/configs/:namespace/:key` — Writes a new version. Returns the config record, with `201` for version 1 and `200` after that.
  - **JSON envelope** (`Content-Type: application/json`). Only `value` is required:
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
  - **Raw JSON** (`Content-Type: application/json` and `?raw=true`): the body is the value.
  - **Binary** (any other `Content-Type`, or `?format=binary`): the body is the value.
  - Headers, for all three. A field in the envelope wins over its header:

    | Header | Meaning |
    |---|---|
    | `X-Meow-Expected-Version: <int>` | `409` if the latest version is another one. `0`: the key must never have existed |
    | `If-Match: <etag>` | `412` if the latest version is another one. `*`: the key must exist |
    | `X-Meow-Encrypted: true` | Sets `encrypted` |
    | `X-Meow-Encryption-Meta: <JSON>` | Sets `encryptionMeta` |
    | `X-Meow-Metadata: <JSON>` | Sets `metadata` |
    | `X-Meow-Message: <text>` | Sets the message |
    | `X-Meow-Skip-If-Unchanged: true` | See below |

  - A write replaces everything: `metadata`, `encrypted` and `encryptionMeta` that you leave out are cleared.
  - **Skip unchanged writes** (`skipIfUnchanged`, off by default): if the value, format, content type, `encrypted`, `encryptionMeta` and `metadata` all match the current version, no version is created. The response is `200` with the current config record plus `unchanged: true`, and `message` is not stored.
    - Version checks (`expectedVersion`, `If-Match`) still run first.
    - A deleted key, or one whose R2 object is missing or has the wrong size, is always written.
    - JSON is compared as serialized, so a different key order counts as a change. Values encrypted with a fresh IV always differ.
- `DELETE /v1/configs/:namespace/:key` — Writes a version that marks the key as deleted. Earlier versions are kept.
  - Headers: `If-Match`, `X-Meow-Expected-Version`, `X-Meow-Message`.
  - Returns the config record with `deleted: true`, or `404` if the key does not exist or is deleted already.
- `GET /v1/configs/:namespace/:key/versions` — Lists versions, newest first, also of a deleted key.
  - Query: `limit` (default `50`, max `200`).
  - Returns `{ namespace, key, versions: VersionRecord[] }`.
- `GET /v1/configs/:namespace/:key/versions/:version` — Reads one version, like the latest. A version that is a deletion answers `200` with `deleted: true` and `value: null`.
- `POST /v1/configs/:namespace/:key/rollback` — Writes a **new** version with the content of `targetVersion`. Works on a deleted key too.
  - Body: `{ "targetVersion": number, "expectedVersion"?: number, "message"?: string }`
  - Header: `If-Match`.
  - Returns the config record, `404` if the version does not exist (or was pruned), or `400` if it is a deletion.

### Delta sync (`read` or `write` on `:namespace`)

- `GET /v1/sync/:namespace` — The keys that changed after `since`, oldest change first. Each key appears once, in its latest state.
  - Query: `since` (default `0`), `includeValues=true`, `limit` (default `100`, max `200`).
  - Returns `{ namespace, cursor: number, hasMore: boolean, changes }`. Send `cursor` as the next `since`.
  - Each change is a config record. With `includeValues=true`, it also has `value` (JSON) or `binaryBase64` (binary), unless it is deleted.
  - `valueMissing: true` means the value was requested but its R2 object is gone. The item then has no `value` or `binaryBase64`. It is **not** a deletion: keep any local copy. `cursor` still moves past the item, so it is sent again only after the key is written or rolled back.
- `POST /v1/sync/:namespace/batch` — Reads up to 100 keys and writes up to 50, reads first.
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
    `format` is `json` by default. `put` items take the other fields of the JSON envelope too.
  - Returns `{ namespace, get, put }`.
    - `get`: `{ found: true, ...ConfigRecord, value | binaryBase64 }`, or `{ key, found: false }`. An error in a read fails the whole request, before anything is written.
    - `put`: `{ ok: true, ...ConfigRecord }`, or `{ ok: false, key, error: { code, message, details } }`. A write that is refused does not stop the others.

### Storage check (`admin` on `:namespace`)

- `GET /v1/check/:namespace` — Compares every version stored in R2 with the objects that really exist. Read-only.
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
  - `ok` is `false` when anything is missing or has the wrong size. `current: true` marks the live version of a key. `sizeMismatch` items also have `expectedBytes` and `actualBytes`.
  - `orphaned` objects belong to no version and only waste space. A very recent one may be a write still in progress.
  - Counts are complete; each `items` list stops at 100. Content is not re-hashed, so damage that keeps the size is not detected.

### Prune (`admin` on `:namespace`)

- `POST /v1/prune/:namespace`
  - Body: `{ "keepVersions"?: 10, "keepDays"?: 30, "dryRun"?: true }`, at least `{}`. `keepVersions` can be 1–10000 and `keepDays` 1–3650. Unknown options are rejected with `400`.
  - **Permanently** deletes a version only when both are true: it is not among the newest `keepVersions` of its key, and it was replaced more than `keepDays` days ago. Age counts from the replacement, not from creation. The live version is never deleted.
  - Then deletes R2 objects that no version refers to and that are more than 24 hours old.
  - `dryRun` is on by default: it deletes nothing and reports what would go. Send `"dryRun": false` to delete.
  - Returns `{ namespace, dryRun, keepVersions, keepDays, versions: { count, items: [{ key, version, supersededAt }] }, blobs: { count, totalBytes } }`. `items` stops at 100.
  - Returns `409 STORAGE_DAMAGED` and deletes nothing if the live value of any key is missing from R2. Repair or delete the keys in `details.keys` first.
  - Delta sync is not affected. A pruned version returns `404` when read or used as a rollback target.

---

## JSON-RPC 2.0 (`POST /rpc`)

Send one request object, or an array of up to 50. A request without `id` is a notification and gets no answer (`204 No Content` if there is nothing to return).

| Method | Scope | Params |
|---|---|---|
| `namespace.list` | `read` | `{}` |
| `config.get` | `read` | `{ namespace, key, version? }` |
| `config.set` | `write` | `{ namespace, key, format?, value?, binaryBase64?, contentType?, encrypted?, encryptionMeta?, metadata?, expectedVersion?, message?, skipIfUnchanged? }` |
| `config.delete` | `write` | `{ namespace, key, expectedVersion?, message? }` |
| `config.list` | `read` | `{ namespace, prefix?, includeDeleted?, limit?, cursor? }` |
| `config.versions` | `read` | `{ namespace, key, limit? }` |
| `config.rollback` | `write` | `{ namespace, key, targetVersion, expectedVersion?, message? }` |
| `sync.pull` | `read` | `{ namespace, since?, includeValues?, limit? }` |
| `sync.batchGet` | `read` | `{ namespace, keys }`, up to 100 keys |
| `storage.check` | `admin` | `{ namespace }` |
| `storage.prune` | `admin` | `{ namespace, keepVersions?, keepDays?, dryRun? }` |
| `token.create` | `admin` on `*` | `{ name, scopes, namespaces, expiresInSeconds? }` |
| `token.list` | `admin` on `*` | `{}` |
| `token.revoke` | `admin` on `*` | `{ id }` |

`result` is what the matching REST endpoint returns, with these differences:

- Binary values are in `binaryBase64`, in both directions.
- `config.list` returns `{ items, nextCursor }`, without `namespace`.
- `sync.batchGet` returns `{ namespace, items }`, with items like those of `get` in a batch.
- A `limit` above the maximum is an error. REST lowers it to the maximum.

---

## Errors

REST:

```json
{ "error": { "code": "VERSION_CONFLICT", "message": "...", "details": { "expectedVersion": 1, "currentVersion": 2, "currentEtag": "\"v2-...\"" }, "requestId": "..." } }
```

JSON-RPC answers with HTTP `200`, also when a call failed:

```json
{ "jsonrpc": "2.0", "id": 1, "error": { "code": -32009, "message": "...", "data": { "expectedVersion": 1, "currentVersion": 2, "currentEtag": "\"v2-...\"" } } }
```

`details` is there only if there is more to say. `data` holds the same details, or else `{ "code": "<error code>" }`. Errors `-32600`, `-32700` and `-32603` can come without `data`.

Three errors stop a request before JSON-RPC reads it, so `/rpc` answers them like REST: `401`, `429`, and `413` for a request body that is too large.

| HTTP (REST) | Error `code` | JSON-RPC `code` | Meaning |
|---|---|---|---|
| `400` | `BAD_REQUEST` | `-32602` | Invalid parameters, namespace, key or JSON |
| `401` | `UNAUTHORIZED` | — | The token is missing, unknown, expired or revoked |
| `403` | `FORBIDDEN` | `-32003` | The token lacks the scope or the namespace |
| `404` | `NOT_FOUND` | `-32004` | No such config, version, token or route |
| `409` | `VERSION_CONFLICT` | `-32009` | `expectedVersion` does not match, or someone else wrote at the same moment |
| `409` | `STORAGE_DAMAGED` | `-32010` | Prune refused because a live value is missing from R2 |
| `412` | `PRECONDITION_FAILED` | — | `If-Match` does not match |
| `413` | `PAYLOAD_TOO_LARGE` | `-32013` | The value, request, metadata, or the values of a batch read exceed their [limit](#names-and-limits) |
| `429` | `RATE_LIMITED` | — | Too many requests from this address. Try again in a minute |
| `500` | `INTERNAL_ERROR` | `-32603` | Unexpected error, or the value of the config is missing from R2 (see [Repair a lost value](./USAGE_GUIDE.md#repair-a-lost-value)) |
| — | — | `-32601` | Unknown method |
| — | — | `-32600` | Not a valid JSON-RPC request, an empty batch, or more than 50 calls |
| — | — | `-32700` | The body is not JSON |
