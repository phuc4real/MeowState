# MeowState Usage Guide

This guide walks through setting up authentication, minting scoped tokens, and syncing JSON, binary, and encrypted configs across machines, CLIs, and AI agents.

---

## 1. Understanding `ADMIN_MASTER_KEY` & Authentication

### What is `ADMIN_MASTER_KEY`?
`ADMIN_MASTER_KEY` is a **strong random secret string** that you generate yourself and store as a Cloudflare Worker secret (or in `.dev.vars` for local dev). It acts as your **root/bootstrap admin key** with full `read`, `write`, and `admin` permissions across all namespaces (`*`).

Generate a strong key:
```bash
# macOS / Linux
openssl rand -base64 32

# Node.js (cross-platform, including Windows PowerShell)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Configure it:
- **Local dev**: put `ADMIN_MASTER_KEY=<your-generated-key>` in `.dev.vars`.
- **Cloudflare production**: run `npx wrangler secret put ADMIN_MASTER_KEY` (or add it in **Cloudflare Dashboard → Workers & Pages → meowstate → Settings → Variables and Secrets**).

The key should have at least 32 characters; the server logs a warning for a shorter one and refuses the sample value of `.dev.vars.example`.

### How to pass tokens in requests
Both `ADMIN_MASTER_KEY` and scoped API tokens (`ms_live_...`) are sent using **either** header:
- `Authorization: Bearer <token>` *(recommended)*
- `X-API-Key: <token>`

> **Security Best Practice**: Do **not** embed `ADMIN_MASTER_KEY` in apps, CLIs, or AI agents. Use it only to mint **Scoped API Tokens** with the minimum required `scopes` and `namespaces`.

---

## 2. Minting & Managing Scoped API Tokens

### Create a non-expiring token (recommended for personal CLI / Coding Agents)
Omit `expiresInSeconds` so the token stays valid until you explicitly revoke it:

```bash
curl -X POST "$MEOWSTATE_URL/v1/tokens" \
  -H "Authorization: Bearer $ADMIN_MASTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "macbook-cli",
    "scopes": ["read", "write"],
    "namespaces": ["dotfiles", "agent/*"]
  }'
```

Response (`201 Created`):
```json
{
  "token": "ms_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "id": "tok_9f8e7d6c5b4a...",
  "name": "macbook-cli",
  "tokenPrefix": "ms_live_xxxxxx",
  "scopes": ["read", "write"],
  "namespaces": ["dotfiles", "agent/*"],
  "createdAt": "2026-12-20T06:00:00.000Z",
  "expiresAt": null,
  "revokedAt": null,
  "lastUsedAt": null
}
```
> Save `token` immediately — MeowState only stores its SHA-256 hash and will never show the raw token again.

### Create a time-limited read-only token (recommended for CI/CD or temporary access)
Include `expiresInSeconds` (e.g. 30 days = `2592000`):

```bash
curl -X POST "$MEOWSTATE_URL/v1/tokens" \
  -H "Authorization: Bearer $ADMIN_MASTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "ci-reader",
    "scopes": ["read"],
    "namespaces": ["app-prod"],
    "expiresInSeconds": 2592000
  }'
```

### Namespace Matching Rules
- `"*"` — matches every namespace.
- `"app-prod"` — matches only `app-prod`.
- `"agent/*"` — matches `agent`, `agent-prod`, `agent-dev`, `agent.local`, etc.

### What happens when a token expires?
Once `expiresAt` passes, the server returns `401 Unauthorized` (`API token has expired`). To rotate without downtime:
1. Mint a new scoped token using `ADMIN_MASTER_KEY`.
2. Update `MEOWSTATE_TOKEN` on your client/CI.
3. Revoke the old token:
   ```bash
   curl -X DELETE "$MEOWSTATE_URL/v1/tokens/tok_9f8e7d6c5b4a..." \
     -H "Authorization: Bearer $ADMIN_MASTER_KEY"
   ```

---

## 3. Syncing JSON Configs (Versioning & Conflict Safety)

Set your client environment variables:
```bash
export MEOWSTATE_URL="https://meowstate.<your-subdomain>.workers.dev"
export MEOWSTATE_TOKEN="ms_live_..."
```

### Write a config (v1)
```bash
curl -X PUT "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "value": { "github": { "enabled": true }, "postgres": { "readOnly": true } },
    "expectedVersion": 0,
    "message": "initial MCP server config"
  }'
