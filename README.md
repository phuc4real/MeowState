# MeowState — Serverless Config-as-a-Service on Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/phuc4real/MeowState)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**MeowState** stores JSON configs and files with their version history, and keeps them in sync between machines, apps and AI coding agents. It is one Cloudflare Worker with a D1 database and an R2 bucket, so there is no server to maintain.

## Documentation

| You want to | Read |
|---|---|
| Set it up, create tokens, store and sync configs, clean up | [Usage guide](./docs/USAGE_GUIDE.md) |
| Manage configs and tokens in the browser | [Usage guide: Use the admin page](./docs/USAGE_GUIDE.md#use-the-admin-page) |
| Back up a folder or sync it between machines from the command line | [CLI](./docs/CLI.md) |
| Let a coding agent (Claude Code, Cursor, Codex, ...) use it | [Agent prompt](./docs/AGENT_PROMPT.md) |
| Look up an endpoint, header, limit or error code | [API reference](./docs/API.md) |

## Features

- **JSON and binary values** over REST and JSON-RPC 2.0, with batches in both.
- **Version history.** Every write creates a version, and a rollback creates a new one. Old versions stay until you [prune](./docs/USAGE_GUIDE.md#clean-up-old-versions) them.
- **Conflict protection.** A write can name the version it is based on, and fails if someone else wrote first.
- **Delta sync.** A client asks only for what changed since its last sync, deletions included.
- **Scoped tokens** (`read`, `write`, `admin`) for chosen namespaces, with optional expiry and instant revocation.
- **End-to-end encryption**, if you want it: clients encrypt, and the server stores what it cannot read. The CLI does this unless you turn it off.
- **Admin page** at the address of your Worker.
- **Storage check and prune** to find lost values and remove old versions.
- **Limits** on request rate and on request and response size.

## How it works

```text
Admin page · CLI · AI agents · apps
   │  REST (/v1)  |  JSON-RPC 2.0 (/rpc)
   ▼
Cloudflare Worker (Hono)
   ├── D1:  tokens (only their SHA-256 hash), metadata, versions, JSON up to 64 KB
   └── R2:  binary values, and JSON over 64 KB
```

A config is identified by a **namespace** (such as `agent-prod`) and a **key** (such as `mcp/settings.json`).

## Run it locally

Needs Node.js 22.20 or later.

1. Install the dependencies:
   ```bash
   npm install
   ```
2. Create the file with the master key, then replace the sample value in it with a [random key](./docs/USAGE_GUIDE.md#set-the-master-key). The server refuses the sample value.
   ```bash
   cp .dev.vars.example .dev.vars
   ```
3. Create the local database:
   ```bash
   npm run db:migrate:local
   ```
4. Start the server:
   ```bash
   npm run dev
   ```

Open `http://localhost:8787` and log in with the master key. To use the API instead, store a config and read it back:

```bash
export ADMIN_MASTER_KEY="<the key from .dev.vars>"

curl -X PUT http://localhost:8787/v1/configs/demo/settings.json \
  -H "Authorization: Bearer $ADMIN_MASTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "value": { "theme": "dark" } }'

curl "http://localhost:8787/v1/configs/demo/settings.json?raw=true" \
  -H "Authorization: Bearer $ADMIN_MASTER_KEY"
# {"theme":"dark"}
```

The [usage guide](./docs/USAGE_GUIDE.md) continues from here.

## Deploy to Cloudflare

### With Wrangler

1. Install the dependencies and log in:
   ```bash
   npm install
   npx wrangler login
   ```
2. Create the D1 database and the R2 bucket:
   ```bash
   npx wrangler d1 create meowstate-db
   npx wrangler r2 bucket create meowstate-blobs
   ```
3. In [wrangler.jsonc](./wrangler.jsonc), replace `database_id` with the ID that `d1 create` printed.
4. Create the tables:
   ```bash
   npm run db:migrate:remote
   ```
5. Deploy, then set the [master key](./docs/USAGE_GUIDE.md#set-the-master-key):
   ```bash
   npm run deploy
   npx wrangler secret put ADMIN_MASTER_KEY
   ```

To see that it works, open the address that `deploy` printed and log in with the master key. The page then lists your namespaces, none at first.

### With the Deploy button

The **Deploy to Cloudflare** button at the top copies this repository to your Git account and creates the Worker, the database and the bucket. Two steps are left:

1. Set `ADMIN_MASTER_KEY`, if the setup did not ask for it: **Workers & Pages → meowstate → Settings → Variables and Secrets**.
2. Create the tables: run `npm install` and `npm run db:migrate:remote` in a clone of your copy, or paste [migrations/0001_init.sql](./migrations/0001_init.sql) into the console of the D1 database.

## Development

| Command | What it does |
|---|---|
| `npm test` | Server tests, inside the Workers runtime with a local D1 and R2 |
| `npm run typecheck` | Checks the types of the server and the admin page |
| `npm --prefix cli install`, then `npm run test:cli` | CLI tests |

| Folder | Holds |
|---|---|
| `src/` | The Worker |
| `public/` | The admin page: plain HTML, CSS and JavaScript, no build step |
| `cli/` | The `meowstate` command |
| `migrations/` | The D1 schema |

## License

MIT © [phuc4real](https://github.com/phuc4real) — see [LICENSE](./LICENSE).
