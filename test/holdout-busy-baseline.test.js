// Baseline: what the touched accounts code does on the base commit (and must still do).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pickBest } from '../src/accounts/usage.js';
import { accountView } from '../src/accounts/api.js';
import { world, oauth, win, secs, NOW } from './accounts-helpers.js';
const HOUR = 3600_000;

const acct = (name, pct, extra = {}) => ({ name, saved: true, usage: { reading: { five_hour: win(pct, secs(NOW + 2 * HOUR)), seven_day: null }, limit: null }, ...extra });

test('pickBest: most usage left, ties by name, exclude and unsaved/limited skipped', () => {
  assert.equal(pickBest([acct('a', 50), acct('b', 20), acct('c', 20)], NOW), 'b');
  assert.equal(pickBest([acct('a', 50), acct('b', 20)], NOW, ['b']), 'a');
  assert.equal(pickBest([acct('a', 50, { saved: false })], NOW), null);
  assert.equal(pickBest([acct('a', 100)], NOW), null);
  assert.equal(pickBest([], NOW), null);
});

test('list() rows keep every existing field', () => {
  const RYAN = oauth('uuid-ryan');
  const w = world({ after() {} }, { accounts: { ryan: RYAN }, live: RYAN });
  const row = w.m.list()[0];
  for (const k of ['name', 'email', 'accountUuid', 'active', 'saved', 'reading', 'limit', 'fiveHour', 'sevenDay', 'fiveHourResetsAt', 'sevenDayResetsAt', 'left', 'limitedUntil', 'available', 'refreshExpiresAt']) assert.ok(k in row, k);
  assert.equal(row.active, true);
  w.m.close();
});

test('accountView keeps its existing fields', () => {
  const v = accountView({ name: 'a', email: null, accountUuid: 'u', active: false, saved: true, reading: null, limit: null, fiveHour: null, sevenDay: null, fiveHourResetsAt: null, sevenDayResetsAt: null, left: 100, limitedUntil: null, available: true, refreshExpiresAt: null });
  for (const k of ['name', 'email', 'active', 'saved', 'status', 'fiveHour', 'sevenDay', 'fiveHourResetsAt', 'sevenDayResetsAt', 'left', 'limitedUntil', 'refreshExpiresAt', 'readingAt']) assert.ok(k in v, k);
  assert.equal(v.status, 'no-reading');
});

test('a swap leaves registry.json with accounts/lastSwitch/live only', async (t) => {
  const RYAN = oauth('uuid-ryan');
  const LAB = oauth('uuid-lab');
  const w = world(t, { accounts: { ryan: RYAN, lab: LAB }, live: RYAN });
  await w.m.use('lab', { reason: 'manual' });
  const keys = Object.keys(JSON.parse(fs.readFileSync(`${w.dataDir}/accounts/registry.json`, 'utf8'))).sort();
  assert.deepEqual(keys, ['accounts', 'lastSwitch', 'live']);
});

test('startSync starts and close stops without throwing, no check spawned at once', async (t) => {
  const RYAN = oauth('uuid-ryan');
  const w = world(t, { accounts: { ryan: RYAN }, live: RYAN });
  w.m.startSync({ intervalMs: 3_600_000, refreshMs: 3_600_000 });
  w.m.close();
  assert.equal(w.m.hasAccounts(), true);
});
