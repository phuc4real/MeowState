import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decrypt, encrypt, generateKey, parseKey } from '../src/encryption.ts';
import { Folder } from '../src/folder.ts';
import { parseCommand } from '../src/options.ts';
import { assertSafePath, keyToPath, pathToKey } from '../src/paths.ts';
import { decide } from '../src/plan.ts';

const SERVER_KEY = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,255}$/;

test('every file name becomes a key the server accepts, and comes back', () => {
  const paths = [
    'a.md', 'lessons/2026-12-27-when.md', 'project_phase5.md', 'ghi chú/bài học.md', '.hidden', '_x41.md', '_x',
    'a..b', '...', 'versions', 'x/versions/3', '100%.md', "it's (1).md", '😺.md', 'a_x5Fx.md',
  ];
  const keys = paths.map((path) => pathToKey('files', path));
  for (const [i, key] of keys.entries()) {
    assert.match(key, SERVER_KEY);
    assert.ok(!key.includes('..') && !/\/versions(\/|$)/.test(key), key);
    assert.equal(keyToPath('files', key), paths[i]);
  }
  assert.equal(new Set(keys).size, paths.length);
  assert.equal(keys[1], 'files/lessons/2026-12-27-when.md');
});

test('foreign keys are ignored and too long paths refused', () => {
  assert.equal(keyToPath('files', 'Files/a.md'), null);
  assert.equal(keyToPath('files', 'files2/a.md'), null);
  assert.equal(keyToPath('files', 'files/_x61.md'), null);
  assert.equal(keyToPath('files', `files/${'_xFF'.repeat(62)}`), null);
  assert.throws(() => pathToKey('files', 'ú'.repeat(50)), /too long/);
});

test('paths that leave the folder are unsafe', () => {
  for (const path of ['../a', 'a/../../b', '/etc/passwd', 'a\\b', '', 'a//b', './a']) assert.throws(() => assertSafePath(path), path);
});

test('decryption needs the same key and the same file', () => {
  const key = parseKey(generateKey());
  const { body, meta } = encrypt(key, 'ns/files/a.md', Buffer.from('xin chào'));
  assert.equal(decrypt(key, 'ns/files/a.md', body, meta).toString(), 'xin chào');
  assert.throws(() => decrypt(key, 'ns/files/b.md', body, meta), /Cannot be verified/);
  assert.throws(() => decrypt(parseKey(generateKey()), 'ns/files/a.md', body, meta), /another key/);
});

test('--include and --exclude also match names with a dot', () => {
  const folder = new Folder('.', ['**/*.md', '.config/**'], ['drafts/**', '**/.git/**']);
  assert.ok(folder.covers('a.md') && folder.covers('.notes/a.md') && folder.covers('.config/x'));
  assert.ok(!folder.covers('drafts/.secret.md') && !folder.covers('.git/a.md') && !folder.covers('x/.git/.a.md'));
});

test('decide', () => {
  const live = { version: 1, etag: 'e1', deleted: false };
  const newer = { version: 2, etag: 'e2', deleted: false };
  const deleted = { version: 2, etag: 'e2', deleted: true };
  const synced = { version: 1, etag: 'e1', hash: 'h1' };

  assert.equal(decide('h1', live, synced), 'none');
  assert.equal(decide('h2', live, synced), 'upload');
  assert.equal(decide(undefined, live, synced), 'delete-remote');
  assert.equal(decide('h1', newer, synced), 'download');
  assert.equal(decide('h1', deleted, synced), 'delete-local');
  assert.equal(decide('h2', newer, synced), 'compare');
  assert.equal(decide('h2', deleted, synced), 'conflict');
  assert.equal(decide(undefined, newer, synced), 'conflict');
  assert.equal(decide(undefined, deleted, synced), 'settle');
  assert.equal(decide(undefined, undefined, synced), 'forget');
  assert.equal(decide('h1', undefined, undefined), 'upload');
  assert.equal(decide(undefined, live, undefined), 'download');
  assert.equal(decide('h1', live, undefined), 'compare');
  assert.equal(decide('h1', deleted, undefined), 'upload');
  assert.equal(decide(undefined, deleted, undefined), 'settle');

  // Both sides know that it is deleted.
  const gone = { version: 2, etag: 'e2', hash: null };
  assert.equal(decide(undefined, deleted, gone), 'none');
  assert.equal(decide('h1', deleted, gone), 'upload');
  assert.equal(decide(undefined, { version: 3, etag: 'e3', deleted: false }, gone), 'download');

  // A server that was reset or went back must not replace or delete local files.
  const ahead = { version: 3, etag: 'e3', hash: 'h3' };
  assert.equal(decide('h1', undefined, synced), 'upload');
  assert.equal(decide('h3', newer, ahead), 'compare');
  assert.equal(decide('h3', deleted, ahead), 'upload');
  assert.equal(decide(undefined, newer, ahead), 'conflict');
  assert.equal(decide(undefined, live, gone), 'conflict');
});

test('options', () => {
  const env = { MEOWSTATE_URL: 'https://x.dev/', MEOWSTATE_TOKEN: 't', MEOWSTATE_NAMESPACE: 'ns', MEOWSTATE_KEY: generateKey() };
  const command = parseCommand(['push', 'notes', '--url', 'https://y.dev', '--include', '*.md', '--include', '*.txt'], env);
  assert.ok(command.name === 'push');
  assert.equal(command.connection.url, 'https://y.dev');
  assert.deepEqual(command.connection.include, ['*.md', '*.txt']);

  assert.throws(() => parseCommand(['push', 'notes'], { ...env, MEOWSTATE_KEY: undefined }), /No encryption key/);
  assert.throws(() => parseCommand(['push', 'notes', '--url', 'http://y.dev'], env), /https/);
  assert.throws(() => parseCommand(['push'], env), /Usage/);
  assert.throws(() => parseCommand(['push', 'notes', '--token', 't'], env), /--token/);
  assert.throws(() => parseCommand(['pusj', 'notes'], env), /Unknown command/);
});
