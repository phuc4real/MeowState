import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { generateKey } from '../src/encryption.ts';
import { FakeServer, TOKEN } from './server.ts';

const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const KEY = generateKey();
let server: FakeServer;
let base: string;

before(async () => {
  server = new FakeServer();
  await server.start();
});
after(() => server.stop());
beforeEach(async () => {
  server.versions.clear();
  base = await mkdtemp(join(tmpdir(), 'meowstate-'));
});
afterEach(() => rm(base, { recursive: true, force: true }));

/** Runs the CLI as one of two machines, each with its own folder and state. */
function machine(name: string) {
  const dir = join(base, name);
  const stateDir = join(base, `${name}-state`);
  const run = (command: string, ...args: string[]) =>
    new Promise<{ code: number; out: any }>((done) => {
      const argv = [MAIN, command, dir, ...args, '--namespace', 'ns', '--state-dir', stateDir, '--json'];
      const env = { ...process.env, MEOWSTATE_URL: server.url, MEOWSTATE_TOKEN: TOKEN, MEOWSTATE_KEY: KEY };
      execFile(process.execPath, argv, { env }, (err, stdout) => done({ code: Number(err?.code ?? 0), out: JSON.parse(stdout) }));
    });
  return {
    dir,
    stateDir,
    run,
    /** "action outcome path" of each item. */
    items: async (command: string, ...args: string[]) =>
      ((await run(command, ...args)).out.items as { action: string; outcome: string; path: string }[]).map(
        (item) => `${item.action} ${item.outcome} ${item.path}`,
      ),
    write: async (path: string, text: string) => {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    },
    read: (path: string) => readFile(join(dir, path), 'utf8'),
    delete: (path: string) => rm(join(dir, path)),
    has: (path: string) => existsSync(join(dir, path)),
  };
}

test('files go from one machine to another, encrypted, with edits and deletions', async () => {
  const [a, b] = [machine('a'), machine('b')];
  await a.write('one.md', 'one');
  await a.write('lessons/bài học.md', 'two');
  await a.write('empty.md', '');
  assert.deepEqual((await a.items('push')).length, 3);
  assert.deepEqual(await a.items('push'), []);
  assert.ok(!server.latest('files/one.md')!.body.includes('one'));

  await b.run('pull');
  assert.equal(await b.read('lessons/bài học.md'), 'two');
  assert.equal(await b.read('empty.md'), '');

  await b.write('one.md', 'one, edited');
  await b.delete('empty.md');
  assert.deepEqual(await b.items('sync'), ['delete-remote done empty.md', 'upload done one.md']);
  assert.deepEqual(await a.items('sync'), ['delete-local done empty.md', 'download done one.md']);
  assert.equal(await a.read('one.md'), 'one, edited');
  assert.ok(!a.has('empty.md'));

  await a.write('empty.md', 'back');
  assert.deepEqual(await a.items('sync'), ['upload done empty.md']);
});

test('a conflict is reported and nothing is touched', async () => {
  const [a, b] = [machine('a'), machine('b')];
  await a.write('x.md', 'base');
  await a.run('push');
  await b.run('pull');
  await a.write('x.md', 'from a');
  await a.run('push');
  await b.write('x.md', 'from b');

  const { code, out } = await b.run('sync');
  assert.equal(code, 2);
  assert.equal(out.items[0].outcome, 'unresolved');
  assert.equal(await b.read('x.md'), 'from b');
  assert.equal(server.latest('files/x.md')!.version, 2);
});

test('--on-conflict remote keeps a copy of the local file; local wins with a new version', async () => {
  const [a, b] = [machine('a'), machine('b')];
  await a.write('x.md', 'from a');
  await a.run('push');
  await b.write('x.md', 'from b');
  const { code, out } = await b.run('sync', '--on-conflict', 'remote');
  assert.equal(code, 0);
  assert.equal(await b.read('x.md'), 'from a');
  assert.equal(await readFile(out.items[0].copy, 'utf8'), 'from b');

  await a.write('x.md', 'a2');
  await a.run('push');
  await b.write('x.md', 'b2');
  assert.deepEqual(await b.items('push', '--on-conflict', 'local'), ['upload done x.md']);
  await a.run('pull');
  assert.equal(await a.read('x.md'), 'b2');
});

test('the same content on both sides is no conflict', async () => {
  const [a, b] = [machine('a'), machine('b')];
  await a.write('x.md', 'same');
  await b.write('x.md', 'same');
  await a.run('push');
  assert.deepEqual(await b.items('sync'), []);
});

test('an emptied folder does not delete the backup; pull brings it back', async () => {
  const a = machine('a');
  await a.write('x.md', 'x');
  await a.run('push');
  await rm(a.dir, { recursive: true });
  assert.equal((await a.run('push')).code, 1);
  const refused = await a.run('sync');
  assert.equal(refused.code, 1);
  assert.match(refused.out.error, /with pull/);
  assert.deepEqual(await a.items('pull'), ['download done x.md']);

  await a.delete('x.md');
  assert.deepEqual(await a.items('push', '--allow-mass-delete'), ['delete-remote done x.md']);
});

