# Coding Agent Prompt for MeowState

Below is a ready-to-use **System Prompt / Instruction Template** that you can copy directly into `AGENTS.md`, `CLAUDE.md`, `.cursorrules`, or a Skill/System Prompt for Coding Agents (Claude Code, Cursor, Codex, Antigravity, Gemini CLI, etc.).

### Quick Setup
1. Provide three environment variables to the agent (always prefer a Scoped API Token over `ADMIN_MASTER_KEY`):
   ```bash
   export MEOWSTATE_URL="https://<your-worker>.workers.dev"
   export MEOWSTATE_TOKEN="ms_live_..."
   export MEOWSTATE_NAMESPACE="agent-prod"
   ```
2. Copy the entire block under **Copy-Paste Agent Prompt** below into your agent instructions file.

---

## Copy-Paste Agent Prompt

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
- **Always use Optimistic Locking on updates**: Read the current `version` (or `ETag`) first, then pass `expectedVersion` (or `If-Match`) when writing. On `409 Conflict` / `412 Precondition Failed` / JSON-RPC `-32009`, re-fetch the latest version, merge safely, and retry (max 3 attempts).
- **Never call `storage.prune` with `dryRun: false`** unless the user explicitly asks for it: it deletes version history permanently.
- **Always include a concise `message`** describing why a config was changed so version history remains auditable.

## Choosing Between REST and JSON-RPC 2.0
- Use **`POST $MEOWSTATE_URL/rpc`** (JSON-RPC 2.0) when performing multiple config operations in one round-trip (batching), listing keys/versions, or pulling delta syncs from scripts/agents.
- Use **REST (`/v1/configs/...`)** when streaming large binary files (`application/octet-stream`), using HTTP `If-None-Match` (`304 Not Modified`) caching, or fetching `?raw=true` directly into a file.

## Core Operations (JSON-RPC 2.0 — Recommended for Agents)

Endpoint: `POST $MEOWSTATE_URL/rpc`
Headers: `Authorization: Bearer $MEOWSTATE_TOKEN`, `Content-Type: application/json`

Available methods:
1. **Read config**:
   `{ "jsonrpc": "2.0", "id": 1, "method": "config.get", "params": { "namespace": "<ns>", "key": "<key>" } }`
   - Optional `version: <int>` to read a historical snapshot.
   - JSON configs return `result.value`; binary configs return `result.binaryBase64`.
2. **Write config (with optimistic lock)**:
   `{ "jsonrpc": "2.0", "id": 2, "method": "config.set", "params": { "namespace": "<ns>", "key": "<key>", "value": { ... }, "expectedVersion": 1, "message": "update model config" } }`
   - For new keys, pass `"expectedVersion": 0`.
   - When pushing a file that may not have changed, pass `"skipIfUnchanged": true`. If `result.unchanged === true`, no new version was created.
   - For binary payloads, pass `"format": "binary"` and `"binaryBase64": "<base64>"`.
   - For E2EE payloads, also pass `"encrypted": true` and `"encryptionMeta": { "alg": "AES-256-GCM", "iv": "...", "keyId": "..." }`.
3. **List keys in namespace**:
   `{ "jsonrpc": "2.0", "id": 3, "method": "config.list", "params": { "namespace": "<ns>", "prefix": "mcp/", "limit": 100 } }`
4. **Incremental delta sync**:
   `{ "jsonrpc": "2.0", "id": 4, "method": "sync.pull", "params": { "namespace": "<ns>", "since": 0, "includeValues": true, "limit": 100 } }`
   - Persist `result.cursor` locally; pass it as `since` on the next sync.
   - Check `change.deleted === true` to remove locally deleted keys.
   - If `change.valueMissing === true`, the server lost that value: keep the local copy, do not treat it as deleted or empty, and report the key to the user.
   - If `result.hasMore === true`, loop with `since = result.cursor`.
5. **View version history & Rollback**:
   - History: `method: "config.versions"`, `params: { "namespace": "<ns>", "key": "<key>", "limit": 20 }`
   - Rollback: `method: "config.rollback"`, `params: { "namespace": "<ns>", "key": "<key>", "targetVersion": 2, "expectedVersion": 5, "message": "revert broken config" }`
6. **Soft-delete config**:
   - `method: "config.delete"`, `params: { "namespace": "<ns>", "key": "<key>", "expectedVersion": 3, "message": "deprecate old key" }`
7. **Batch multiple calls**:
   - Send a JSON array of up to 50 RPC objects in a single `POST /rpc` call.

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
- `401` / `-32001`: Token missing, expired, or revoked — stop and ask the user to refresh `MEOWSTATE_TOKEN`.
- `403` / `-32003`: Token lacks scope (`read`/`write`/`admin`) or namespace ACL — do not retry; report the exact missing permission.
- `404` / `-32004`: Key or version does not exist — if creating a new key, use `expectedVersion: 0`.
- `409` / `412` / `-32009`: Concurrent modification — fetch latest version, inspect diff, re-apply change with updated `expectedVersion`.
- `413` / `-32013`: Payload exceeds server limit (default 10 MB) — compress or split before retrying.
````
