import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseKey, type EncryptionKey } from './encryption.ts';
import { CliError, errorMessage } from './errors.ts';
import { assertSafePath } from './paths.ts';
import type { ConflictChoice, SyncCommand } from './sync.ts';

export const USAGE = `Back up and sync a folder with a MeowState server.

Usage:
  meowstate status   <folder>                 Show what differs; changes nothing
  meowstate push     <folder>                 Send local changes
  meowstate pull     <folder>                 Get changes from the server
  meowstate sync     <folder>                 Both
  meowstate versions <folder> <file>          List the versions the server has of a file
  meowstate deleted  <folder>                 List the files that were deleted on the server
  meowstate restore  <folder> <file>          Put a file back (the latest, or --to <version>)
  meowstate keygen   <key file>               Make an encryption key

Connection:
  --url <url>             Server                          (or MEOWSTATE_URL)
  --token-file <file>     File with the API token         (or the token in MEOWSTATE_TOKEN)
  --namespace <name>      Namespace on the server         (or MEOWSTATE_NAMESPACE)
  --prefix <prefix>       Keys start with it              (default: files)

Encryption, one of the two is needed:
  --key-file <file>       File with the key               (or the key in MEOWSTATE_KEY)
  --plain                 Store the contents unencrypted

Files:
  --include <glob>        Only these, e.g. "**/*.md"      (can be repeated)
  --exclude <glob>        Not these                       (can be repeated)
                          Both also match names that start with a dot

Behavior:
  --on-conflict <choice>  keep: report it, touch nothing (default)
                          local: send this side · remote: take the server's
  --allow-mass-delete     Let a run delete all files, or more than half of them (from 10 on)
  --dry-run               Show what would happen
  --state-dir <folder>    Where sync state is kept        (default: ~/.meowstate)
  --json                  Print one JSON object

Exit codes: 0 done · 1 error · 2 conflicts left
`;

export interface Connection {
  url: string;
  token: string;
  namespace: string;
  prefix: string;
  key: EncryptionKey | null;
  root: string;
  stateDir: string;
  include: string[];
  exclude: string[];
}

export type Command =
  | { name: 'help' }
  | { name: 'keygen'; file: string }
  | { name: 'versions'; connection: Connection; file: string }
  | { name: 'deleted'; connection: Connection }
  | { name: 'restore'; connection: Connection; file: string; version: number | undefined }
  | { name: SyncCommand; connection: Connection; onConflict: ConflictChoice; allowMassDelete: boolean; dryRun: boolean };

type Environment = Record<string, string | undefined>;

export function parseCommand(argv: string[], env: Environment): Command {
  const { values, positionals } = parse(argv);
  const [name, ...rest] = positionals;
  if (values.help || name === undefined || name === 'help') return { name: 'help' };

  const operands = (...names: string[]): string[] => {
    if (rest.length !== names.length) {
      throw new CliError(`Usage: meowstate ${name} ${names.map((n) => `<${n}>`).join(' ')} [options]`);
    }
    return rest;
  };

  switch (name) {
    case 'keygen':
      return { name, file: resolve(operands('key file')[0]!) };
    case 'versions':
    case 'restore': {
      const [folder, given] = operands('folder', 'file');
      const file = process.platform === 'win32' ? given!.replaceAll('\\', '/') : given!;
      assertSafePath(file);
      const connection = connect(folder!);
      return name === 'versions' ? { name, connection, file } : { name, connection, file, version: parseVersion(values.to) };
    }
    case 'deleted':
      return { name, connection: connect(operands('folder')[0]!) };
    case 'status':
    case 'push':
    case 'pull':
    case 'sync':
      return {
        name,
        connection: connect(operands('folder')[0]!),
        onConflict: parseConflict(values['on-conflict']),
        allowMassDelete: values['allow-mass-delete'] ?? false,
        dryRun: values['dry-run'] ?? false,
      };
    default:
      throw new CliError(`Unknown command: ${name}. See: meowstate help`);
  }

  function connect(folder: string): Connection {
    const token = values['token-file'] ? readSecret(values['token-file']) : env.MEOWSTATE_TOKEN?.trim();
    if (!token) throw new CliError('No API token. Set MEOWSTATE_TOKEN or give --token-file');
    return {
      url: parseUrl(values.url ?? env.MEOWSTATE_URL),
      token,
      namespace: parseName('--namespace', values.namespace ?? env.MEOWSTATE_NAMESPACE, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
      prefix: parseName('--prefix', values.prefix ?? 'files', /^[a-zA-Z0-9][a-zA-Z0-9_-]*(\/[a-zA-Z0-9_-]+)*$/),
      key: findKey(),
      root: resolve(folder),
      stateDir: resolve(values['state-dir'] ?? join(homedir(), '.meowstate')),
      include: values.include ?? [],
      exclude: values.exclude ?? [],
    };
  }

  function findKey(): EncryptionKey | null {
    if (values.plain) {
      if (values['key-file']) throw new CliError('Give --key-file or --plain, not both');
      return null;
    }
    const text = values['key-file'] ? readSecret(values['key-file']) : env.MEOWSTATE_KEY;
    if (!text) {
      throw new CliError('No encryption key. Give --key-file or set MEOWSTATE_KEY, or use --plain to store without encryption');
    }
    return parseKey(text);
  }
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        url: { type: 'string' },
        'token-file': { type: 'string' },
        namespace: { type: 'string' },
        prefix: { type: 'string' },
        'key-file': { type: 'string' },
        plain: { type: 'boolean' },
        include: { type: 'string', multiple: true },
        exclude: { type: 'string', multiple: true },
        'on-conflict': { type: 'string' },
        'allow-mass-delete': { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        'state-dir': { type: 'string' },
        to: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    throw new CliError(errorMessage(err));
  }
}

function parseUrl(text: string | undefined): string {
  if (!text) throw new CliError('No server. Give --url or set MEOWSTATE_URL');
  if (!URL.canParse(text)) throw new CliError(`Not a URL: ${text}`);
  const url = new URL(text);
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
    throw new CliError('The server URL must start with https:// (http:// only for localhost), or the token could be read on the way');
  }
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

function parseName(option: string, text: string | undefined, pattern: RegExp): string {
  if (!text) throw new CliError(`${option} is missing`);
  if (!pattern.test(text)) throw new CliError(`${option} has characters that are not allowed: ${text}`);
  return text;
}

function parseVersion(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(text)) throw new CliError(`--to must be a version number: ${text}`);
  return Number(text);
}

function parseConflict(text = 'keep'): ConflictChoice {
  if (text === 'keep' || text === 'local' || text === 'remote') return text;
  throw new CliError(`--on-conflict must be keep, local or remote: ${text}`);
}

function readSecret(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch (err) {
    throw new CliError(`Cannot read ${file}: ${errorMessage(err)}`);
  }
}
