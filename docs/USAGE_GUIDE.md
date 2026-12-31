# MeowState Usage Guide

How to set up access to a running MeowState server, store configs and files, keep machines in sync, and clean up. To get a server first, see the [README](../README.md). For every option of an endpoint, see the [API reference](./API.md).

The commands are for a POSIX shell (on Windows: Git Bash). They use these variables:

```bash
export MEOWSTATE_URL="https://<your-worker>.workers.dev"   # local dev: http://localhost:8787
export ADMIN_MASTER_KEY="..."                              # only for setup and cleanup
export MEOWSTATE_TOKEN="ms_live_..."                       # for everything else
```

---

## Set the master key

`ADMIN_MASTER_KEY` is a random secret that you make yourself. It gives full access to every namespace and creates all other tokens.

1. Generate it:
   ```bash
   # macOS / Linux / Git Bash
   openssl rand -base64 32

   # Any system with Node.js, including PowerShell
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```
2. Give it to the server:
   - **Local dev:** put `ADMIN_MASTER_KEY=<your key>` in `.dev.vars`.
   - **Cloudflare:** run `npx wrangler secret put ADMIN_MASTER_KEY`, or add it under **Workers & Pages → meowstate → Settings → Variables and Secrets**.

Use at least 32 characters: the server logs a warning for a shorter key. It refuses the sample value from `.dev.vars.example`.

