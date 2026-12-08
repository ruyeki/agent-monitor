// Media attachments: the store table, the attach service (types, caps, paths) and the schema 5 -> 6 migration.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.js';
import { createMedia } from '../src/media.js';
import { tmp } from './helpers.js';

const pad = (head, n = 64) => Buffer.concat([Buffer.from(head), Buffer.alloc(Math.max(0, n - head.length))]);
const PNG = pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MP4 = pad(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom')]));
const FIXTURES = {
  png: ['image', 'image/png', PNG],
  jpg: ['image', 'image/jpeg', pad([0xff, 0xd8, 0xff, 0xe0])],
  gif: ['image', 'image/gif', pad(Buffer.from('GIF89a'))],
  webp: ['image', 'image/webp', pad(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]))],
  webm: ['video', 'video/webm', Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(8), Buffer.from('webm'), Buffer.alloc(48)])],
  mp4: ['video', 'video/mp4', MP4],
};
const MB = 1024 * 1024;

function setup() {
  const dataDir = tmp();
  const files = tmp('am-media-src');
  const store = openStore(dataDir);
  const { run } = store.startRun({ title: 'Media run' });
  const calls = [];
  const media = createMedia({ store, dataDir, callerOf: (input) => { calls.push(input); return 'agent-1'; } });
  const write = (name, buf) => { const p = path.join(files, name); fs.writeFileSync(p, buf); return p; };
  const attach = (p, extra = {}) => media.attach({ run: run.id, path: p, caption: 'Cap', ...extra });
  const fake = (n, kind, bytes = 1) => store.addMedia({ id: String(n).repeat(32), runId: run.id, kind, mime: 'x/y', file: `${n}`, bytes, caption: `c${n}` });
  return { dataDir, files, store, run, media, write, attach, calls, fake };
}

for (const [ext, [kind, mime, buf]] of Object.entries(FIXTURES)) {
  test(`attach: a ${ext} file is stored as <id>.${ext} with its row`, async (t) => {
    const s = setup();
    t.after(() => s.store.close());
    const r = await s.attach(s.write('shot.dat', buf), { caption: '  Before  ' });
    assert.equal(r.error, undefined);
    const { row } = r;
    assert.match(row.id, /^[a-f0-9]{32}$/);
    assert.equal(row.file, `${row.id}.${ext}`);
    const stored = path.join(s.dataDir, 'media', s.run.id, row.file);
    assert.deepEqual(fs.readFileSync(stored), buf);
    assert.equal(s.media.filePath(s.store.getMedia(row.id)), path.resolve(stored));
    const [m] = s.store.mediaOf(s.run.id);
    assert.deepEqual({ kind: m.kind, mime: m.mime, bytes: m.bytes, caption: m.caption, agentId: m.agentId, stage: m.stage },
      { kind, mime, bytes: buf.length, caption: 'Before', agentId: 'agent-1', stage: 'frame' });
    assert.equal(fs.readdirSync(path.dirname(stored)).some((f) => f.endsWith('.part')), false);
  });
}

test('attach: the stage input wins; the default is the run stage; callerOf gets the same fields', async (t) => {
  const s = setup();
  t.after(() => s.store.close());
  await s.attach(s.write('a.png', PNG), { stage: 'verify' });
  await s.attach(s.write('b.png', PNG));
  assert.deepEqual(s.store.mediaOf(s.run.id).map((r) => r.stage).sort(), ['frame', 'verify']);
  assert.deepEqual(s.calls[0], { run: s.run.id, path: path.join(s.files, 'a.png'), caption: 'Cap', stage: 'verify' });
  assert.deepEqual(Object.keys(s.calls[1]), ['run', 'path', 'caption']);
});

