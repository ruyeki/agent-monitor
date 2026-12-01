// Holdouts: live-history.json (written under the lock where reg.live is set) and registry.json shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadRegistry, saveRegistry } from '../src/accounts/state.js';
import { credsText } from './accounts-helpers.js';
import { bw, oauth, NOW, DAY, HOUR, MIN } from './holdout-busy-helpers.js';

const iso = (ms) => new Date(ms).toISOString();
const setLive = (w, uuid, at) => { const reg = loadRegistry(w.dataDir); reg.live = { accountUuid: uuid, oauthAccount: null, organizationUuid: null, at }; saveRegistry(w.dataDir, reg); };

test('history: a swap seeds the file with the previous live account, then adds the new one', async (t) => {
  const w = bw(t);
  setLive(w, 'uuid-ryan', iso(NOW - DAY));
  await w.m.use('lab', { reason: 'manual' });
  const h = w.readHistory();
  assert.deepEqual(h.map((e) => e.accountUuid), ['uuid-ryan', 'uuid-lab']);
  assert.equal(h[0].at, iso(NOW - DAY));
  assert.ok(Date.parse(h[1].at) >= NOW);
});

test('history: with no previous reg.live there is nothing to seed', async (t) => {
  const w = bw(t);
  await w.m.use('lab', { reason: 'manual' });
  assert.deepEqual(w.readHistory().map((e) => e.accountUuid), ['uuid-lab']);
});

test('history: nothing is added when the account equals the last entry', async (t) => {
  const w = bw(t);
  w.history([{ accountUuid: 'uuid-lab', at: iso(NOW - DAY) }]);
  await w.m.use('lab', { reason: 'manual' });
  assert.deepEqual(w.readHistory(), [{ accountUuid: 'uuid-lab', at: iso(NOW - DAY) }]);
});

test('history: swapping back and forth records each change', async (t) => {
  const w = bw(t);
  await w.m.use('lab', { reason: 'manual' });
  await w.m.use('ryan', { reason: 'manual' });
  await w.m.use('lab', { reason: 'manual' });
  assert.deepEqual(w.readHistory().map((e) => e.accountUuid), ['uuid-lab', 'uuid-ryan', 'uuid-lab']);
});

test('history: a manual /login (sync-back) adds the new account once, and a later renewal of it adds nothing', async (t) => {
  const w = bw(t);
  await w.m.use('lab', { reason: 'manual' });
  const login = (tag) => oauth('uuid-orders', { accessToken: `sk-ant-oat01-FAKE-orders-${tag}`, refreshToken: `sk-ant-ort01-FAKE-orders-${tag}` });
  fs.writeFileSync(w.file, credsText(login('manual')));
  await w.m.syncBack();
  assert.deepEqual(w.readHistory().map((e) => e.accountUuid), ['uuid-lab', 'uuid-orders']);
  fs.writeFileSync(w.file, credsText(login('renew')));
  await w.m.syncBack();
  assert.deepEqual(w.readHistory().map((e) => e.accountUuid), ['uuid-lab', 'uuid-orders']);
});

test('history prune: entries older than 7 days are dropped except the newest one older than the cutoff', async (t) => {
  const w = bw(t);
  const old = [10 * DAY, 9 * DAY, 8 * DAY, 2 * DAY, DAY].map((d, i) => ({ accountUuid: `u${i + 1}`, at: iso(NOW - d) }));
  w.history(old);
  await w.m.use('orders', { reason: 'manual' });
  const h = w.readHistory();
  assert.deepEqual(h.slice(0, 3).map((e) => e.at), [iso(NOW - 8 * DAY), iso(NOW - 2 * DAY), iso(NOW - DAY)]);
  assert.equal(h.length, 4);
  assert.equal(h[3].accountUuid, 'uuid-orders');
});

test('history prune: at most 50 entries, the newest are kept', async (t) => {
  const w = bw(t);
  w.history(Array.from({ length: 60 }, (_, i) => ({ accountUuid: `u${i}`, at: iso(NOW - (60 - i) * HOUR) })));
  await w.m.use('orders', { reason: 'manual' });
  const h = w.readHistory();
  assert.equal(h.length, 50);
  assert.equal(h[0].accountUuid, 'u11');
  assert.equal(h[49].accountUuid, 'uuid-orders');
});

test('registry.json keeps its shape (no new top-level keys) after a swap', async (t) => {
  const w = bw(t);
  await w.m.use('lab', { reason: 'manual' });
  const keys = Object.keys(JSON.parse(fs.readFileSync(`${w.dataDir}/accounts/registry.json`, 'utf8')));
  for (const k of keys) assert.ok(['accounts', 'lastSwitch', 'live'].includes(k), k);
});

test('a background check never writes the history', async (t) => {
  const w = bw(t);
  w.set({ ryan: 10, lab: 20, orders: 5 });
  await w.tick(10 * MIN);
  assert.equal(fs.existsSync(w.historyFile), false);
});