```

### Read a config (with `If-None-Match` caching)
```bash
# Full envelope (metadata + value)
curl "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN"

# Raw JSON directly into a local file
curl "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json?raw=true" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -o ./servers.json

# Conditional GET — returns 304 Not Modified if unchanged (saves R2 reads & bandwidth)
curl -i "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H 'If-None-Match: "v1-a1b2c3d4e5f67890"'
```

### Update safely with Optimistic Locking
Always pass `expectedVersion` (or `If-Match: "<etag>"`) so two machines don't silently overwrite each other:
```bash
curl -X PUT "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "value": { "github": { "enabled": true }, "postgres": { "readOnly": false } },
    "expectedVersion": 1,
    "message": "enable postgres write for migration"
  }'
```
If another machine already bumped the version to `2`, MeowState returns `409 Conflict` with `{ currentVersion: 2, currentEtag: "..." }`.

### Inspect History & Rollback
```bash
# List versions
curl "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json/versions" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN"

# Rollback to v1 (creates a new v3 so history is never lost)
curl -X POST "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json/rollback" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "targetVersion": 1, "expectedVersion": 2, "message": "revert postgres change" }'
```

---

## 4. Syncing Binary Files & Optional E2EE

### Upload & Download Binary Files
Any non-JSON `Content-Type` (such as `application/octet-stream`) or `?format=binary` streams directly to/from **Cloudflare R2**:

```bash
# Upload
curl -X PUT "$MEOWSTATE_URL/v1/configs/dotfiles/nvim/plugins.lock.bin" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H "Content-Type: application/octet-stream" \
  -H "X-Meow-Message: sync lockfile" \
  --data-binary @./plugins.lock.bin

# Download
curl "$MEOWSTATE_URL/v1/configs/dotfiles/nvim/plugins.lock.bin" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -o ./plugins.lock.bin
```

### Client-Side End-to-End Encryption (Zero-Knowledge)
For sensitive configs (`.env`, API keys, SSH configs), encrypt locally with Web Crypto (AES-256-GCM) before uploading. MeowState stores the opaque ciphertext and your `X-Meow-Encryption-Meta` header without ever seeing your key:

```ts
// Example: Encrypt and upload from Node.js 20+ / Bun / Browser
const key = await crypto.subtle.importKey('raw', my32ByteSecretKey, 'AES-GCM', false, ['encrypt']);
const iv = crypto.getRandomValues(new Uint8Array(12));
const plaintext = new TextEncoder().encode(JSON.stringify({ OPENAI_API_KEY: 'sk-...' }));
const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));

