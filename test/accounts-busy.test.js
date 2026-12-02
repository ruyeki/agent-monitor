// The "someone else is using it" rule (src/accounts/busy.js) and pickBest's preference: pure functions, no I/O.
import test from 'node:test';
import assert from 'node:assert/strict';
import { riseOf, judge, inUseOf, quietOf, accountsSince, pruneHistory, addLive, RISE_MIN, QUIET_MS } from '../src/accounts/busy.js';
import { pickBest } from '../src/accounts/usage.js';
import { NOW, DAY, win, secs } from './accounts-helpers.js';

const R = secs(NOW + 2 * 3600_000);
const R2 = R + 5 * 3600; // the next 5-hour window
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const base = (pct, resetsAt, at) => ({ pct, resetsAt, at: iso(at) });
const never = () => { throw new Error('maybeOwn must not be asked'); };

test('riseOf: same window is the difference (never negative); a reset that fell is 0; a new window counts from 0', () => {
  assert.equal(riseOf(win(10, R), win(13.5, R)), 3.5);
  assert.equal(riseOf(win(13, R), win(10, R)), 0, 'a fall in the same window is not a rise');
  assert.equal(riseOf(win(40, R), win(5, R2)), 0, 'the window reset: not a rise');
  assert.equal(riseOf(win(5, R), win(12, R2)), 12, 'a new window that shows use is a rise from 0');
  assert.equal(riseOf(win(5, R), win(5, R2)), 5, 'a new window at the same % still counts from 0');
  assert.equal(riseOf({ used_percentage: 3 }, win(5, null)), 2, 'missing and null resets_at are the same window');
});

test('riseOf: under 1 point does not count; 6.1 -> 7.1 is exactly 1 after rounding; null when a window is missing', () => {
  assert.equal(riseOf(win(10, R), win(10.99, R)), 0.99);
  assert.ok(riseOf(win(10, R), win(10.99, R)) < RISE_MIN);
  assert.equal(riseOf(win(6.1, R), win(7.1, R)), 1, '7.1 - 6.1 is 0.9999999999999991 in floating point');
  assert.ok(riseOf(win(6.1, R), win(7.1, R)) >= RISE_MIN);
  assert.equal(riseOf(null, win(5, R)), null);
  assert.equal(riseOf(win(5, R), null), null);
  assert.equal(riseOf(win(5, R), { used_percentage: 'x', resets_at: R }), null);
});

test('judge: the first reading only stores the base; no 5-hour window only stamps checkedAt', () => {
  const t1 = NOW;
  assert.deepEqual(judge(undefined, win(12, R), t1, never), { base: base(12, R, t1), checkedAt: iso(t1), verdict: null, since: null, up: null, lastRiseAt: null, quietSince: iso(t1) });
  const flagged = { base: base(12, R, NOW - 10 * MIN), checkedAt: iso(NOW - 10 * MIN), verdict: 'other', since: iso(NOW - 20 * MIN), up: 3, lastRiseAt: iso(NOW - 10 * MIN) };
  assert.deepEqual(judge(flagged, null, t1, never), { ...flagged, checkedAt: iso(t1) });
  assert.deepEqual(judge(undefined, null, t1, never), { base: null, checkedAt: iso(t1), verdict: null, since: null, up: null, lastRiseAt: null });
});

test('judge: a rise nobody explains is other; one Ryan could explain is maybe-own; maybeOwn gets t0 = the base time', () => {
  const t0 = NOW - 10 * MIN;
  const prev = { base: base(10, R, t0), checkedAt: iso(t0), verdict: null, since: null, up: null, lastRiseAt: null };
  let asked;
  const other = judge(prev, win(14, R), NOW, (t) => { asked = t; return false; });
  assert.equal(asked, t0);
  assert.deepEqual(other, { base: base(14, R, NOW), checkedAt: iso(NOW), verdict: 'other', since: iso(t0), up: 4, lastRiseAt: iso(NOW), quietSince: iso(NOW) });
  assert.equal(judge(prev, win(14, R), NOW, () => true).verdict, 'maybe-own');
  assert.equal(judge(prev, win(10.5, R), NOW, never).verdict, null, 'under 1 point: no flag');
});

