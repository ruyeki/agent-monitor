// Holdouts: accountView carries checkedAt and inUse; GET /api/accounts shows them after a check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { accountView } from '../src/accounts/api.js';
import { bw, MIN } from './holdout-busy-helpers.js';

const base = { name: 'a', email: 'a@x.com', accountUuid: 'uuid-a', active: false, saved: true, reading: null, limit: null, fiveHour: null, sevenDay: null, fiveHourResetsAt: null, sevenDayResetsAt: null, left: 100, limitedUntil: null, available: true, refreshExpiresAt: null };

test('accountView: checkedAt and inUse default to null', () => {
  const v = accountView(base);
  assert.equal(v.checkedAt, null);
  assert.equal(v.inUse, null);
});

test('accountView: checkedAt and inUse pass through', () => {
  const inUse = { by: 'someone-else', up: 3, since: '2026-11-18T11:20:00.000Z', lastRiseAt: '2026-11-18T11:40:00.000Z' };
  const v = accountView({ ...base, checkedAt: '2026-11-18T11:41:00.000Z', inUse });
  assert.equal(v.checkedAt, '2026-11-18T11:41:00.000Z');
  assert.deepEqual(v.inUse, inUse);
});

test('manager rows feed the view: the verdict shows as inUse, with no token or id fields', async (t) => {
  const w = bw(t);
  w.set({ ryan: 10, lab: 20, orders: 5 });
  await w.tick();
  w.set({ ryan: 10, lab: 24, orders: 5 });
  await w.tick();
  const v = accountView(w.row('lab'));
  assert.equal(v.inUse.by, 'someone-else');
  assert.equal(v.inUse.up, 4);
  assert.ok(Object.keys(v.inUse).every((k) => ['by', 'up', 'since', 'lastRiseAt'].includes(k)), Object.keys(v.inUse).join());
  assert.ok(!/FAKE|sk-ant|uuid-/.test(JSON.stringify(v)), 'no tokens or ids in the view');
  assert.equal(accountView(w.row('orders')).inUse, null);
  assert.ok(Date.parse(accountView(w.row('orders')).checkedAt) > 0);
});
