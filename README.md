# MeowState — Serverless Config-as-a-Service on Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/phuc4real/MeowState)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**MeowState** is a lightweight, serverless Config-as-a-Service (CaaS) built on **Cloudflare Workers + D1 + R2**. It provides a unified API for applications, CLIs, AI coding agents, and multiple machines to store, version, authenticate, and synchronize **JSON**, **JSON-RPC 2.0**, and **Binary** configurations without maintaining a backend server.

## Architecture

```text
Clients (CLI / AI Agent / App / Multi-Machine)
   │  REST (JSON & Binary)  |  JSON-RPC 2.0 (/rpc)  |  Delta Sync (/v1/sync)
   ▼
Cloudflare Worker (Hono + Web Crypto)
   ├── Auth & RBAC: Bootstrap Master Key + Scoped API Tokens (SHA-256 hashed)
   ├── D1 (SQLite): Metadata, Scoped Tokens, Immutable Version History, Sync Cursor, Inline JSON (≤ 64 KB)
   └── R2 (Object Storage): Binary blobs & large JSON payloads (> 64 KB), streamed directly without buffering
```

### Key Features

- **Hybrid Storage (D1 + R2)**: Small JSON configs (≤ 64 KB) are stored inline in D1 for ultra-low latency; binary files and large payloads automatically spill over to immutable R2 blobs per version.
- **Scoped API Tokens & RBAC**: Bootstrap with `ADMIN_MASTER_KEY`, then mint scoped tokens (`read`, `write`, `admin`) restricted to specific namespaces (`*`, `app-prod`, `agent/*`), with optional expiration and instant revocation.
- **Immutable Versioning & Optimistic Locking**: Full version history per key, CAS conflict protection via `expectedVersion` / `If-Match` (`409 Conflict` / `412 Precondition Failed`), conditional caching via `If-None-Match` (`304 Not Modified`), and non-destructive `rollback` (creates version `N+1`).
- **Incremental Delta Sync (`/v1/sync/:namespace`)**: Pull changes since a monotonic sequence cursor (`since=<seq>`), including soft-delete tombstones (`deleted: true`).
- **Storage Check (`/v1/check/:namespace`)**: Find values whose R2 object is missing or damaged, and orphaned objects that only take up space.
- **Prune (`/v1/prune/:namespace`)**: Remove old versions and orphaned objects under a keep-N-versions plus keep-X-days policy. Dry run by default.
- **JSON-RPC 2.0 (`/rpc`)**: Full spec support including batch requests (up to 50 calls), base64 binary transport, and standard error codes.
- **Optional End-to-End Encryption (Zero-Knowledge)**: Clients can encrypt payloads locally and store opaque ciphertext/binary alongside encryption metadata (`encrypted`, `encryptionMeta: { alg, iv, keyId, salt, kdf }`) — the server never sees decryption keys.

---

## Local Development

1. Install dependencies:
   ```bash
   npm install
   ```

2. Create a local secrets file:
   ```bash
   cp .dev.vars.example .dev.vars
   # Edit ADMIN_MASTER_KEY in .dev.vars
   ```

3. Apply local D1 migrations:
   ```bash
   npm run db:migrate:local
   ```

4. Start the local dev server (`http://localhost:8787`):
   ```bash
   npm run dev
   ```

5. Run typecheck and tests (executes inside `workerd` with local D1 + R2):
   ```bash
   npm run typecheck
   npm test
   ```

---

## Deployment to Cloudflare

### Option 1: 1-Click Deploy (Recommended)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/phuc4real/MeowState)

After clicking **Deploy**, Cloudflare automatically provisions the Worker, D1 database (`meowstate-db`), and R2 bucket (`meowstate-blobs`). Then:
1. Open **Cloudflare Dashboard → Workers & Pages → meowstate → Settings → Variables and Secrets** and add the `ADMIN_MASTER_KEY` secret.
2. Apply the initial D1 schema migration (`npm run db:migrate:remote` or paste [migrations/0001_init.sql](./migrations/0001_init.sql) into the **D1 Console**).

### Option 2: Manual Deploy via Wrangler CLI

1. Create the D1 database and R2 bucket:
   ```bash
   npx wrangler d1 create meowstate-db
   npx wrangler r2 bucket create meowstate-blobs
   ```
   Update `database_id` in [wrangler.jsonc](./wrangler.jsonc) with the ID returned by `wrangler d1 create`.

2. Apply D1 migrations remotely:
   ```bash
   npm run db:migrate:remote
   ```

3. Configure the `ADMIN_MASTER_KEY` secret:
   ```bash
   npx wrangler secret put ADMIN_MASTER_KEY
   ```