test('judge: a streak keeps since and adds up; other sticks through the cool-down; maybe-own turns other', () => {
  const t0 = NOW - 20 * MIN;
  const t1 = NOW - 10 * MIN;
  const first = judge({ base: base(10, R, t0) }, win(13, R), t1, () => false);
  const second = judge(first, win(15.5, R), NOW, never); // already other: Ryan's use is not even asked about
  assert.deepEqual(second, { base: base(15.5, R, NOW), checkedAt: iso(NOW), verdict: 'other', since: iso(t0), up: 5.5, lastRiseAt: iso(NOW), quietSince: iso(NOW) });
  const quiet = judge(second, win(15.9, R), NOW + 10 * MIN, never); // quiet under 60 min: cooling keeps the flag
  assert.deepEqual(quiet, { ...second, base: base(15.9, R, NOW + 10 * MIN), checkedAt: iso(NOW + 10 * MIN) });
  assert.equal(judge(quiet, win(15.9, R), NOW + QUIET_MS, never).verdict, null, '60 min after the last rise: free');

  const own = judge({ base: base(10, R, t0) }, win(12, R), t1, () => true);
  assert.equal(own.verdict, 'maybe-own');
  const then = judge(own, win(14, R), NOW, () => false);
  assert.deepEqual([then.verdict, then.since, then.up], ['other', iso(t0), 4]);
  assert.equal(judge(own, win(14, R), NOW, () => true).verdict, 'maybe-own');
});

test('judge: a window reset between checks is no rise (the flag cools, it is not cleared); a new window with use is a rise', () => {
  const t0 = NOW - 10 * MIN;
  const flagged = { base: base(60, R, t0), verdict: 'other', since: iso(t0 - 10 * MIN), up: 5, lastRiseAt: iso(t0), quietSince: iso(t0) };
  assert.equal(judge(flagged, win(2, R2), NOW, never).verdict, 'other');
  const r = judge({ base: base(60, R, t0) }, win(70, R2), NOW, () => false);
  assert.deepEqual([r.verdict, r.up], ['other', 70]);
});

test('inUseOf: verdicts become by; up is whole points and at least 1', () => {
  assert.equal(inUseOf(undefined), null);
  assert.equal(inUseOf({ verdict: null, up: null }), null);
  assert.deepEqual(inUseOf({ verdict: 'other', up: 3.4, since: 'a', lastRiseAt: 'b' }), { by: 'someone-else', up: 3, since: 'a', lastRiseAt: 'b' });
  assert.deepEqual(inUseOf({ verdict: 'maybe-own', up: 1, since: 'a', lastRiseAt: 'b' }), { by: 'maybe-you', up: 1, since: 'a', lastRiseAt: 'b' });
  assert.equal(inUseOf({ verdict: 'other', up: 0.6 }).up, 1);
  assert.equal(inUseOf({ verdict: 'other', up: 'junk' }).up, 1);
});

// ---- quiet cool-down ----
const T0 = NOW;
const rose = () => judge({ base: base(10, R, T0 - 10 * MIN) }, win(14, R), T0, () => false); // a rise at T0
const cool = (e, n, pct = 14) => { for (let i = 1; i <= n; i++) e = judge(e, win(pct, R), T0 + i * 10 * MIN, never); return e; };

test('judge: a rise starts the quiet clock; quiet under 60 min keeps verdict, since, up and lastRiseAt', () => {
  const e = rose();
  assert.equal(e.quietSince, iso(T0));
  const c = cool(e, 5);
  assert.deepEqual([c.verdict, c.since, c.up, c.lastRiseAt, c.quietSince], ['other', e.since, 4, iso(T0), iso(T0)]);
  assert.deepEqual(inUseOf(c), { by: 'someone-else', up: 4, since: e.since, lastRiseAt: iso(T0), quietMin: 50, freeAfter: iso(T0 + QUIET_MS) });
  assert.equal(quietOf(c, T0 + 50 * MIN), null, 'flagged: no quiet line');
});