> Do **not** give the master key to apps, CLIs or AI agents. [Create a token](#create-a-token) for each of them.

---

## Use the admin page

Open the address of your Worker in a browser and log in with `ADMIN_MASTER_KEY`. There you can:

- browse namespaces and keys, also deleted ones;
- create, edit, download and delete configs;
- see the versions of a config and restore one;
- create and revoke tokens, and see when each was last used.

Good to know:

- **The key stays in the browser tab.** Closing the tab or **Log out** forgets it. Log in only on a computer you trust, because the key gives full access. An `admin` token for all namespaces (`*`) works too, and you can revoke that one. Other tokens cannot log in here.
- **Encrypted values cannot be read or edited**, because the server does not have the key.
- **Do not restore files of the `meowstate` CLI here** when they are encrypted: the CLI refuses the result. Use `meowstate restore` (see [CLI](./CLI.md)).
- **Files other than JSON** can be downloaded and deleted, but not uploaded.

---

## Create a token

Each app, machine or agent gets its own token, with only the access it needs.

**On the admin page:** open **Tokens**, fill in **New token** (name, access, namespaces, expiry), and copy the token. It is not shown again.

**With the API:**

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

Save `token` now and put it in `MEOWSTATE_TOKEN`. The server keeps only its hash. The rest of this guide works with this token, except where it says `ADMIN_MASTER_KEY`.

### Choose scopes and namespaces

| Scope | Allows |
|---|---|
| `read` | Reading |
| `write` | Reading and writing |
| `admin` | Also storage checks and pruning; with namespace `*`, managing tokens too |

| Namespace | Matches |
|---|---|
| `app-prod` | Only `app-prod` |
| `agent/*` | `agent`, and names that start with `agent-` or `agent.`, such as `agent-prod` |
| `*` | Every namespace |

### Let a token expire

A token without `expiresInSeconds` is valid until you revoke it. For CI or temporary access, choose an expiry on the admin page, or add for example `"expiresInSeconds": 2592000` (30 days) to the request. After that the server answers `401` with `API token has expired`.

### Replace or revoke a token

1. Create a new token.
2. Put it in `MEOWSTATE_TOKEN` on the client.
3. Revoke the old one, on the admin page or by its `id`:
   ```bash
   curl -X DELETE "$MEOWSTATE_URL/v1/tokens/tok_9f8e7d6c5b4a..." \
     -H "Authorization: Bearer $ADMIN_MASTER_KEY"
   ```

---

## Store and read JSON configs

### Write a config

`expectedVersion: 0` means "only if this key never existed", so it also refuses a key that was deleted:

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

### Read a config

```bash
# The value with its metadata
curl "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN"

# Only the value, into a file
curl "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json?raw=true" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -o ./servers.json
```

To skip the download when nothing changed, send the `etag` of the last answer. The server then answers `304 Not Modified`:

```bash
curl -i "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H 'If-None-Match: "v1-a1b2c3d4e5f67890"'
```

### Update without overwriting others

Pass the version you read as `expectedVersion` (or its `etag` in the header `If-Match`):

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

If another machine wrote first, the answer is `409 Conflict`, and `error.details` holds `currentVersion` and `currentEtag`. Read the config again, apply your change to it, and retry. Without `expectedVersion` or `If-Match`, the last write wins.

### See the history and roll back

```bash
# List the versions
curl "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json/versions" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN"

# Bring version 1 back, as the new version 3
curl -X POST "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json/rollback" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "targetVersion": 1, "expectedVersion": 2, "message": "revert postgres change" }'
```

### Delete a config, or bring it back

```bash
curl -X DELETE "$MEOWSTATE_URL/v1/configs/agent-prod/mcp/servers.json" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN"
```

A deletion is a version too, so syncing clients learn about it. To undo it, list the versions as above and roll back to the newest one whose `operation` is not `delete`. For files of the `meowstate` CLI, use [`meowstate restore`](./CLI.md#commands) instead.

---

## Store files

Any `Content-Type` other than `application/json` is stored byte for byte:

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

A file can be up to 10 MB (`MAX_PAYLOAD_BYTES` in `wrangler.jsonc`). To back up or sync a whole folder, use the [CLI](./CLI.md).

---

## Encrypt before you upload

For secrets such as `.env` files and API keys, encrypt on your machine. The server stores the ciphertext and what you put in `X-Meow-Encryption-Meta`, and never sees the key. The [CLI](./CLI.md) does this for folders. In your own code (Node.js):

```js
// MY_KEY: 32 random bytes as base64. Without it, nobody can read the value.
const key = await crypto.subtle.importKey('raw', Buffer.from(process.env.MY_KEY, 'base64'), 'AES-GCM', false, ['encrypt', 'decrypt']);
const name = 'dotfiles/env.prod.enc';
const url = `${process.env.MEOWSTATE_URL}/v1/configs/${name}`;
const auth = { Authorization: `Bearer ${process.env.MEOWSTATE_TOKEN}` };
// Ties the ciphertext to its name, so that it cannot be passed off as another config.
const additionalData = new TextEncoder().encode(name);

// Encrypt and upload
const iv = crypto.getRandomValues(new Uint8Array(12)); // a new one for every upload
const plaintext = new TextEncoder().encode(JSON.stringify({ OPENAI_API_KEY: 'sk-...' }));
const upload = await fetch(url, {
  method: 'PUT',
  headers: {
    ...auth,
    'Content-Type': 'application/octet-stream',
    'X-Meow-Encrypted': 'true',
    'X-Meow-Encryption-Meta': JSON.stringify({
      alg: 'AES-256-GCM',
      iv: Buffer.from(iv).toString('base64'),
      keyId: 'personal-key-v1',
    }),
  },
  body: await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plaintext),
});
if (!upload.ok) throw new Error(await upload.text());

// Download and decrypt
const download = await fetch(url, { headers: auth });
if (!download.ok) throw new Error(await download.text());
const meta = JSON.parse(download.headers.get('X-Meow-Encryption-Meta'));
const decrypted = await crypto.subtle.decrypt(
  { name: 'AES-GCM', iv: Buffer.from(meta.iv, 'base64'), additionalData },
  key,
  await download.arrayBuffer(),
);
console.log(JSON.parse(new TextDecoder().decode(decrypted)));
```

The server still sees the namespace, key, size and times.

---

## Keep several machines in sync

Each machine remembers one number per namespace, the `cursor`. It starts at `0`:

```bash
curl "$MEOWSTATE_URL/v1/sync/dotfiles?since=0&includeValues=true&limit=100" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN"
```

Response (shortened: each change also has the other [fields of a config](./API.md#config-record)):

```json
{
  "namespace": "dotfiles",
  "cursor": 14,
  "hasMore": false,
  "changes": [
    { "key": "shell/aliases.json", "version": 2, "seq": 12, "deleted": false, "value": { "ll": "ls -la" } },
    { "key": "old/unused.json", "version": 3, "seq": 14, "deleted": true }
  ]
}
```

1. Apply each change. `deleted: true` means: remove your copy. For [`valueMissing: true`](#repair-a-lost-value), keep it.
2. Save `cursor`.
3. If `hasMore` is `true`, ask again right away with `since=<cursor>`. Otherwise use it at the next sync.

You get only the latest state of each key, not every version in between.

### Push files that may not have changed

Add `X-Meow-Skip-If-Unchanged: true` (or `"skipIfUnchanged": true` in a JSON body) when a machine pushes the same files again and again. If nothing changed, no version is created and the other machines have nothing to pull:

```bash
curl -X PUT "$MEOWSTATE_URL/v1/configs/dotfiles/shell/aliases.json?raw=true" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H "Content-Type: application/json" \
  -H "X-Meow-Skip-If-Unchanged: true" \
  --data-binary @./aliases.json
```

This does not help with values that you encrypt: a new IV makes the ciphertext different every time.

---

## Repair a lost value

A change with `valueMissing: true` means that the server still knows the key but its stored value is gone. This is not a deletion, so keep your local copy.

1. Find every affected key, with the master key or an `admin` token:
   ```bash
   curl "$MEOWSTATE_URL/v1/check/dotfiles" \
     -H "Authorization: Bearer $ADMIN_MASTER_KEY"
   ```
   `missing` and `sizeMismatch` list the damaged versions. `current: true` marks the ones that clients read now.
2. Write the key again from a machine that still has the value, or roll back to an intact version. Either one creates a new version, so every machine receives it on its next sync.

---

## Clean up old versions

Every write keeps the previous version, so storage only grows. A cleanup needs the master key, or a token with the scope `admin` for the namespace.

1. See what a cleanup would remove. This deletes nothing:
   ```bash
   curl -X POST "$MEOWSTATE_URL/v1/prune/dotfiles" \
     -H "Authorization: Bearer $ADMIN_MASTER_KEY" \
     -H "Content-Type: application/json" \
     -d '{ "keepVersions": 10, "keepDays": 30 }'
   ```
   It keeps the newest 10 versions of each key, plus every version that was still live within the last 30 days.
2. If the report looks right, send the same request with `"dryRun": false`.

**Versions that a cleanup removed cannot be restored.** Restoring D1 to an earlier time does not help either: the rows come back, but their R2 objects do not.

---

## Use it from scripts and coding agents

`POST /rpc` takes several calls in one request, as JSON-RPC 2.0:

```bash
curl -X POST "$MEOWSTATE_URL/rpc" \
  -H "Authorization: Bearer $MEOWSTATE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '[
    { "jsonrpc": "2.0", "id": 1, "method": "config.list", "params": { "namespace": "agent-prod" } },
    { "jsonrpc": "2.0", "id": 2, "method": "config.get", "params": { "namespace": "agent-prod", "key": "mcp/servers.json" } }
  ]'
```

A call that fails still comes back with HTTP `200`: look for `error` in each answer. The [API reference](./API.md#json-rpc-20-post-rpc) lists the methods.

For Claude Code, Cursor, Codex, Antigravity or Gemini CLI, copy the [agent prompt](./AGENT_PROMPT.md) into the instructions of your agent.