await fetch(`${process.env.MEOWSTATE_URL}/v1/configs/vault/env.prod.enc`, {
  method: 'PUT',
  headers: {
    Authorization: `Bearer ${process.env.MEOWSTATE_TOKEN}`,
    'Content-Type': 'application/octet-stream',
    'X-Meow-Encrypted': 'true',
    'X-Meow-Encryption-Meta': JSON.stringify({
      alg: 'AES-256-GCM',
      iv: Buffer.from(iv).toString('base64'),
      keyId: 'personal-key-v1',
    }),
    'X-Meow-Message': 'update encrypted prod env',
  },
  body: ciphertext,
});
```

---

## 5. Multi-Machine Delta Sync Loop

Each machine stores a single integer `cursor` (starting at `0`) locally:

```bash
# First pull (since=0)
curl "$MEOWSTATE_URL/v1/sync/dotfiles?since=0&includeValues=true&limit=100" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN"
```

Response:
```json
{
  "namespace": "dotfiles",
  "cursor": 14,
  "hasMore": false,
  "changes": [
    { "key": "shell/aliases.json", "version": 2, "seq": 12, "deleted": false, "value": { ... } },
    { "key": "old/unused.json", "version": 3, "seq": 14, "deleted": true }
  ]
}
```

On the next sync, pass `since=14`. Only keys modified or deleted after sequence `14` are returned. If `hasMore` is `true`, loop until `hasMore` is `false`.

### Pushing files that may not have changed

Add `X-Meow-Skip-If-Unchanged: true` (or `"skipIfUnchanged": true` in a JSON body) when a machine pushes the same files again and again. If nothing changed, no version is created and the other machines have nothing to pull:

```bash
curl -X PUT "$MEOWSTATE_URL/v1/configs/dotfiles/shell/aliases.json?raw=true" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H "Content-Type: application/json" \
  -H "X-Meow-Skip-If-Unchanged: true" \
  --data-binary @./aliases.json
```

This does not help with E2EE payloads: a fresh IV makes the ciphertext different every time.

### When a change has `valueMissing: true`

The server still knows the key but its stored value is gone. Keep your local copy; this is not a delete. To repair the key, write it again from a machine that still has it, or roll back to a version that is intact. Either one creates a new version, so every machine receives it on its next sync.

To find every affected key, run a check with an `admin` token:

```bash
curl "$MEOWSTATE_URL/v1/check/dotfiles" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN"
```

---

## 6. Cleaning Up Old Versions

Every write keeps the previous version, so storage only grows. With an `admin` token, first see what a cleanup would remove:

```bash
curl -X POST "$MEOWSTATE_URL/v1/prune/dotfiles" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "keepVersions": 10, "keepDays": 30 }'
```

This keeps the newest 10 versions of each key, plus every version that was still live within the last 30 days. If the report looks right, send the same request with `"dryRun": false`.

Deleted versions cannot be restored. Restoring D1 to an earlier time does not help either: the rows come back, but their R2 objects do not.

---

## 7. Using JSON-RPC 2.0 & Coding Agents

For scripts and AI agents, `POST /rpc` lets you batch multiple reads/writes into a single HTTP round-trip:

```bash
curl -X POST "$MEOWSTATE_URL/rpc" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '[
    { "jsonrpc": "2.0", "id": 1, "method": "config.list", "params": { "namespace": "agent-prod" } },
    { "jsonrpc": "2.0", "id": 2, "method": "config.get", "params": { "namespace": "agent-prod", "key": "mcp/servers.json" } }
  ]'
```

To wire MeowState directly into **Claude Code, Cursor, Codex, Antigravity, or Gemini CLI**, copy the prompt template from [AGENT_PROMPT.md](./AGENT_PROMPT.md).

---

## 8. Admin Page

Open the address of your Worker in a browser (local dev: `http://localhost:8787`) and log in with `ADMIN_MASTER_KEY`. There you can:

- browse namespaces and keys, also deleted ones;
- create, edit, download and delete configs;
- see the versions of a config and restore one;
- create and revoke tokens, and see when each was last used.

Good to know:

- **The key stays in the browser tab.** Closing the tab or **Log out** forgets it. Log in only on a computer you trust, because the key gives full access. An `admin` token for all namespaces (`*`) works too, and you can revoke that one.
- **Encrypted values cannot be read or edited**, because the server does not have the key.
- **Do not restore files of the `meowstate` CLI here** when they are encrypted: the CLI refuses the result. Use `meowstate restore` (see [CLI.md](./CLI.md)).
- Files other than JSON can be downloaded and deleted, but not uploaded.

The page is plain HTML, CSS and JavaScript in `public/`, without a build step. It uses the same API as every client.