test('judge: 60 minutes of quiet clears the flag; quietOf then says free', () => {
  const c = cool(rose(), 6);
  assert.equal(c.verdict, null);
  assert.equal(inUseOf(c), null);
  assert.deepEqual(quietOf(c, T0 + QUIET_MS), { since: iso(T0), free: true });
});

test('judge: a window reset during the cool-down does not restart it', () => {
  const e = cool(rose(), 2);
  const r = judge(e, win(1, R2), T0 + 30 * MIN, never);
  assert.deepEqual([r.verdict, r.quietSince], ['other', iso(T0)]);
  assert.equal(judge(r, win(1, R2), T0 + QUIET_MS, never).verdict, null);
});

test('judge: a check with no reading neither restarts nor advances the quiet clock', () => {
  const e = cool(rose(), 2);
  const n = judge(e, null, T0 + 3 * 10 * MIN, never);
  assert.deepEqual(n, { ...e, checkedAt: iso(T0 + 30 * MIN) });
  assert.equal(judge(n, win(14, R), T0 + 50 * MIN, never).verdict, 'other', 'the clock still runs from the rise');
  assert.equal(inUseOf(n).quietMin, 20, 'measured to the last good check');
});

test('judge: a new rise during the cool-down restarts it as one episode', () => {
  const e = cool(rose(), 3);
  const r = judge(e, win(16, R), T0 + 40 * MIN, never);
  assert.deepEqual([r.verdict, r.since, r.up, r.quietSince, r.lastRiseAt], ['other', e.since, 6, iso(T0 + 40 * MIN), iso(T0 + 40 * MIN)]);
  assert.equal(inUseOf(r).quietMin, undefined, 'rising again: the plain shape');
});

test('quietOf: never rising shows "no change" until 60 min of checks, then free; flagged-free uses the last rise', () => {
  let e = judge(undefined, win(10, R), T0, never);
  assert.deepEqual(quietOf(e, T0), { since: iso(T0), free: false });
  e = judge(e, win(10, R), T0 + 50 * MIN, never);
  assert.deepEqual(quietOf(e, T0 + 50 * MIN), { since: iso(T0), free: false });
  e = judge(e, win(10, R), T0 + QUIET_MS, never);
  assert.deepEqual(quietOf(e, T0 + QUIET_MS), { since: iso(T0), free: true });
});

test('quietOf: stale (over 20 min since the last good check) is null; live and unusable hide cooling and quiet', () => {
  const e = judge(undefined, win(10, R), T0, never);
  assert.notEqual(quietOf(e, T0 + 20 * MIN), null);
  assert.equal(quietOf(e, T0 + 20 * MIN + 1), null);
  assert.equal(quietOf(undefined, T0), null);
  assert.equal(quietOf({ base: null }, T0), null);
  assert.equal(quietOf(e, T0, { live: true }), null);
  assert.equal(quietOf(e, T0, { usable: false }), null);
  const c = cool(rose(), 2);
  assert.equal(inUseOf(c, { live: true }), null);
  assert.equal(inUseOf(c, { usable: false }), null);
  const r = rose();
  assert.equal(inUseOf(r, { live: true }).by, 'someone-else', 'rising at the last check: shown as today');
});

test('a #2571-era entry without quietSince: the quiet clock starts at its base time', () => {
  const old = { base: base(10, R, T0), checkedAt: iso(T0), verdict: null, since: null, up: null, lastRiseAt: null };
  assert.deepEqual(quietOf(old, T0), { since: iso(T0), free: false });
  const next = judge(old, win(10, R), T0 + QUIET_MS, never);
  assert.equal(next.quietSince, iso(T0));
  assert.equal(quietOf(next, T0 + QUIET_MS).free, true);
  const flagged = { ...old, base: base(14, R, T0 + 10 * MIN), verdict: 'other', since: iso(T0), up: 4, lastRiseAt: iso(T0 + 10 * MIN) };
  assert.equal(judge(flagged, win(14, R), T0 + 20 * MIN, never).quietSince, iso(T0 + 10 * MIN), 'falls back to the base time');
});