test('push and pull leave the other direction alone; status and --dry-run change nothing', async () => {
  const [a, b] = [machine('a'), machine('b')];
  await a.write('x.md', 'x');
  assert.deepEqual(await a.items('status'), ['upload planned x.md']);
  assert.deepEqual(await a.items('push', '--dry-run'), ['upload planned x.md']);
  assert.equal(server.versions.size, 0);
  await a.run('push');
  await b.write('y.md', 'y');
  assert.deepEqual(await b.items('push'), ['download skipped x.md', 'upload done y.md']);
  assert.deepEqual(await a.items('pull', '--dry-run'), ['download planned y.md']);
  assert.ok(!a.has('y.md'));
});

test('--include and --exclude hold for both sides', async () => {
  const [a, b] = [machine('a'), machine('b')];
  for (const path of ['a.md', 'sub/b.md', 'sub/c.txt', 'drafts/d.md']) await a.write(path, path);
  const filter = ['--include', '**/*.md', '--exclude', 'drafts/**'];
  assert.deepEqual(await a.items('push', ...filter), ['upload done a.md', 'upload done sub/b.md']);
  await a.run('push');
  assert.deepEqual(await b.items('pull', ...filter), ['download done a.md', 'download done sub/b.md']);
});

test('versions and restore', async () => {
  const a = machine('a');
  for (const text of ['v1', 'v2']) {
    await a.write('x.md', text);
    await a.run('push');
  }
  assert.deepEqual((await a.run('versions', 'x.md')).out.versions.map((v: { version: number }) => v.version), [2, 1]);
  await a.write('x.md', 'not pushed');
  const { out } = await a.run('restore', 'x.md', '--to', '1');
  assert.equal(await a.read('x.md'), 'v1');
  assert.equal(await readFile(out.replacedCopy, 'utf8'), 'not pushed');
  assert.deepEqual(await a.items('push'), ['upload done x.md']);
  assert.equal(server.latest('files/x.md')!.version, 3);

  await a.write('other.md', 'keeps the folder from being empty');
  await a.delete('x.md');
  await a.run('push');
  assert.deepEqual((await a.run('deleted')).out.files, [{ path: 'x.md', lastVersion: 3 }]);
  assert.match((await a.run('restore', 'x.md')).out.error, /--to 3/);
  await a.run('restore', 'x.md', '--to', '2');
  assert.equal(await a.read('x.md'), 'v2');
});

test('a hostile server cannot write outside the folder or slip in its own text', async () => {
  const a = machine('a');
  await a.write('own.md', 'own');
  await a.run('push');
  server.put('files/_x2E_x2E/evil.md', Buffer.from('evil'));
  server.put('files/.._x2E/evil.md', Buffer.from('evil'));
  server.put('files/plain.md', Buffer.from('evil'));
  const swapped = server.latest('files/own.md')!;
  server.put('files/swapped.md', swapped.body, 'true', swapped.meta);

  const { code, out } = await a.run('pull');
  assert.equal(code, 1);
  assert.ok(out.items.every((item: { outcome: string }) => item.outcome === 'failed'));
  assert.deepEqual(await readdir(a.dir), ['own.md']);
  assert.deepEqual((await readdir(base)).sort(), ['a', 'a-state']);
});

test('a restored file survives the next sync, also over changes this machine never got', async () => {
  const [a, b] = [machine('a'), machine('b')];
  for (const path of ['x.md', 'y.md', 'z.md']) await a.write(path, 'good');
  await a.run('push');
  await b.run('pull');
  await b.write('x.md', 'bad');
  await b.delete('y.md');
  await b.run('push');

  await a.run('restore', 'x.md', '--to', '1');
  await a.run('restore', 'y.md', '--to', '1');
  assert.deepEqual(await a.items('sync'), ['upload done x.md', 'upload done y.md']);
  await b.run('sync');
  assert.equal(await b.read('x.md'), 'good');
  assert.equal(await b.read('y.md'), 'good');
});

test('a folder that becomes a link is not a deletion, and nothing is written behind it', async () => {
  const [a, b] = [machine('a'), machine('b')];
  await a.write('lessons/x.md', 'x');
  await a.write('top.md', 'top');
  await a.run('push');
  await b.run('pull');

  const outside = join(base, 'outside');
  await rename(join(a.dir, 'lessons'), outside);
  await symlink(outside, join(a.dir, 'lessons'), 'junction');
  assert.deepEqual(await a.items('sync'), ['link skipped lessons']);

  await b.write('lessons/new.md', 'new');
  await b.write('lessons/x.md', 'x2');
  await b.run('push');
  assert.deepEqual(await a.items('sync'), ['link skipped lessons']);
  assert.match((await a.run('restore', 'lessons/new.md')).out.error, /Behind a link/);
  assert.deepEqual(await readdir(outside), ['x.md']);
  assert.equal(await readFile(join(outside, 'x.md'), 'utf8'), 'x');
});

