// Holdout (AC7, AC8): schema 6 migration on a copy, and nothing leaves the laptop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { load, tmp, REPO } from './holdout-am-change-media-helpers.js';

const { DatabaseSync } = await import('node:sqlite');
const { openStore } = await load('src/store.js');

const COLS = ['id', 'run_id', 'kind', 'mime', 'file', 'bytes', 'caption', 'agent_id', 'stage', 'at'];

test('AC8 a fresh store is at user_version 6 and has the media table with the agreed columns and a (run_id, at) index', () => {
  const dir = tmp('am-media-fresh-');
  const s = openStore(dir);
  s.close();
  const db = new DatabaseSync(path.join(dir, 'agent-monitor.db'));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
  const cols = db.prepare('PRAGMA table_info(media)').all();
  assert.deepEqual(cols.map((c) => c.name), COLS);
  assert.equal(cols.find((c) => c.name === 'id').pk, 1);
  for (const c of ['run_id', 'kind', 'mime', 'file', 'bytes', 'at']) assert.equal(cols.find((x) => x.name === c).notnull, 1, c);
  const idx = db.prepare("PRAGMA index_list('media')").all();
  assert.ok(idx.some((i) => db.prepare(`PRAGMA index_info('${i.name}')`).all().map((c) => c.name).join() === 'run_id,at'));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('AC8 a copy of a version-5 database (no media table) keeps every row, gains the table and moves to user_version 6', () => {
  const dir = tmp('am-media-v5-');
  const s0 = openStore(dir);
  const a = s0.startRun({ title: 'Old run A' }).run.id;
  const b = s0.startRun({ title: 'Old run B' }).run.id;
  s0.createAgent({ id: 'main:s', runId: a, sessionId: 's', type: 'main' });
  s0.addActivity(a, 'main:s', 'tool', 'Bash', 'x', 'tu1');
  const before = s0.getRun(a);
  s0.close();
  const file = path.join(dir, 'agent-monitor.db');
  const old = new DatabaseSync(file);
  old.exec('DROP TABLE media; PRAGMA user_version = 5');
  const counts = (db) => Object.fromEntries(['runs', 'agents', 'activity', 'run_events', 'node_visits', 'workflow_versions'].map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));
  const want = counts(old);
  old.close();
  const copy = tmp('am-media-v5-copy-');
  fs.copyFileSync(file, path.join(copy, 'agent-monitor.db'));

  for (const d of [dir, copy]) {
    const s1 = openStore(d);
    assert.deepEqual(s1.getRun(a), before, 'the old run is intact');
    assert.ok(s1.getRun(b));
    assert.deepEqual(s1.summary(s1.getRun(a)).media, { count: 0, images: [] });
    s1.close();
    const db = new DatabaseSync(path.join(d, 'agent-monitor.db'));
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
    assert.deepEqual(db.prepare('PRAGMA table_info(media)').all().map((c) => c.name), COLS);
    assert.deepEqual(counts(db), want, 'no row lost or added');
    db.close();
  }
  // A second open does nothing more.
  openStore(copy).close();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(copy, { recursive: true, force: true });
});

test('AC8 a database that already holds media rows is not emptied by reopening', () => {
  const dir = tmp('am-media-keep-');
  const s0 = openStore(dir);
  const a = s0.startRun({ title: 'Has media' }).run.id;
  s0.close();
  const db = new DatabaseSync(path.join(dir, 'agent-monitor.db'));
  db.prepare('INSERT INTO media (id, run_id, kind, mime, file, bytes, caption, agent_id, stage, at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('a'.repeat(32), a, 'image', 'image/png', `${'a'.repeat(32)}.png`, 10, 'kept', null, 'frame', '2026-12-08T00:00:00.000Z');
  db.exec('PRAGMA user_version = 5');
  db.close();
  const s1 = openStore(dir);
  assert.equal(s1.summary(s1.getRun(a)).media.count, 1);
  s1.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('AC7 the media code opens no network connection and adds no dependency; no run or media delete was added', (t) => {
  const code = fs.readFileSync(path.join(REPO, 'src', 'media.js'), 'utf8');
  assert.equal(/node:(http|https|net|dgram|tls|http2)\b|\bfetch\(|XMLHttpRequest|child_process/.test(code), false, 'media.js talks to the network or runs programs');
  const store = fs.readFileSync(path.join(REPO, 'src', 'store.js'), 'utf8');
  assert.equal(/DELETE FROM (runs|media)/i.test(store), false, 'a delete was added');
  const r = spawnSync('git', ['-C', REPO, 'diff', '--name-only', '7593bb5', '--', 'package.json', 'package-lock.json', 'web/package.json', 'web/package-lock.json'], { encoding: 'utf8' });
  if (r.status !== 0) return t.skip('no git history in this copy');
  assert.equal(r.stdout.trim(), '', 'dependencies changed');
});
