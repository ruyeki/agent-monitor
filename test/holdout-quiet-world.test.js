// Verifier test for #2589 (am-account-quiet).
// Holdouts (am-account-quiet): the cool-down through createAccounts (list rows, handleLimit) and accountView.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { accountView } from '../src/accounts/api.js';
import { loadRegistry, saveRegistry } from '../src/accounts/state.js';
import { bw, LEVELS, NOW, HOUR, MIN, R0, msOf, secs } from './holdout-busy-helpers.js';
import { win } from './accounts-helpers.js';

const raise = async (w) => { w.set(LEVELS(20)); await w.tick(); w.set(LEVELS(24)); return w.tick(); }; // lab flagged at the second check

test('lab flagged, then quiet checks: flag holds for 50 minutes, shows quietMin, clears at 60 and shows free', async (t) => {
  const w = bw(t);
  await raise(w);
  const riseAt = w.time.now;
  assert.equal(w.row('lab').inUse.by, 'someone-else');
  assert.ok(!('quietMin' in w.row('lab').inUse), 'rising: no quiet keys');
  assert.equal(w.row('lab').quiet, null);
  for (let m = 10; m <= 50; m += 10) {
    await w.tick();
    const r = w.row('lab');
    assert.equal(r.inUse?.by, 'someone-else', `still flagged at +${m}`);
    assert.equal(r.inUse.quietMin, m);
    assert.equal(msOf(r.inUse.freeAfter), riseAt + 60 * MIN);
    assert.equal(r.quiet, null, 'a flagged account has no quiet line');
  }
  await w.tick();
  const r = w.row('lab');
  assert.equal(r.inUse, null);
  assert.deepEqual(r.quiet, { since: new Date(riseAt).toISOString(), free: true });
});

test('a rise during the cool-down restarts the hour and keeps the episode', async (t) => {
  const w = bw(t);
  await raise(w);
  const sinceBefore = w.row('lab').inUse.since;
  await w.tick(); await w.tick(); await w.tick(); // +30
  w.set(LEVELS(27));
  await w.tick(); // +40: rises again
  const u = w.row('lab').inUse;
  assert.equal(u.by, 'someone-else');
  assert.equal(u.since, sinceBefore);
  assert.equal(u.up, 7);
  assert.ok(!('quietMin' in u));
  for (let i = 0; i < 5; i++) await w.tick(); // 50 min of quiet after the second rise
  assert.equal(w.row('lab').inUse?.by, 'someone-else');
  await w.tick();
  assert.equal(w.row('lab').inUse, null);
});

test('a never-flagged account: quiet since the first reading, free after an hour', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  await w.tick();
  const first = w.time.now;
  assert.deepEqual(w.row('lab').quiet, { since: new Date(first).toISOString(), free: false });
  for (let i = 0; i < 5; i++) await w.tick();
  assert.equal(w.row('lab').quiet.free, false);
  await w.tick();
  assert.deepEqual(w.row('lab').quiet, { since: new Date(first).toISOString(), free: true });
  assert.equal(w.row('lab').inUse, null);
});

test('the live account (ryan) gets no quiet line and no cooling flag', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  await w.tick();
  await w.tick();
  assert.equal(w.row('ryan').quiet, null);
  assert.equal(w.row('ryan').inUse, null);
});

test('the quiet line goes stale: no check for 25 minutes and it disappears', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  await w.tick();
  assert.ok(w.row('lab').quiet);
  w.time.now += 25 * MIN;
  assert.equal(w.row('lab').quiet, null);
});

test('an unusable account (login expired) shows no quiet line and no cooling line', async (t) => {
  const w = bw(t);
  await raise(w);
  await w.tick();
  assert.ok(w.row('lab').inUse.quietMin >= 10);
  const reg = loadRegistry(w.dataDir);
  reg.accounts.lab.refreshExpiresAt = new Date(w.time.now - 1000).toISOString();
  saveRegistry(w.dataDir, reg);
  assert.equal(w.row('lab').inUse, null, 'cooling is hidden');
  assert.equal(w.row('lab').quiet, null);
});

test('cooling still steers auto-switch: when every candidate is cooling, handleLimit switches and says someoneElse', async (t) => {
  const R = secs(NOW + 2 * HOUR);
  const usage = { orders: { reading: { five_hour: win(10, R + 3600), seven_day: null } }, lab: { reading: { five_hour: win(10, R + 7200), seven_day: null } } };
  const w = bw(t, { usage });
  const at = new Date(NOW).toISOString();
  const rise = new Date(w.time.now - 25 * MIN).toISOString();
  const cool = { base: { pct: 24, resetsAt: R0, at: new Date(w.time.now - 5 * MIN).toISOString() }, checkedAt: at, verdict: 'other', since: at, up: 4, lastRiseAt: rise, quietSince: rise };
  w.writeBusy({ orders: cool, lab: cool });
  w.set({ ryan: { pct: 40, rotate: false }, lab: { pct: 10, rotate: true }, orders: { pct: 10, rotate: true } });
  const r = await w.m.handleLimit({ at, resetsAt: new Date(R * 1000).toISOString(), source: 'stopfailure' });
  assert.equal(r.switched, true);
  assert.equal(r.someoneElse, true);
});

test('busy.json carries quietSince and no tokens', async (t) => {
  const w = bw(t);
  await raise(w);
  assert.equal(msOf(w.readBusy().lab.quietSince), w.time.now);
  assert.ok(!/FAKE|sk-ant|accessToken|refreshToken/.test(fs.readFileSync(w.busyFile, 'utf8')));
});

// ---- accountView ----

const base = { name: 'a', email: 'a@x.com', accountUuid: 'uuid-a', active: false, saved: true, reading: null, limit: null, fiveHour: null, sevenDay: null, fiveHourResetsAt: null, sevenDayResetsAt: null, left: 100, limitedUntil: null, available: true, refreshExpiresAt: null };

test('accountView: quiet defaults to null and passes only {since, free}', () => {
  assert.equal(accountView(base).quiet, null);
  const v = accountView({ ...base, quiet: { since: '2026-12-01T10:00:00.000Z', free: true, secret: 'x' } });
  assert.deepEqual(v.quiet, { since: '2026-12-01T10:00:00.000Z', free: true });
});

test('accountView: a rising inUse keeps four keys; a cooling one adds quietMin and freeAfter only', () => {
  const rising = { by: 'someone-else', up: 3, since: 'a', lastRiseAt: 'b' };
  assert.deepEqual(accountView({ ...base, inUse: rising }).inUse, rising);
  assert.deepEqual(accountView({ ...base, inUse: { ...rising, quietMin: 12, freeAfter: 'c', junk: 1 } }).inUse, { ...rising, quietMin: 12, freeAfter: 'c' });
  assert.equal(accountView({ ...base, inUse: { ...rising, quietMin: 0, freeAfter: 'c' } }).inUse.quietMin, 0, 'zero minutes is kept');
});

test('a real manager row feeds the view: cooling shows quietMin, a clear account shows quiet; no tokens or ids', async (t) => {
  const w = bw(t);
  await raise(w);
  await w.tick();
  const v = accountView(w.row('lab'));
  assert.equal(v.inUse.quietMin, 10);
  assert.equal(v.quiet, null);
  assert.equal(accountView(w.row('orders')).quiet?.free, false);
  assert.ok(!/FAKE|sk-ant|uuid-/.test(JSON.stringify(v)));
});
