// White-hat (am-change-media): attach_media accepts Windows UNC and device-namespace paths, so the monitor
// process itself opens network shares (SMB -> NTLM hash to the remote host, sync call blocks the event loop)
// and connects to named pipes. Expected secure behaviour: refuse these before any file-system call.
// Run: node --test --test-concurrency=1 <this file>   (repo located from this file)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(import.meta.dirname, '..');
const { createMedia } = await import(pathToFileURL(path.join(REPO, 'src/media.js')).href);

const run = { id: 'r1', stage: 'implement' };
const store = { getRun: (id) => (id === 'r1' ? run : null), mediaBytes: () => 0, mediaCount: () => 0, summary: () => ({ active: [] }), addMedia: () => {} };
const dataDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'am-wh-'));

test('UNC and device paths are refused before the monitor touches them', async () => {
  const touched = [];
  const realLstat = fs.lstatSync;
  const realOpen = fs.openSync;
  const isNet = (p) => typeof p === 'string' && /^[\\/]{2}/.test(p);
  // Spy: record network/device paths and fail them, so the test makes no real network call.
  fs.lstatSync = (p, ...r) => { if (isNet(p)) { touched.push(`lstat ${p}`); throw Object.assign(new Error('x'), { code: 'ENOENT' }); } return realLstat(p, ...r); };
  fs.openSync = (p, ...r) => { if (isNet(p)) { touched.push(`open ${p}`); throw Object.assign(new Error('x'), { code: 'ENOENT' }); } return realOpen(p, ...r); };
  try {
    const media = createMedia({ store, dataDir: dataDir() });
    for (const p of ['\\\\attacker.example\\share\\shot.png', '//attacker.example/share/shot.png',
      '\\\\?\\UNC\\attacker.example\\share\\shot.png', '\\\\attacker.example@80\\DavWWWRoot\\shot.png']) {
      const r = await media.attach({ run: 'r1', path: p, caption: 'cap' });
      assert.ok(r.error, `expected a refusal for ${p}`);
    }
  } finally {
    fs.lstatSync = realLstat;
    fs.openSync = realOpen;
  }
  assert.deepEqual(touched, [], `the monitor stat-ed network paths:\n${touched.join('\n')}`);
});

test('a named pipe path is refused without connecting to the pipe server', { skip: process.platform !== 'win32' }, async () => {
  const name = `\\\\.\\pipe\\am-wh-${crypto.randomBytes(6).toString('hex')}`;
  let connections = 0;
  const srv = net.createServer((s) => { connections++; s.on('error', () => {}); s.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])); });
  await new Promise((r) => srv.listen(name, r));
  try {
    const media = createMedia({ store, dataDir: dataDir() });
    const r = await media.attach({ run: 'r1', path: name, caption: 'cap' });
    await new Promise((res) => setTimeout(res, 200));
    assert.ok(r.error, 'expected a refusal');
    assert.equal(connections, 0, `attach connected to ${name} as the monitor's user (refusal was: ${r.error})`);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
