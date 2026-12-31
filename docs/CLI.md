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

1. Create a token for one namespace, with the scopes `read` and `write` (see [Create a token](./USAGE_GUIDE.md#create-a-token)). Do not give the CLI `ADMIN_MASTER_KEY`.
2. On the first machine, make an encryption key. Keep a copy outside the synced folder and off this machine: **without the key, nobody can read the backup.** Every other machine that syncs the folder needs a copy of the same file, not a new key.
   ```bash
   meowstate keygen ~/.meowstate/my.key
   ```
3. Tell the CLI where the server is:
   ```bash
   export MEOWSTATE_URL="https://<your-worker>.workers.dev"
   export MEOWSTATE_TOKEN="ms_live_..."
   export MEOWSTATE_NAMESPACE="notes"
   ```
   In PowerShell, write `$env:MEOWSTATE_URL = "..."` and so on.
4. Check the connection. This lists the files that would be sent or fetched, and changes nothing:
   ```bash
   meowstate status ~/notes --key-file ~/.meowstate/my.key
   ```

## Commands

```bash
meowstate status   <folder> --key-file <file>              # what differs; changes nothing
meowstate push     <folder> --key-file <file>              # send local changes
meowstate pull     <folder> --key-file <file>              # get changes from the server
meowstate sync     <folder> --key-file <file>              # both
meowstate versions <folder> <file> --key-file <file>       # versions the server has of a file
meowstate restore  <folder> <file> --to 3 --key-file <file>  # put version 3 back; without --to, the latest
meowstate deleted  <folder> --key-file <file>              # files that were deleted on the server
```

`meowstate help` lists all options. The ones to know:

| Option | Effect |
|---|---|
| `--prefix <prefix>` | Keeps several folders apart in one namespace. Default: `files` |
| `--include`, `--exclude <glob>` | Which files count, on both sides. `*.md` matches only the top folder, `**/*.md` all of them. Both also match names that start with a dot. Can be repeated |
| `--on-conflict keep\|local\|remote` | What to do with a file that changed on both sides |
| `--dry-run` | Shows what would happen |
| `--allow-mass-delete` | Lets a run delete all files, or more than half of them when that is 10 or more |
| `--plain` | Stores the contents unencrypted. Anyone who can write to the namespace can then change your files, so do not use it for a folder whose files a program or an AI agent follows. Without a key and without `--plain`, the CLI stops |
| `--json` | Prints one JSON object, errors included |

## Get a folder back on a new machine

1. [Install](#install) the CLI, and [set up](#set-up) the token and the three variables. Do not make a new key: copy your saved key file to this machine.
2. Fetch everything into an empty folder. If you used `--prefix`, give the same one:
   ```bash
   meowstate pull ~/notes --key-file ~/.meowstate/my.key
   ```
3. If the old machine is lost or stolen, [revoke its token](./USAGE_GUIDE.md#replace-or-revoke-a-token).

## How it behaves

- **Deletions are synced.** The server keeps the earlier versions: `deleted` lists the files and `restore --to <version>` brings one back.
- **Pruning limits what can be restored.** Versions that a [cleanup](./USAGE_GUIDE.md#clean-up-old-versions) removed are gone, also those of deleted files.
- **Restored files win.** The next `push` or `sync` uploads what you restored as a new version, also over changes this machine never got.
- **Local files that are replaced or deleted are kept** in `~/.meowstate/replaced` for 30 days, unencrypted.
- **Conflicts are not merged.** By default a conflict is reported and neither side is touched. `local` sends this side as a new version. `remote` takes the server's. A choice the command cannot carry out, such as `push --on-conflict remote`, leaves the conflict.
- **A mass deletion stops the run**, on either side, unless you add `--allow-mass-delete`. `pull` into an empty folder fetches everything again.
- **Encryption** is AES-256-GCM on this machine. The server still sees file names, sizes and times. With a key, content that is not encrypted, was changed, belongs to another file, or is an old version presented as the latest is refused.
- **Do not roll back encrypted files with the API** (`POST .../rollback`): the CLI refuses the result. Use `restore --to <version>`, then `push`.
- **What encryption cannot show:** someone who controls the server can hide files or changes, and a machine that syncs for the first time cannot tell that everything it gets is old.
- **Sync state** (what each file was at the last sync) is in `~/.meowstate/state`. Losing it is harmless, except that a deletion not synced yet comes back.
- Symbolic links and junctions are reported and not followed, and nothing behind them is synced. A file can be up to 10 MB (`MAX_PAYLOAD_BYTES` on the server).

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
| `1` | An error, or at least one file failed. The other files are still synced |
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

- `action`: `upload`, `delete-remote`, `download`, `delete-local`, `conflict`, `check` (failed before it was clear what to do), `link` (not followed)
- `outcome`: `done`, `planned` (dry run or `status`), `skipped` (a link, or it belongs to the other direction), `unresolved`, `failed`
- `copy`: where a local file that was replaced or deleted is kept

An error that stops the whole run prints `{ "ok": false, "error": "..." }`.

## Development

In `cli/`, after `npm install`: `npm test` (or `npm run test:cli` in the root), `npm run typecheck`, `npm run build`. The tests run the CLI against a small stand-in for the server, `cli/test/server.ts`. Keep it in line with `src/routes/configs.ts`.
