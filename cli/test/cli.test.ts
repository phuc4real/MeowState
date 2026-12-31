import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
  assert.equal(await readFile(out.items[0].detail.replace('Your version is kept in ', ''), 'utf8'), 'from b');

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
  assert.match(refused.out.error, /Run pull/);
  assert.deepEqual(await a.items('pull'), ['download done x.md']);

  await a.delete('x.md');
  assert.deepEqual(await a.items('push', '--allow-empty'), ['delete-remote done x.md']);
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
  assert.equal((await a.run('restore', 'x.md')).code, 1);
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

test('--plain stores readable content, and errors are JSON too', async () => {
  const a = machine('a');
  await a.write('x.md', 'readable');
  assert.equal((await a.run('push', '--plain')).code, 0);
  assert.equal(server.latest('files/x.md')!.body.toString(), 'readable');
  assert.match((await a.run('push', '--on-conflict', 'maybe')).out.error, /on-conflict/);
});