test('a server that went back does not replace the newer local file', async () => {
  const a = machine('a');
  for (const text of ['v1', 'v2']) {
    await a.write('x.md', text);
    await a.run('push');
  }
  server.versions.get('files/x.md')!.pop();
  assert.deepEqual(await a.items('sync'), ['conflict unresolved x.md']);
  assert.equal(await a.read('x.md'), 'v2');
  assert.deepEqual(await a.items('sync', '--on-conflict', 'local'), ['upload done x.md']);
  assert.deepEqual(await a.items('sync'), []);
});

test('old content that is replayed as the latest version is refused', async () => {
  const [a, b] = [machine('a'), machine('b')];
  await a.write('keep.md', 'keep');
  for (const text of ['withdrawn', 'current']) {
    await a.write('x.md', text);
    await a.run('push');
  }
  await b.run('pull');
  server.rollback('files/x.md', 1);
  const { code, out } = await b.run('sync');
  assert.equal(code, 1);
  assert.match(out.items[0].detail, /Cannot be verified/);
  assert.equal(await b.read('x.md'), 'current');

  await b.run('restore', 'x.md', '--to', '2');
  assert.deepEqual(await b.items('sync'), ['upload done x.md']);
  await a.run('sync');
  assert.equal(await a.read('x.md'), 'current');
});

test('deletions on the server: copies are kept, and a mass deletion needs consent', async () => {
  const a = machine('a');
  for (let i = 10; i < 30; i++) await a.write(`${i}.md`, String(i));
  await a.run('push');
  server.delete('files/10.md');
  const one = await a.run('sync');
  assert.equal(await readFile(one.out.items[0].copy, 'utf8'), '10');

  for (let i = 11; i < 22; i++) server.delete(`files/${i}.md`);
  const refused = await a.run('pull');
  assert.match(refused.out.error, /delete 11 files in this folder/);
  assert.ok(a.has('11.md'));
  assert.equal((await a.items('pull', '--allow-mass-delete')).length, 11);

  for (let i = 22; i < 30; i++) server.delete(`files/${i}.md`);
  assert.match((await a.run('sync')).out.error, /delete 8 files/);
});

test('renaming a folder is not a mass deletion', async () => {
  const a = machine('a');
  for (let i = 10; i < 22; i++) await a.write(`old/${i}.md`, String(i));
  await a.run('push');
  await rename(join(a.dir, 'old'), join(a.dir, 'new'));
  const { code, out } = await a.run('sync');
  assert.equal(code, 0);
  assert.equal(out.items.length, 24);
});

test('one bad file does not stop the others', async () => {
  const a = machine('a');
  await a.write('bad.md', 'local');
  await a.write('good.md', 'good');
  server.put('files/bad.md', Buffer.from('not encrypted'));
  server.put(`files/${'_xFF'.repeat(62)}`, Buffer.from('x'));
  const { code, out } = await a.run('sync');
  assert.equal(code, 1);
  assert.deepEqual(out.items.map((item: { action: string; outcome: string }) => `${item.action} ${item.outcome}`), ['check failed', 'upload done']);
  assert.equal(await a.read('bad.md'), 'local');
});

test('a conflict choice that the command cannot carry out leaves the conflict', async () => {
  const [a, b] = [machine('a'), machine('b')];
  await a.write('x.md', 'a');
  await a.run('push');
  await b.write('x.md', 'b');
  for (const [command, choice] of [['push', 'remote'], ['pull', 'local']] as const) {
    const { code, out } = await b.run(command, '--on-conflict', choice);
    assert.equal(code, 2);
    assert.equal(out.items[0].outcome, 'unresolved');
  }
});

test('copies are deleted after 30 days', async () => {
  const a = machine('a');
  await a.write('x.md', 'x');
  await a.run('push');
  await a.write('x.md', 'y');
  await a.run('restore', 'x.md');
  const [id] = await readdir(join(a.stateDir, 'replaced'));
  const copies = join(a.stateDir, 'replaced', id!);
  await mkdir(join(copies, '2020-01-01T00-00-00-000Z'));
  await mkdir(join(copies, 'mine'));
  await a.run('sync');
  const left = await readdir(copies);
  assert.equal(left.length, 2);
  assert.ok(left.includes('mine'));
});

test('file names from the server cannot control the terminal', async () => {
  const a = machine('a');
  server.put('files/_x1B_x5B2Jfake_x0Adone.md', Buffer.from('x'));
  const env = { ...process.env, MEOWSTATE_URL: server.url, MEOWSTATE_TOKEN: TOKEN, MEOWSTATE_KEY: KEY };
  const argv = [MAIN, 'status', a.dir, '--namespace', 'ns', '--state-dir', a.stateDir];
  const text = await new Promise<string>((done) => execFile(process.execPath, argv, { env }, (_, stdout) => done(stdout)));
  assert.equal(text.trimEnd(), 'planned     download       \\u001b[2Jfake\\u000adone.md');
});

test('--plain stores readable content, and errors are JSON too', async () => {
  const a = machine('a');
  await a.write('x.md', 'readable');
  assert.equal((await a.run('push', '--plain')).code, 0);
  assert.equal(server.latest('files/x.md')!.body.toString(), 'readable');
  assert.match((await a.run('push', '--on-conflict', 'maybe')).out.error, /on-conflict/);
});