test('attach: a fake extension is refused by its contents (HTML, SVG, text named .png; AVIF brand)', async (t) => {
  const s = setup();
  t.after(() => s.store.close());
  const avif = pad(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypavif')]));
  for (const body of [Buffer.from('<html><script>alert(1)</script></html>'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('hello world'), avif]) {
    assert.match((await s.attach(s.write('x.png', body))).error, /not a PNG, JPEG, WebP, GIF, MP4 or WebM file/);
  }
  assert.equal(s.store.mediaOf(s.run.id).length, 0);
});

test('attach: image over 10 MB and video over 50 MB are refused; exactly 50 MB video is allowed; empty file refused', async (t) => {
  const s = setup();
  t.after(() => s.store.close());
  const big = (name, head, size) => { const p = s.write(name, head); fs.truncateSync(p, size); return p; };
  try {
    assert.match((await s.attach(big('i.png', PNG, 10 * MB + 1))).error, /at most 10 MB/);
    assert.match((await s.attach(big('v.mp4', MP4, 50 * MB + 1))).error, /at most 50 MB/);
    assert.equal((await s.attach(big('ok.mp4', MP4, 50 * MB))).error, undefined);
    assert.match((await s.attach(s.write('empty.png', Buffer.alloc(0)))).error, /is empty/);
  } finally {
    for (const f of fs.readdirSync(s.files)) fs.rmSync(path.join(s.files, f));
  }
});

test('attach: the run total is capped at 300 MB', async (t) => {
  const s = setup();
  t.after(() => s.store.close());
  s.fake(1, 'video', 299 * MB);
  const p = s.write('two.png', PNG);
  fs.truncateSync(p, 2 * MB);
  try {
    assert.match((await s.attach(p)).error, /at most 300 MB per run/);
    assert.equal(s.store.mediaOf(s.run.id).length, 1);
  } finally {
    fs.rmSync(p);
  }
  assert.equal((await s.attach(s.write('small.png', PNG))).error, undefined);
});

test('attach: missing, directory, symlink, relative path, unknown run, bad caption or stage', async (t) => {
  const s = setup();
  t.after(() => s.store.close());
  assert.match((await s.attach(path.join(s.files, 'nope.png'))).error, /There is no file at/);
  assert.match((await s.attach(s.files)).error, /not a regular file/);
  assert.match((await s.attach('shot.png')).error, /full path/);
  assert.match((await s.attach('')).error, /path is required/);
  const p = s.write('b.png', PNG);
  assert.match((await s.media.attach({ run: 'nope', path: p, caption: 'c' })).error, /No run 'nope'/);
  assert.match((await s.attach(p, { caption: '   ' })).error, /caption is required/);
  assert.match((await s.media.attach({ run: s.run.id, path: p })).error, /caption is required/);
  assert.match((await s.attach(p, { caption: 'x'.repeat(501) })).error, /longer than 500/);
  assert.match((await s.attach(p, { stage: 's'.repeat(81) })).error, /longer than 80/);
  assert.equal((await s.attach(p, { caption: 'x'.repeat(500) })).error, undefined);
  const link = path.join(s.files, 'link.png');
  try { fs.symlinkSync(p, link); } catch (e) { return t.skip(`cannot make a symlink here: ${e.code}`); }
  assert.match((await s.attach(link)).error, /is a link/);
});

test('store: mediaOf is newest first; summary.media counts and lists up to 3 newest images', (t) => {
  const s = setup();
  t.after(() => s.store.close());
  assert.deepEqual(s.store.summary(s.store.getRun(s.run.id)).media, { count: 0, images: [] });
  [1, 2, 3, 4].forEach((n) => s.fake(n, 'image'));
  s.fake(5, 'video');
  assert.deepEqual(s.store.mediaOf(s.run.id).map((r) => r.caption), ['c5', 'c4', 'c3', 'c2', 'c1']);
  const m = s.store.summary(s.store.getRun(s.run.id)).media;
  assert.equal(m.count, 5);
  assert.deepEqual(m.images.map((i) => i.caption), ['c4', 'c3', 'c2']);
  assert.deepEqual(s.store.listRuns()[0].media, m);
  assert.deepEqual({ ...s.store.getMedia('2'.repeat(32)) }, { id: '2'.repeat(32), runId: s.run.id, kind: 'image', mime: 'x/y', file: '2', bytes: 1 });
});

test('attach: the change event fires', async (t) => {
  const s = setup();
  t.after(() => s.store.close());
  const seen = [];
  s.store.bus.on('change', (e) => seen.push(e));
  await s.attach(s.write('a.png', PNG));
  assert.deepEqual(seen.filter((e) => e.type === 'media'), [{ type: 'media', runId: s.run.id }]);
});

test('migration: a version-5 database keeps its rows and gains the media table at version 6', (t) => {
  const dir = tmp();
  const first = openStore(dir);
  const { run } = first.startRun({ title: 'Old run' });
  first.close();
  const raw = new DatabaseSync(path.join(dir, 'agent-monitor.db'));
  raw.exec('DROP TABLE media; PRAGMA user_version = 5');
  raw.close();
  const store = openStore(dir);
  t.after(() => store.close());
  assert.equal(store.getRun(run.id).title, 'Old run');
  assert.deepEqual(store.summary(store.getRun(run.id)).media, { count: 0, images: [] });
  store.addMedia({ id: 'a'.repeat(32), runId: run.id, kind: 'image', mime: 'image/png', file: 'a.png', bytes: 1, caption: 'c' });
  assert.equal(store.mediaOf(run.id).length, 1);
  const check = new DatabaseSync(path.join(dir, 'agent-monitor.db'));
  assert.equal(check.prepare('PRAGMA user_version').get().user_version, 6);
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 1);
  check.close();
});

test('attach: a network share or device path is refused before any file is touched', async (t) => {
  const s = setup();
  t.after(() => s.store.close());
  const lstat = t.mock.method(fs, 'lstatSync');
  const open = t.mock.method(fs, 'openSync');
  for (const p of ['\\\\server\\share\\y.png', '//server/x.png', '\\/server/x.png', '\\\\?\\UNC\\server\\s\\y.png', '\\\\.\\pipe\\y']) {
    assert.match((await s.attach(p)).error, /Network shares and device paths are not accepted/);
  }
  assert.equal(lstat.mock.callCount(), 0);
  assert.equal(open.mock.callCount(), 0);
  assert.equal(s.store.mediaOf(s.run.id).length, 0);
});

test('attach: a failed insert leaves no file in the run folder', async (t) => {
  const s = setup();
  t.after(() => s.store.close());
  s.store.addMedia = () => { throw new Error('database is locked'); };
  assert.ok((await s.attach(s.write('a.png', PNG))).error);
  const dir = path.join(s.dataDir, 'media', s.run.id);
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
});

test('attach: a run holds at most 200 files; another run still accepts', async (t) => {
  const s = setup();
  t.after(() => s.store.close());
  for (let i = 0; i < 200; i++) s.fake(i, 'image');
  const p = s.write('a.png', PNG);
  assert.match((await s.attach(p)).error, /already holds 200 files: at most 200 per run/);
  assert.equal(s.store.mediaOf(s.run.id).length, 200);
  const other = s.store.startRun({ title: 'Other' }).run;
  assert.equal((await s.media.attach({ run: other.id, path: p, caption: 'Cap' })).error, undefined);
});