test('accountsSince: a chat started before a switch could be on the old and the new account, one after only the new', () => {
  const h = [{ accountUuid: 'a', at: iso(NOW - 3 * 3600_000) }, { accountUuid: 'b', at: iso(NOW - 3600_000) }, { accountUuid: 'c', at: iso(NOW - 10 * MIN) }];
  assert.deepEqual(accountsSince(h, NOW - 2 * 3600_000), new Set(['a', 'b', 'c']));
  assert.deepEqual(accountsSince(h, NOW - 30 * MIN), new Set(['b', 'c']));
  assert.deepEqual(accountsSince(h, NOW - 3600_000), new Set(['b', 'c']), 'started at the switch itself');
  assert.deepEqual(accountsSince(h, NOW), new Set(['c']));
  assert.equal(accountsSince(h, NOW - 4 * 3600_000), null, 'before the oldest entry: any account');
  assert.equal(accountsSince([], NOW), null, 'no history: any account');
  assert.equal(accountsSince([{ accountUuid: 'a', at: null }], NOW), null, 'an entry without a time says nothing');
});

test('pruneHistory: at most 50 entries; older than 7 days dropped except the newest of those', () => {
  const at = (ms) => ({ accountUuid: `u${ms}`, at: iso(ms) });
  const old = [at(NOW - 9 * DAY), at(NOW - 8 * DAY)];
  const recent = [at(NOW - DAY), at(NOW)];
  assert.deepEqual(pruneHistory([...old, ...recent], NOW), [old[1], ...recent]);
  assert.deepEqual(pruneHistory(recent, NOW), recent);
  const many = Array.from({ length: 60 }, (_, i) => at(NOW - (60 - i) * MIN));
  assert.deepEqual(pruneHistory(many, NOW), many.slice(10));
});

test('addLive: appends a change, seeds an empty history with the previous live login, skips a repeat', () => {
  const t1 = iso(NOW - 3600_000);
  const t2 = iso(NOW);
  assert.deepEqual(addLive([], null, 'b', t2, NOW), [{ accountUuid: 'b', at: t2 }]);
  assert.deepEqual(addLive([], { accountUuid: 'a', at: t1, oauthAccount: 'x' }, 'b', t2, NOW), [{ accountUuid: 'a', at: t1 }, { accountUuid: 'b', at: t2 }]);
  assert.equal(addLive([], { accountUuid: 'b', at: t1 }, 'b', t2, NOW), null, 'the same account: nothing to add');
  assert.deepEqual(addLive([], { accountUuid: 'a', at: null }, 'b', t2, NOW), [{ accountUuid: 'b', at: t2 }], 'no seed without a time');
  const h = [{ accountUuid: 'a', at: t1 }];
  assert.equal(addLive(h, null, 'a', t2, NOW), null);
  assert.deepEqual(addLive(h, { accountUuid: 'z', at: t1 }, 'b', t2, NOW), [...h, { accountUuid: 'b', at: t2 }], 'a history that has entries is not seeded');
  assert.equal(addLive(h, null, null, t2, NOW), null);
});

test('pickBest: an unflagged account wins over a flagged one with more left; all flagged -> the best flagged one', () => {
  const later = secs(NOW + 3600_000);
  const acct = (name, pct, extra = {}) => ({ name, saved: true, usage: { reading: { five_hour: win(pct, later) }, limit: null }, ...extra });
  const accounts = [acct('orders', 10, { someoneElse: true }), acct('lab', 50), acct('ryan', 90)];
  assert.equal(pickBest(accounts, NOW), 'lab');
  assert.equal(pickBest(accounts, NOW, ['lab']), 'ryan');
  assert.equal(pickBest(accounts, NOW, ['lab', 'ryan']), 'orders', 'only a flagged one is left');
  assert.equal(pickBest([acct('orders', 10, { someoneElse: true }), acct('lab', 30, { someoneElse: true })], NOW), 'orders');
  assert.equal(pickBest([acct('orders', 10, { someoneElse: true }), acct('lab', 100)], NOW), 'orders', 'the unflagged one is full');
  assert.equal(pickBest([acct('orders', 10, { someoneElse: true, saved: false })], NOW), null);
});
