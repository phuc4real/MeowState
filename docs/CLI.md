# MeowState CLI

`meowstate` backs up a folder to a MeowState server and syncs it between machines. It works with any folder and has no config file: everything comes from arguments and environment variables, so another program can run it.

## Install

Needs Node.js 22.20 or later. From the root of this repository:

```bash
cd cli
npm install
npm run build
npm install -g .
```

The global command links to this folder, so keep it. Without the last step, run `node <repository>/cli/dist/main.js`.

## Set up

1. Mint a token for one namespace, with the scopes `read` and `write` (see the [usage guide](./USAGE_GUIDE.md)). Do not give the CLI `ADMIN_MASTER_KEY`.
2. Make an encryption key. Keep a copy outside the synced folder and off this machine: **without the key, nobody can read the backup.** Every machine that syncs the folder needs the same key.
   ```bash
   meowstate keygen ~/.meowstate/my.key
   ```
3. Tell the CLI where the server is:
   ```powershell
   $env:MEOWSTATE_URL = "https://<your-worker>.workers.dev"
   $env:MEOWSTATE_TOKEN = "ms_live_..."
   $env:MEOWSTATE_NAMESPACE = "notes"
   ```

## Commands

```bash
meowstate status   <folder> --key-file <file>              # what differs; changes nothing
meowstate push     <folder> --key-file <file>              # send local changes
meowstate pull     <folder> --key-file <file>              # get changes from the server
meowstate sync     <folder> --key-file <file>              # both
meowstate versions <folder> <file> --key-file <file>       # versions the server has of a file
meowstate restore  <folder> <file> --to 3 --key-file <file>  # put version 3 back; without --to, the latest
```

`meowstate help` lists all options. The ones to know:

| Option | Effect |
|---|---|
| `--prefix <prefix>` | Keeps several folders apart in one namespace. Default: `files` |
| `--include`, `--exclude <glob>` | Which files count, on both sides. `*.md` matches only the top folder, `**/*.md` all of them. Can be repeated |
| `--on-conflict keep\|local\|remote` | What to do with a file that changed on both sides |
| `--dry-run` | Shows what would happen |
| `--plain` | Stores the contents unencrypted. Without a key and without `--plain`, the CLI stops |
| `--json` | Prints one JSON object, errors included |

## How it behaves

- **Deletions are synced.** The server keeps the earlier versions, so `restore --to <version>` brings a deleted file back.
- **Conflicts are not merged.** By default a conflict is reported and neither side is touched. `local` sends this side as a new version. `remote` takes the server's and keeps yours in `~/.meowstate/replaced`.
- **An empty folder deletes nothing.** `push` and `sync` stop when all files are gone, unless you add `--allow-empty`. `pull` fetches everything again.
- **Encryption** is AES-256-GCM on this machine. The server still sees file names, sizes and times. With a key, content that is not encrypted, was changed, or belongs to another file is refused.
- **Sync state** (what each file was at the last sync) is in `~/.meowstate/state`. Losing it is harmless, except that a deletion not synced yet comes back.
- Symbolic links are left out. A file can be up to 10 MB (`MAX_PAYLOAD_BYTES` on the server).

## Run it from another program

Give the secrets as environment variables or files. There is no option for the token or the key itself, because other programs can read a command line.

| Variable | Instead of |
|---|---|
| `MEOWSTATE_URL` | `--url` |
| `MEOWSTATE_NAMESPACE` | `--namespace` |
| `MEOWSTATE_TOKEN` | `--token-file` |
| `MEOWSTATE_KEY` | `--key-file` |

An option wins over its variable. Run one command per folder at a time.

| Exit code | Meaning |
|---|---|
| `0` | Done |
| `1` | An error, or at least one file failed |
| `2` | Conflicts are left |

`status`, `push`, `pull` and `sync` with `--json` print only the files that differ:

```json
{
  "ok": false,
  "command": "sync",
  "items": [
    { "path": "a.md", "action": "upload", "outcome": "done" },
    { "path": "b.md", "action": "conflict", "outcome": "unresolved", "detail": "Changed here and on the server" }
  ]
}
```

- `action`: `upload`, `delete-remote`, `download`, `delete-local`, `conflict`
- `outcome`: `done`, `planned` (dry run or `status`), `skipped` (belongs to the other direction), `unresolved`, `failed`

An error that stops the whole run prints `{ "ok": false, "error": "..." }`.

## Development

In `cli/`: `npm test`, `npm run typecheck`, `npm run build`. The tests run the CLI against a small stand-in for the server, `cli/test/server.ts`. Keep it in line with `src/routes/configs.ts`.
