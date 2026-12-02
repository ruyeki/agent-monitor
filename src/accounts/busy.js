// "Someone else is using this account": the 5-hour % is account-wide, so a rise none of Ryan's own use can explain is a
// teammate. Pure functions over busy.json entries and live-history.json; the manager (index.js) does the checks and the I/O.
// A window is {used_percentage, resets_at epoch s}; times in entries are ISO strings; t0/t1/now are epoch ms.
import { toMs, normWindow } from './usage.js';

export const RISE_MIN = 1; // percentage points: smaller rises are noise (and the check's own tiny Haiku call)
export const QUIET_MS = 60 * 60_000; // a flagged account counts as free only after this long without a rise
const FRESH_MS = 20 * 60_000; // two check intervals: an older last good check says nothing about now
const HISTORY_MAX = 50;
const HISTORY_DAYS = 7;
const EMPTY = { base: null, checkedAt: null, verdict: null, since: null, up: null, lastRiseAt: null };
const round2 = (v) => Math.round(v * 100) / 100;
const iso = (ms) => new Date(ms).toISOString();

// The rise between two 5-hour windows, rounded to 2 decimals; null when either is missing. A changed resets_at is a new
// window: a fall is a reset (0), anything else counts from 0.
export function riseOf(prev, next) {
  const a = normWindow(prev);
  const b = normWindow(next);
  if (!a || !b) return null;
  const r = a.resets_at === b.resets_at ? Math.max(0, b.used_percentage - a.used_percentage) : b.used_percentage < a.used_percentage ? 0 : b.used_percentage;
  return round2(r);
}

// The next busy.json entry after a check at t1 that read the 5-hour window five (null: none came back).
// maybeOwn(t0) -> true when Ryan's own use could explain a rise since t0; called only for a rise.
export function judge(prev, five, t1, maybeOwn) {
  const old = prev && typeof prev === 'object' ? prev : {};
  const at = iso(t1);
  const w = normWindow(five);
  if (!w) return { ...EMPTY, ...old, checkedAt: at };
  const base = { pct: w.used_percentage, resetsAt: w.resets_at, at };
  const t0 = toMs(old.base?.at);
  const rise = t0 == null ? null : riseOf({ used_percentage: old.base.pct, resets_at: old.base.resetsAt ?? null }, w);
  if (rise == null) return { ...EMPTY, base, checkedAt: at, quietSince: at }; // first reading: the quiet clock starts
  const streak = old.verdict === 'other' || old.verdict === 'maybe-own'; // rising or cooling: one episode
  if (rise < RISE_MIN) {
    const quietSince = old.quietSince ?? old.base.at; // #2571-era entries have none
    if (streak && t1 - toMs(quietSince) < QUIET_MS) return { ...old, base, checkedAt: at, quietSince }; // cooling: the flag stays
    return { ...EMPTY, base, checkedAt: at, quietSince };
  }
  return {
    base, checkedAt: at, verdict: old.verdict === 'other' || !maybeOwn(t0) ? 'other' : 'maybe-own', // 'other' sticks for the whole episode
    since: streak && old.since ? old.since : iso(t0), up: round2((streak && Number.isFinite(old.up) ? old.up : 0) + rise), lastRiseAt: at, quietSince: at,
  };
}

// A busy.json entry -> the page's inUse: null | {by, up (whole points, at least 1), since, lastRiseAt}. While cooling (the last
// good check showed no rise) it adds quietMin and freeAfter; the live account (today's behaviour: your own chats run on it) and an unusable one show none.
export function inUseOf(e, { live = false, usable = true } = {}) {
  const by = e?.verdict === 'other' ? 'someone-else' : e?.verdict === 'maybe-own' ? 'maybe-you' : null;
  if (!by) return null;
  const u = { by, up: Math.max(1, Math.round(Number.isFinite(e.up) ? e.up : 0)), since: e.since ?? null, lastRiseAt: e.lastRiseAt ?? null };
  const okAt = toMs(e.base?.at);
  const rose = toMs(e.lastRiseAt);
  if (okAt == null || rose == null || okAt <= rose) return u;
  if (live || !usable) return null;
  return { ...u, quietMin: Math.floor((okAt - rose) / 60_000), freeAfter: iso(rose + QUIET_MS) };
}

// An unflagged entry -> null | {since, free}: usage has not changed since `since`; free once that is QUIET_MS (by good checks).
// null when flagged, live, unusable or the last good check is stale.
export function quietOf(e, now, { live = false, usable = true } = {}) {
  const okAt = toMs(e?.base?.at);
  if (okAt == null || e.verdict || live || !usable || now - okAt > FRESH_MS) return null;
  const since = e.quietSince ?? e.base.at;
  return { since, free: okAt - toMs(since) >= QUIET_MS };
}

// The accountUuids a chat started at startedAt could be on: the live login then and every later one (a running chat can
// keep an older login or pick up a newer one). null = any account (no history, or it started before the oldest entry).
export function accountsSince(history, startedAt) {
  let from = -1;
  history.forEach((e, i) => { const ms = toMs(e.at); if (ms != null && ms <= startedAt) from = i; });
  return from < 0 ? null : new Set(history.slice(from).map((e) => e.accountUuid));
}

// At most HISTORY_MAX entries; older than HISTORY_DAYS dropped, except the newest of those (it says what was live then).
export function pruneHistory(history, now) {
  const cutoff = now - HISTORY_DAYS * 86400_000;
  let first = 0;
  history.forEach((e, i) => { if ((toMs(e.at) ?? 0) < cutoff) first = i; });
  return history.slice(first).slice(-HISTORY_MAX);
}

// history after the live login became uuid at `at`, or null when nothing changes. An empty history is first seeded with the
// previous live login (prev = registry.live), so a chat started before this change still maps to it.
export function addLive(history, prev, uuid, at, now) {
  if (!uuid) return null;
  const h = history.length || !prev?.accountUuid || toMs(prev.at) == null ? [...history] : [{ accountUuid: prev.accountUuid, at: prev.at }];
  if (h.at(-1)?.accountUuid === uuid) return null;
  return pruneHistory([...h, { accountUuid: uuid, at }], now);
}
