// White-hat (am-change-media): disk abuse. (1) When the DB insert fails after the rename, the copied file stays in
// <dataDir>/media/<run>/ with no row: it is never served, never counted against the 300 MB run cap, never cleaned.
// (2) A 3-byte file (FF D8 FF) passes as a JPEG and there is no per-run file-count cap.
// Expected secure behaviour: no file left behind on a failed attach; some bound on files per run.
// Run: node --test --test-concurrency=1 <this file>   (repo located from this file)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(import.meta.dirname, '..');
const { createMedia } = await import(pathToFileURL(path.join(REPO, 'src/media.js')).href);
const { openStore } = await import(pathToFileURL(path.join(REPO, 'src/store.js')).href);
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(56)]);

test('a failed DB insert leaves no stored file behind', async () => {
  const dataDir = tmp('am-wh-');
  const src = tmp('am-wh-src-');
  const file = path.join(src, 'shot.png');
  fs.writeFileSync(file, PNG);
  const run = { id: 'r1', stage: 'implement' };
  const store = {
    getRun: (id) => (id === 'r1' ? run : null), mediaBytes: () => 0, summary: () => ({ active: [] }),
    addMedia: () => { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' }); },
  };
  const media = createMedia({ store, dataDir });
  const r = await media.attach({ run: 'r1', path: file, caption: 'cap' });
  assert.ok(r.error, 'the attach reports a failure');
  const dir = path.join(dataDir, 'media', 'r1');
  const left = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  assert.deepEqual(left, [], `orphan file(s) with no DB row: ${left.join(', ')}`);
});

test('one run cannot fill up with thousands of tiny "JPEG" files', async (t) => {
  const dataDir = tmp('am-wh-');
  const src = tmp('am-wh-src-');
  const store = openStore(dataDir);
  t.after(() => store.close());
  const { run } = store.startRun({ title: 'Count abuse' });
  const media = createMedia({ store, dataDir });
  const tiny = path.join(src, 'x.jpg');
  fs.writeFileSync(tiny, Buffer.from([0xff, 0xd8, 0xff])); // 3 bytes: not a real image
  let accepted = 0;
  for (let i = 0; i < 500; i++) if (!(await media.attach({ run: run.id, path: tiny, caption: `c${i}` })).error) accepted++;
  assert.ok(accepted < 500, `all ${accepted} three-byte files were stored; rows now ${store.mediaOf(run.id).length}`);
});
