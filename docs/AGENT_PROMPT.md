# Coding Agent Prompt for MeowState

A prompt that teaches a coding agent (Claude Code, Cursor, Codex, Antigravity, Gemini CLI, etc.) to read and write MeowState safely. Copy it into `AGENTS.md`, `CLAUDE.md`, `.cursorrules`, or a skill.

## Set up

1. [Create a token](./USAGE_GUIDE.md#create-a-token) for the namespace of the agent, with the scopes `read` and `write`. Do not give an agent `ADMIN_MASTER_KEY`.
2. Give the agent three environment variables:
   ```bash
   export MEOWSTATE_URL="https://<your-worker>.workers.dev"
   export MEOWSTATE_TOKEN="ms_live_..."
   export MEOWSTATE_NAMESPACE="agent-prod"
   ```
3. Copy the whole block below into the instructions file of your agent.

---

## Prompt to copy

````markdown
# MeowState Config Sync Integration

You have access to **MeowState**, a serverless Config-as-a-Service hosted on Cloudflare Workers (D1 + R2) for reading, updating, versioning, and syncing JSON and Binary configurations across machines and agents.

## Environment & Security Rules
- Read connection details strictly from environment variables:
  - `MEOWSTATE_URL` — Base URL (no trailing slash)
  - `MEOWSTATE_TOKEN` — Scoped Bearer token (`Authorization: Bearer $MEOWSTATE_TOKEN`)
  - `MEOWSTATE_NAMESPACE` — Default namespace (e.g. `agent-prod`)
- **NEVER** hardcode, print, log, or commit `MEOWSTATE_TOKEN` or `ADMIN_MASTER_KEY` into source code or config values.
- **Respect E2EE configs**: Before modifying any key, check `encrypted` (`X-Meow-Encrypted`). If `encrypted: true`, treat the payload as opaque ciphertext and **do not overwrite it with plaintext** unless the user explicitly instructs you and supplies the client-side encryption workflow.
- **Always use Optimistic Locking on updates**: Read the current `version` first, then pass `expectedVersion` when writing (REST: the header `X-Meow-Expected-Version`, or `If-Match` with the `ETag`). On `409 Conflict` / `412 Precondition Failed` / JSON-RPC `-32009`, re-fetch the latest version, merge safely, and retry (max 3 attempts).
- **Never call `storage.prune` with `dryRun: false`** unless the user explicitly asks for it: it deletes version history permanently.
- **A write replaces everything**: pass the existing `metadata` and `contentType` again if they should stay.
- **Always include a concise `message`** describing why a config was changed so version history remains auditable.

## Choosing Between REST and JSON-RPC 2.0
- Use **`POST $MEOWSTATE_URL/rpc`** (JSON-RPC 2.0) when performing multiple config operations in one round-trip (batching), listing keys/versions, or pulling delta syncs from scripts/agents.
- Use **REST (`/v1/configs/...`)** when streaming large binary files (`application/octet-stream`), using HTTP `If-None-Match` (`304 Not Modified`) caching, or fetching `?raw=true` directly into a file.

## Core Operations (JSON-RPC 2.0 — Recommended for Agents)

Endpoint: `POST $MEOWSTATE_URL/rpc`
Headers: `Authorization: Bearer $MEOWSTATE_TOKEN`, `Content-Type: application/json`

A failed call still returns HTTP `200`: check every response for `error` before you use `result`.

Main methods:
1. **Read config**:
   `{ "jsonrpc": "2.0", "id": 1, "method": "config.get", "params": { "namespace": "<ns>", "key": "<key>" } }`
   - Optional `version: <int>` to read a historical snapshot.
   - JSON configs return `result.value`; binary configs return `result.binaryBase64`.
2. **Write config (with optimistic lock)**:
   `{ "jsonrpc": "2.0", "id": 2, "method": "config.set", "params": { "namespace": "<ns>", "key": "<key>", "value": { ... }, "expectedVersion": 1, "message": "update model config" } }`
   - For new keys, pass `"expectedVersion": 0`. If the key existed before and was deleted, this fails with `-32009`: use `error.data.currentVersion` instead.
   - When pushing a file that may not have changed, pass `"skipIfUnchanged": true`. If `result.unchanged === true`, no new version was created.
   - For binary payloads, pass `"format": "binary"` and `"binaryBase64": "<base64>"`.
   - For E2EE payloads, also pass `"encrypted": true` and `"encryptionMeta": { "alg": "AES-256-GCM", "iv": "...", "keyId": "..." }`.
3. **List keys in namespace**:
   `{ "jsonrpc": "2.0", "id": 3, "method": "config.list", "params": { "namespace": "<ns>", "prefix": "mcp/", "limit": 100 } }`
   - If `result.nextCursor` is not `null`, pass it as `cursor` to get the next page.
   - To see which namespaces the token can read, call `namespace.list` with `{}`.
4. **Incremental delta sync**:
   `{ "jsonrpc": "2.0", "id": 4, "method": "sync.pull", "params": { "namespace": "<ns>", "since": 0, "includeValues": true, "limit": 100 } }`
   - Persist `result.cursor` locally; pass it as `since` on the next sync.
   - If `change.deleted === true`, remove the local copy.
   - If `change.valueMissing === true`, the server lost that value: keep the local copy, do not treat it as deleted or empty, and report the key to the user.
   - If `result.hasMore === true`, loop with `since = result.cursor`.
5. **View version history & Rollback**:
   - History: `method: "config.versions"`, `params: { "namespace": "<ns>", "key": "<key>", "limit": 20 }`
   - Rollback: `method: "config.rollback"`, `params: { "namespace": "<ns>", "key": "<key>", "targetVersion": 2, "expectedVersion": 5, "message": "revert broken config" }`
6. **Soft-delete config**:
   - `method: "config.delete"`, `params: { "namespace": "<ns>", "key": "<key>", "expectedVersion": 3, "message": "deprecate old key" }`
7. **Batch multiple calls**:
   - Send a JSON array of up to 50 RPC objects in a single `POST /rpc` call.
   - To read many keys, call `sync.batchGet` with `{ "namespace": "<ns>", "keys": ["<key>", ...] }` (up to 100 keys). Missing keys come back with `found: false`.

## Core Operations (REST — Binary & Raw File Sync)

- **Download raw JSON or Binary to local file**:
  ```bash
  curl -fsSL -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
    "$MEOWSTATE_URL/v1/configs/$MEOWSTATE_NAMESPACE/path/to/file?raw=true" -o ./file
  ```
- **Upload Binary file with optimistic lock**:
  ```bash
  curl -fsSL -X PUT \
    -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
    -H "Content-Type: application/octet-stream" \
    -H "X-Meow-Expected-Version: 1" \
    -H "X-Meow-Message: sync binary artifact" \
    --data-binary @./file \
    "$MEOWSTATE_URL/v1/configs/$MEOWSTATE_NAMESPACE/path/to/file"
  ```

## Error Handling Rules
- `401` (also on `/rpc`): Token missing, expired, or revoked — stop and ask the user to refresh `MEOWSTATE_TOKEN`.
- `403` / `-32003`: Token lacks scope (`read`/`write`/`admin`) or namespace ACL — do not retry; report the exact missing permission.
- `404` / `-32004`: Key or version does not exist — it may have been deleted; `config.versions` shows its history.
- `409` / `412` / `-32009`: Concurrent modification — fetch latest version, inspect diff, re-apply change with updated `expectedVersion`.
- `413` / `-32013`: One value is over the server limit (default 10 MB), or a batch read is over 16 MB in total — split the value, or read fewer keys at a time.
- `429` (also on `/rpc`): Too many requests — wait a minute, then continue with fewer, larger batches.
````
