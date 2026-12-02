// Verifier test for #2589 (am-account-quiet).
// Baseline (am-account-quiet): what must not change. Passes on the base commit and after the change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { judge, inUseOf, riseOf } from '../src/accounts/busy.js';
import { accountView } from '../src/accounts/api.js';
import { bw, LEVELS, MIN } from './holdout-busy-helpers.js';

const T = Date.parse('2026-12-01T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const R = Math.floor((T + 4 * 3600_000) / 1000);
const w = (pct, reset = R) => ({ used_percentage: pct, resets_at: reset });

test('a rise flags: other, up, since = previous base time, lastRiseAt = check time', () => {
  const prev = { base: { pct: 10, resetsAt: R, at: iso(T) }, checkedAt: iso(T), verdict: null, since: null, up: null, lastRiseAt: null };
  const e = judge(prev, w(14), T + 10 * MIN, () => false);
  assert.equal(e.verdict, 'other');
  assert.equal(e.up, 4);
  assert.equal(e.since, iso(T));
  assert.equal(e.lastRiseAt, iso(T + 10 * MIN));
});

test('an explained rise is maybe-own', () => {
  const prev = { base: { pct: 10, resetsAt: R, at: iso(T) } };
  assert.equal(judge(prev, w(12), T + 10 * MIN, () => true).verdict, 'maybe-own');
});

test('a rise under 1 point is noise', () => {
  const prev = { base: { pct: 10, resetsAt: R, at: iso(T) } };
  assert.equal(judge(prev, w(10.5), T + 10 * MIN, () => false).verdict, null);
  assert.equal(riseOf(w(10), w(10.5)), 0.5);
});

test('no window keeps the old entry and base', () => {
  const prev = { base: { pct: 10, resetsAt: R, at: iso(T) }, verdict: 'other', since: iso(T), up: 3, lastRiseAt: iso(T) };
  const e = judge(prev, null, T + 10 * MIN, () => false);
  assert.equal(e.verdict, 'other');
  assert.deepEqual(e.base, prev.base);
});

test('inUseOf of a rising flag: four keys, whole points, at least 1', () => {
  assert.deepEqual(inUseOf({ verdict: 'maybe-own', up: 0.3, since: 's', lastRiseAt: 'l' }), { by: 'maybe-you', up: 1, since: 's', lastRiseAt: 'l' });
  assert.equal(inUseOf({ verdict: null }), null);
});

test('a flagged account shows as in use right after the rise; the live account has no flag', async (t) => {
  const x = bw(t);
  x.set(LEVELS(20)); await x.tick();
  x.set(LEVELS(24)); await x.tick();
  assert.equal(x.row('lab').inUse.by, 'someone-else');
  assert.equal(x.row('ryan').inUse, null);
  assert.equal(accountView(x.row('lab')).inUse.up, 4);
});
