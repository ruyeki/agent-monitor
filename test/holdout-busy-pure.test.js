// Holdouts: the rise rule (src/accounts/busy.js riseOf) and pickBest with someoneElse. Pure functions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { riseOf } from '../src/accounts/busy.js';
import { pickBest } from '../src/accounts/usage.js';
import { NOW, HOUR, secs } from './holdout-busy-helpers.js';

const w = (p, r) => ({ used_percentage: p, resets_at: r });
const R = 1795059600;

test('riseOf: same window is the plain difference; a fall is 0, never negative', () => {
  assert.equal(riseOf(w(10, R), w(13, R)), 3);
  assert.equal(riseOf(w(13, R), w(10, R)), 0);
  assert.equal(riseOf(w(10, R), w(10, R)), 0);
});

test('riseOf: rounds to 2 decimals; a rise of 0.996 rounds up to 1 and 0.99 stays under 1', () => {
  assert.equal(riseOf(w(10, R), w(10.456, R)), 0.46);
  assert.equal(riseOf(w(10, R), w(10.996, R)), 1);
  assert.equal(riseOf(w(10, R), w(10.99, R)), 0.99);
  assert.ok(riseOf(w(10, R), w(10.99, R)) < 1);
});

test('riseOf: null when either reading has no 5-hour window', () => {
  assert.equal(riseOf(null, w(5, R)), null);
  assert.equal(riseOf(w(5, R), null), null);
  assert.equal(riseOf(undefined, undefined), null);
});

test('riseOf: a changed resets_at that shows a lower % is a reset, not a rise', () => {
  assert.equal(riseOf(w(50, R), w(7, R + 18000)), 0);
  assert.equal(riseOf(w(50, R), w(0, R + 18000)), 0);
});

test('riseOf: a changed resets_at that shows use at or above the old % is a new window, a rise from 0', () => {
  assert.equal(riseOf(w(50, R), w(60, R + 18000)), 60);
  assert.equal(riseOf(w(5, R), w(5, R + 18000)), 5, 'equal % in a new window is a rise of that %');
  assert.equal(riseOf(w(2, R), w(9, R + 18000)), 9);
});

test('riseOf: null and missing resets_at count as the same value, but a number against null is a changed window', () => {
  assert.equal(riseOf(w(10, null), w(14, null)), 4);
  assert.equal(riseOf(w(10, undefined), w(14, null)), 4);
  assert.equal(riseOf(w(10, R), w(14, null)), 14, 'a window that lost its reset time counts as a new window');
  assert.equal(riseOf(w(10, null), w(8, R)), 0);
});

// ---- pickBest with someoneElse ----

const acct = (name, pct, extra = {}) => ({ name, saved: true, usage: { reading: { five_hour: w(pct, secs(NOW + 2 * HOUR)), seven_day: null }, limit: null }, ...extra });

test('pickBest: an unflagged account wins over a flagged one with more usage left', () => {
  assert.equal(pickBest([acct('a', 5, { someoneElse: true }), acct('b', 60)], NOW), 'b');
});

test('pickBest: among unflagged accounts the most usage left still wins (ties by name)', () => {
  assert.equal(pickBest([acct('a', 50), acct('b', 20), acct('c', 20, { someoneElse: true })], NOW), 'b');
  assert.equal(pickBest([acct('z', 20), acct('y', 20)], NOW), 'y');
});

test('pickBest: when every available account is flagged, the best flagged one is returned (not null)', () => {
  assert.equal(pickBest([acct('a', 50, { someoneElse: true }), acct('b', 20, { someoneElse: true })], NOW), 'b');
});

test('pickBest: a flagged available account beats a limited unflagged one; exclude and flags combine', () => {
  const limited = acct('a', 10, { usage: { reading: null, limit: { at: new Date(NOW - 1000).toISOString(), resetsAt: secs(NOW + HOUR) } } });
  assert.equal(pickBest([limited, acct('b', 40, { someoneElse: true })], NOW), 'b');
  assert.equal(pickBest([acct('a', 10), acct('b', 40, { someoneElse: true })], NOW, ['a']), 'b');
  assert.equal(pickBest([acct('a', 10, { someoneElse: true })], NOW, ['a']), null);
});

test('pickBest: someoneElse false or absent changes nothing', () => {
  assert.equal(pickBest([acct('a', 50, { someoneElse: false }), acct('b', 20)], NOW), 'b');
  assert.equal(pickBest([acct('a', 20, { someoneElse: false }), acct('b', 50)], NOW), 'a');
});
