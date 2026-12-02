// Verifier test for #2589 (am-account-quiet).
// Holdouts (am-account-quiet): judge / inUseOf / quietOf as pure functions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { judge, inUseOf, quietOf, QUIET_MS } from '../src/accounts/busy.js';

const MIN = 60_000;
const T = Date.parse('2026-12-01T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const R = Math.floor((T + 4 * 3600_000) / 1000);
const w = (pct, reset = R) => ({ used_percentage: pct, resets_at: reset });
const no = () => false;
const yes = () => true;
const entry = (pct, atMs, more = {}) => ({ base: { pct, resetsAt: R, at: iso(atMs) }, checkedAt: iso(atMs), verdict: null, since: null, up: null, lastRiseAt: null, ...more });
const flagged = (atMs, more = {}) => entry(24, atMs, { verdict: 'other', since: iso(atMs - 10 * MIN), up: 4, lastRiseAt: iso(atMs), quietSince: iso(atMs), ...more });

test('QUIET_MS is one hour', () => assert.equal(QUIET_MS, 60 * MIN));

test('first reading starts the quiet clock at the check time', () => {
  const e = judge(undefined, w(10), T, no);
  assert.equal(e.quietSince, iso(T));
  assert.equal(e.verdict, null);
  assert.equal(e.base.pct, 10);
});

test('a no-rise check with no flag keeps the quiet clock and moves the base', () => {
  const e = judge(entry(10, T, { quietSince: iso(T) }), w(10), T + 10 * MIN, no);
  assert.equal(e.quietSince, iso(T));
  assert.equal(e.base.at, iso(T + 10 * MIN));
  assert.equal(e.verdict, null);
});

test('an old entry without quietSince counts quiet from its base time', () => {
  const e = judge(entry(10, T), w(10), T + 10 * MIN, no);
  assert.equal(e.quietSince, iso(T));
});

test('a rise flags it and restarts the quiet clock at the rise check', () => {
  const e = judge(entry(10, T, { quietSince: iso(T - 30 * MIN) }), w(14), T + 10 * MIN, no);
  assert.equal(e.verdict, 'other');
  assert.equal(e.quietSince, iso(T + 10 * MIN));
  assert.equal(e.lastRiseAt, iso(T + 10 * MIN));
  assert.equal(e.up, 4);
});

test('a no-rise check right after a rise keeps the flag (cooling): verdict, since, up, lastRiseAt unchanged', () => {
  const f = flagged(T);
  const e = judge(f, w(24), T + 10 * MIN, no);
  assert.equal(e.verdict, 'other');
  assert.equal(e.since, f.since);
  assert.equal(e.up, 4);
  assert.equal(e.lastRiseAt, f.lastRiseAt);
  assert.equal(e.quietSince, f.quietSince);
  assert.equal(e.base.at, iso(T + 10 * MIN));
  assert.equal(e.checkedAt, iso(T + 10 * MIN));
});

test('cooling holds at 59 minutes of quiet and clears at exactly 60', () => {
  const f = flagged(T);
  assert.equal(judge(f, w(24), T + 59 * MIN, no).verdict, 'other');
  const e = judge(f, w(24), T + 60 * MIN, no);
  assert.equal(e.verdict, null);
  assert.equal(e.since, null);
  assert.equal(e.up, null);
  assert.equal(e.lastRiseAt, null);
  assert.equal(e.quietSince, iso(T), 'the free account keeps its quiet clock');
});

test('a maybe-own flag cools and clears the same way', () => {
  const f = flagged(T, { verdict: 'maybe-own' });
  assert.equal(judge(f, w(24), T + 30 * MIN, no).verdict, 'maybe-own');
  assert.equal(judge(f, w(24), T + 61 * MIN, no).verdict, null);
});

test('a window reset (rise 0) during a flag is quiet: it cools, it does not clear early or count as a rise', () => {
  const f = flagged(T);
  const e = judge(f, w(3, R + 18000), T + 10 * MIN, no);
  assert.equal(e.verdict, 'other');
  assert.equal(e.up, 4);
  assert.equal(e.lastRiseAt, f.lastRiseAt);
  assert.equal(e.base.resetsAt, R + 18000);
});

test('a rise while cooling continues the episode: since kept, up adds, quiet clock restarts', () => {
  const f = flagged(T);
  const e = judge(f, w(26), T + 30 * MIN, no);
  assert.equal(e.verdict, 'other');
  assert.equal(e.since, f.since);
  assert.equal(e.up, 6);
  assert.equal(e.lastRiseAt, iso(T + 30 * MIN));
  assert.equal(e.quietSince, iso(T + 30 * MIN));
});

test('an other flag stays other on a rise that own use could explain, even mid-cool-down', () => {
  assert.equal(judge(flagged(T), w(26), T + 30 * MIN, yes).verdict, 'other');
});

test('a maybe-own flag turns other on an unexplained rise, stays maybe-own on an explained one', () => {
  const f = flagged(T, { verdict: 'maybe-own' });
  assert.equal(judge(f, w(26), T + 30 * MIN, no).verdict, 'other');
  assert.equal(judge(f, w(26), T + 30 * MIN, yes).verdict, 'maybe-own');
});

test('after a clear, a new rise starts a fresh episode (since = previous base time)', () => {
  const cleared = judge(flagged(T), w(24), T + 60 * MIN, no);
  const e = judge(cleared, w(27), T + 70 * MIN, no);
  assert.equal(e.verdict, 'other');
  assert.equal(e.since, iso(T + 60 * MIN));
  assert.equal(e.up, 3);
});

test('no 5-hour window: entry unchanged apart from checkedAt; neither restarts nor advances the quiet clock', () => {
  const f = flagged(T);
  const e = judge(f, null, T + 90 * MIN, no);
  assert.equal(e.verdict, 'other', 'a failed read cannot clear a flag');
  assert.equal(e.quietSince, f.quietSince);
  assert.deepEqual(e.base, f.base);
  assert.equal(e.checkedAt, iso(T + 90 * MIN));
  const plain = judge(entry(10, T, { quietSince: iso(T - 5 * MIN) }), null, T + 10 * MIN, no);
  assert.equal(plain.quietSince, iso(T - 5 * MIN));
});

test('cooling is measured from the quiet clock (last rise): held at +10..+50, clear at +60', () => {
  let e = flagged(T);
  for (let m = 10; m <= 50; m += 10) { e = judge(e, w(24), T + m * MIN, no); assert.equal(e.verdict, 'other', `at +${m}`); }
  e = judge(e, w(24), T + 60 * MIN, no);
  assert.equal(e.verdict, null);
});

// ---- inUseOf ----

test('inUseOf: no verdict is null; a rising flag has exactly the four keys', () => {
  assert.equal(inUseOf(entry(10, T)), null);
  assert.equal(inUseOf(undefined), null);
  const f = flagged(T);
  assert.deepEqual(inUseOf(f), { by: 'someone-else', up: 4, since: f.since, lastRiseAt: f.lastRiseAt });
});

test('inUseOf: a check that read a window and saw no rise makes it cooling, with quietMin and freeAfter', () => {
  const f = flagged(T, { base: { pct: 24, resetsAt: R, at: iso(T + 25 * MIN) } });
  const u = inUseOf(f);
  assert.equal(u.by, 'someone-else');
  assert.equal(u.quietMin, 25);
  assert.equal(u.freeAfter, iso(T + 60 * MIN));
  assert.equal(u.up, 4);
  assert.equal(u.lastRiseAt, f.lastRiseAt);
});

test('inUseOf: quietMin rounds down', () => {
  const f = flagged(T, { base: { pct: 24, resetsAt: R, at: iso(T + 29 * MIN + 59_000) } });
  assert.equal(inUseOf(f).quietMin, 29);
});

test('inUseOf: a maybe-own cooling flag says maybe-you', () => {
  const f = flagged(T, { verdict: 'maybe-own', base: { pct: 24, resetsAt: R, at: iso(T + 10 * MIN) } });
  const u = inUseOf(f);
  assert.equal(u.by, 'maybe-you');
  assert.equal(u.quietMin, 10);
});

test('inUseOf: the check that rose (base.at == lastRiseAt) is still rising, no quiet keys', () => {
  const u = inUseOf(flagged(T));
  assert.ok(!('quietMin' in u) && !('freeAfter' in u));
});

test('inUseOf: a flag with no lastRiseAt is rising (no quiet keys)', () => {
  assert.ok(!('quietMin' in inUseOf(flagged(T, { lastRiseAt: null }))));
});

test('inUseOf: cooling is null on the live account and on an unusable one; rising is not hidden by usable', () => {
  const cool = flagged(T, { base: { pct: 24, resetsAt: R, at: iso(T + 10 * MIN) } });
  assert.equal(inUseOf(cool, { live: true, usable: true }), null);
  assert.equal(inUseOf(cool, { live: false, usable: false }), null);
  assert.equal(inUseOf(cool, { live: false, usable: true }).quietMin, 10);
  assert.equal(inUseOf(cool, {}).quietMin, 10, 'defaults: not live, usable');
  assert.equal(inUseOf(flagged(T), { live: false, usable: false }).by, 'someone-else');
});

// ---- quietOf ----

test('quietOf: null with no entry, no base, or a flag set', () => {
  assert.equal(quietOf(undefined, T), null);
  assert.equal(quietOf({}, T), null);
  assert.equal(quietOf(flagged(T), T), null);
  assert.equal(quietOf(flagged(T, { base: { pct: 24, resetsAt: R, at: iso(T + 10 * MIN) } }), T + 10 * MIN), null);
});

test('quietOf: a clear account reports since and whether it has been quiet an hour', () => {
  assert.deepEqual(quietOf(entry(10, T + 40 * MIN, { quietSince: iso(T) }), T + 40 * MIN), { since: iso(T), free: false });
  assert.equal(quietOf(entry(10, T + 59 * MIN, { quietSince: iso(T) }), T + 59 * MIN).free, false);
  assert.deepEqual(quietOf(entry(10, T + 60 * MIN, { quietSince: iso(T) }), T + 60 * MIN), { since: iso(T), free: true });
});

test('quietOf: an old entry without quietSince falls back to base.at', () => {
  assert.deepEqual(quietOf(entry(10, T), T), { since: iso(T), free: false });
});

test('quietOf: null for the live account and for an unusable one', () => {
  const e = entry(10, T, { quietSince: iso(T) });
  assert.equal(quietOf(e, T, { live: true }), null);
  assert.equal(quietOf(e, T, { usable: false }), null);
  assert.ok(quietOf(e, T, { live: false, usable: true }));
});

test('quietOf: a reading more than 20 minutes old is stale (null); exactly 20 is still fresh', () => {
  const e = entry(10, T, { quietSince: iso(T - 3 * 3600_000) });
  assert.ok(quietOf(e, T + 20 * MIN));
  assert.equal(quietOf(e, T + 20 * MIN + 1), null);
  assert.equal(quietOf(e, T + 5 * 3600_000), null);
});

test('quietOf: judged from the last successful reading; a failed read does not advance it', () => {
  const e = judge(entry(10, T, { quietSince: iso(T) }), null, T + 15 * MIN, no); // checkedAt moved, base.at did not
  assert.equal(quietOf(e, T + 15 * MIN).free, false);
  assert.equal(quietOf(e, T + 30 * MIN), null, 'base is 30 min old: stale');
});
