#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { generateKey, parseKey } from './encryption.ts';
import { CliError, errorMessage, hasCode } from './errors.ts';
import { Folder } from './folder.ts';
import { parseCommand, USAGE, type Command, type Connection } from './options.ts';
import { Remote } from './remote.ts';
import { SyncState } from './state.ts';
import { restoreFile, runSync } from './sync.ts';

interface Report {
  exitCode: number;
  /** What --json prints. */
  data: object;
  text: string;
}

async function run(command: Command): Promise<Report> {
  switch (command.name) {
    case 'help':
      return { exitCode: 0, data: { usage: USAGE }, text: USAGE.trimEnd() };

    case 'keygen': {
      const key = generateKey();
      await mkdir(dirname(command.file), { recursive: true });
      try {
        await writeFile(command.file, `${key}\n`, { flag: 'wx', mode: 0o600 });
      } catch (err) {
        if (hasCode(err, 'EEXIST')) throw new CliError(`${command.file} exists already; it was left as it is`);
        throw err;
      }
      return {
        exitCode: 0,
        data: { file: command.file, keyId: parseKey(key).id },
        text: `Key written to ${command.file}\nKeep a copy somewhere else: without it, nobody can read the backup.`,
      };
    }

    case 'versions': {
      const versions = await new Remote(command.connection).versions(command.file);
      if (versions.length === 0) throw new CliError(`The server has no file ${command.file}`);
      return {
        exitCode: 0,
        data: { path: command.file, versions },
        text: versions
          .map((v) => `v${v.version}  ${printable(v.createdAt)}  ${printable(v.operation)}  ${v.sizeBytes} B`)
          .join('\n'),
      };
    }

    case 'deleted': {
      const { folder, remote } = await open(command.connection);
      const files = [...(await remote.list())]
        .filter(([path, file]) => file.deleted && folder.covers(path))
        .map(([path, file]) => ({ path, lastVersion: file.version - 1 }));
      return {
        exitCode: 0,
        data: { files },
        text: files.map((file) => `${printable(file.path)}  (restore --to ${file.lastVersion})`).join('\n') || 'No deleted files',
      };
    }

    case 'restore': {
      const { copy } = await restoreFile(await open(command.connection), command.file, command.version);
      return {
        exitCode: 0,
        data: { path: command.file, version: command.version ?? null, replacedCopy: copy ?? null },
        text: `Restored ${command.file}${copy ? `\nThe file it replaced is kept in ${copy}` : ''}`,
      };
    }

    default: {
      const { name, connection, onConflict, allowMassDelete, dryRun } = command;
      const items = await runSync({ command: name, ...(await open(connection)), onConflict, allowMassDelete, dryRun });
      const has = (outcome: string) => items.some((item) => item.outcome === outcome);
      const lines = items.map(
        (item) => `${item.outcome.padEnd(10)}  ${item.action.padEnd(13)}  ${printable(item.path)}${item.detail ? `  (${printable(item.detail)})` : ''}`,
      );
      if (items.some((item) => item.copy)) {
        lines.push(`Replaced and deleted local files are kept for 30 days in ${join(connection.stateDir, 'replaced')}`);
      }
      return {
        exitCode: has('failed') ? 1 : has('unresolved') ? 2 : 0,
        data: { command: name, items },
        text: lines.length > 0 ? lines.join('\n') : 'Nothing to do',
      };
    }
  }
}

/** File names and messages can come from the server: they must not control the terminal or fake a line. */
function printable(text: string): string {
  return text.replace(
    /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

async function open(connection: Connection) {
  return {
    folder: new Folder(connection.root, connection.include, connection.exclude),
    remote: new Remote(connection),
    state: await SyncState.load(connection.stateDir, connection),
  };
}

const argv = process.argv.slice(2);
const json = argv.includes('--json');
try {
  const { exitCode, data, text } = await run(parseCommand(argv, process.env));
  console.log(json ? JSON.stringify({ ok: exitCode === 0, ...data }) : text);
  process.exitCode = exitCode;
} catch (err) {
  const message = errorMessage(err);
  if (json) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(err instanceof CliError ? `Error: ${printable(message)}` : err);
  process.exitCode = 1;
}