4. Deploy the Worker:
   ```bash
   npm run deploy
   ```

---

## API Quickstart

All `/v1/*` and `/rpc` endpoints require `Authorization: Bearer <token>` (or `X-API-Key: <token>`).

### 1. Scoped Tokens (`admin` scope on all namespaces)

```bash
# Create a scoped token for a CLI/Agent restricted to "agent/*"
curl -X POST http://localhost:8787/v1/tokens \
  -H "Authorization: Bearer $ADMIN_MASTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "laptop-agent",
    "scopes": ["read", "write"],
    "namespaces": ["agent/*"],
    "expiresInSeconds": 2592000
  }'

# List tokens
curl http://localhost:8787/v1/tokens -H "Authorization: Bearer $ADMIN_MASTER_KEY"

# Revoke a token
curl -X DELETE http://localhost:8787/v1/tokens/tok_xxx -H "Authorization: Bearer $ADMIN_MASTER_KEY"
```

### 2. Config REST API (JSON, Binary & E2EE)

```bash
# Store a JSON config (supports nested keys like mcp/settings.json)
curl -X PUT http://localhost:8787/v1/configs/agent-prod/mcp/settings.json \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "value": { "model": "gemini-pro", "timeoutMs": 5000 },
    "message": "init settings"
  }'

# Fetch a JSON config (add ?raw=true to return the raw JSON value)
curl http://localhost:8787/v1/configs/agent-prod/mcp/settings.json \
  -H "Authorization: Bearer $TOKEN"

# Upload a Binary payload with optional E2EE metadata
curl -X PUT http://localhost:8787/v1/configs/agent-prod/vault/keys.enc \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/octet-stream" \
  -H "X-Meow-Encrypted: true" \
  -H 'X-Meow-Encryption-Meta: {"alg":"AES-256-GCM","iv":"...","keyId":"pc-1"}' \
  --data-binary @keys.enc

# Inspect version history & rollback
curl http://localhost:8787/v1/configs/agent-prod/mcp/settings.json/versions \
  -H "Authorization: Bearer $TOKEN"

curl -X POST http://localhost:8787/v1/configs/agent-prod/mcp/settings.json/rollback \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "targetVersion": 1 }'
```

### 3. Delta Sync

```bash
# Pull all changes after seq=0 (includes deleted tombstones)
curl "http://localhost:8787/v1/sync/agent-prod?since=0&includeValues=true" \
  -H "Authorization: Bearer $TOKEN"

# Batch get/put in a single round-trip
curl -X POST http://localhost:8787/v1/sync/agent-prod/batch \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "get": ["mcp/settings.json"], "put": [{ "key": "cli/theme", "value": "dark" }] }'
```

### 4. JSON-RPC 2.0 (`POST /rpc`)

Supported methods: `config.get`, `config.set`, `config.delete`, `config.list`, `config.versions`, `config.rollback`, `sync.pull`, `sync.batchGet`, `storage.check`, `storage.prune`, `token.create`, `token.list`, `token.revoke`.

```bash
curl -X POST http://localhost:8787/rpc \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '[
    { "jsonrpc": "2.0", "id": 1, "method": "config.set", "params": { "namespace": "agent-prod", "key": "prompt", "value": { "lang": "en" } } },
    { "jsonrpc": "2.0", "id": 2, "method": "sync.pull", "params": { "namespace": "agent-prod", "since": 0, "includeValues": true } }
  ]'
```

---

## Documentation & Coding Agent Prompt

- [Admin page](./docs/USAGE_GUIDE.md#8-admin-page) — manage configs, versions and tokens in the browser, at the address of your Worker.
- [docs/CLI.md](./docs/CLI.md) — `meowstate`, a command-line tool that backs up and syncs any folder, encrypted on your machine.
- [docs/USAGE_GUIDE.md](./docs/USAGE_GUIDE.md) — Step-by-step guide covering `ADMIN_MASTER_KEY`, scoped token lifecycle, JSON/Binary syncing, client-side E2EE, and delta sync workflows.
- [docs/API.md](./docs/API.md) — Complete reference for REST endpoints, binary streaming, headers, E2EE conventions, delta sync, JSON-RPC 2.0, and error codes.
- [docs/AGENT_PROMPT.md](./docs/AGENT_PROMPT.md) — Ready-to-paste system prompt for Coding Agents (`AGENTS.md`, `CLAUDE.md`, `.cursorrules`, or Skills) covering optimistic locking, E2EE safety, and batch JSON-RPC usage.

## License

MIT © [phuc4real](https://github.com/phuc4real) — see [LICENSE](./LICENSE).
