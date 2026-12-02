// Holdouts: the background check (m.checkNow, startSync) and the someone-else verdict, through createAccounts with a stub claude,
// an injected clock, sessionsDir and isAlive.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createAccounts } from '../src/accounts/index.js';
import { loadRegistry, saveRegistry, writeUsage } from '../src/accounts/state.js';
import { bw, twoChecks, LEVELS, NOW, HOUR, MIN, DAY, RESET, R0, RYAN, LAB, ORDERS, msOf, sleep, until, secs } from './holdout-busy-helpers.js';

const by = (res, name) => res.find((r) => r.name === name);
const inUse = (w, n = 'lab') => w.row(n).inUse;

// ---- first check, skips, ordering ----

test('first check: stores a base and a checkedAt, no verdict; the file holds no secrets', async (t) => {
  const w = bw(t);
  assert.equal(w.row('lab').checkedAt, null);
  assert.equal(w.row('lab').inUse, null);
  w.set(LEVELS(20));
  const res = await w.tick();
  for (const n of ['lab', 'orders', 'ryan']) assert.equal(by(res, n).ok, true, n);
  assert.equal(w.row('lab').inUse, null);
  assert.equal(msOf(w.row('lab').checkedAt), w.time.now);
  assert.equal(w.readBusy().lab.base.pct, 20);
  const text = fs.readFileSync(w.busyFile, 'utf8');
  assert.ok(!/FAKE|sk-ant|accessToken|refreshToken/.test(text), 'no tokens in busy.json');
});

test('accounts are checked one at a time, in name order, never overlapping', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20), { delayMs: 120 });
  await w.tick();
  const runs = w.ends().sort((a, b) => a.start - b.start);
  assert.equal(runs.length, 3);
  for (let i = 1; i < runs.length; i++) assert.ok(runs[i].start >= runs[i - 1].end, `check ${i} started before the previous one ended`);
  assert.deepEqual(runs.map((r) => r.uuid), ['uuid-lab', 'uuid-orders', 'uuid-ryan']);
});

test('a second checkNow while one runs joins it: each account is checked once', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20), { delayMs: 80 });
  w.time.now += 10 * MIN;
  const [a, b] = await Promise.all([w.m.checkNow(), w.m.checkNow()]);
  assert.equal(w.ends().length, 3);
  assert.deepEqual(a, b);
});

test('skips: a limit in force, a full window, no saved login and an expired login are not spawned and say why', async (t) => {
  const w = bw(t, { accounts: { ryan: RYAN, lab: LAB, orders: ORDERS, full: { ...LAB, accountUuid: 'uuid-full' }, nolog: { ...LAB, accountUuid: 'uuid-nolog' }, old: { ...LAB, accountUuid: 'uuid-old' } } });
  const reg = loadRegistry(w.dataDir);
  reg.accounts.nolog.savedAt = null;
  reg.accounts.old.refreshExpiresAt = new Date(NOW - DAY).toISOString();
  saveRegistry(w.dataDir, reg);
  writeUsage(w.dataDir, 'lab', { reading: null, limit: { at: new Date(NOW - HOUR).toISOString(), resetsAt: R0 } });
  writeUsage(w.dataDir, 'full', { reading: { five_hour: { used_percentage: 100, resets_at: R0 }, seven_day: null, at: new Date(NOW).toISOString() }, limit: null });
  w.set({ ryan: 10, orders: 5 });
  const res = await w.tick();
  assert.equal(by(res, 'lab').skipped, 'limited');
  assert.equal(by(res, 'full').skipped, 'limited');
  assert.equal(by(res, 'nolog').skipped, 'no-login');
  assert.equal(by(res, 'old').skipped, 'login-expired');
  assert.deepEqual(w.ends().map((e) => e.uuid).sort(), ['uuid-orders', 'uuid-ryan']);
});

test('the live account is read in the live profile; the others in a temp profile that is removed; the live login is not touched', async (t) => {
  const w = bw(t);
  const liveBefore = w.live();
  w.set(LEVELS(20));
  await w.tick();
  const ends = w.ends();
  const ryan = ends.find((e) => e.uuid === 'uuid-ryan');
  assert.equal(path.resolve(ryan.configDir).toLowerCase(), path.resolve(w.home).toLowerCase());
  for (const e of ends.filter((x) => x.uuid !== 'uuid-ryan')) {
    assert.notEqual(path.resolve(e.configDir).toLowerCase(), path.resolve(w.home).toLowerCase());
    assert.equal(fs.existsSync(e.configDir), false, 'temp profile removed');
  }
  assert.equal(w.live(), liveBefore);
});

// ---- the saved login is used as it is; renewals are saved back ----

test('a check does not force a renewal (expiresAt is the saved one) and saves nothing when nothing was renewed', async (t) => {
  const w = bw(t);
  const before = w.vault.entries.get('account/lab');
  w.set(LEVELS(20));
  await w.tick();
  const call = w.ends().find((e) => e.uuid === 'uuid-lab');
  assert.equal(call.seen.expiresAt, LAB.expiresAt, 'not forced to 0');
  assert.equal(w.vault.entries.get('account/lab'), before, 'vault untouched');
  assert.equal(loadRegistry(w.dataDir).accounts.lab.savedAt, new Date(NOW - DAY).toISOString(), 'savedAt untouched');
});

test('a renewal Claude Code makes during a check is saved back to the vault and marked saved', async (t) => {
  const w = bw(t);
  w.set({ ryan: 10, lab: { pct: 20, rotate: true }, orders: 5 });
  await w.tick();
  const saved = JSON.parse(w.vault.entries.get('account/lab'));
  assert.equal(saved.refreshToken, `${LAB.refreshToken}-rot`);
  assert.equal(JSON.parse(w.vault.entries.get('account/orders')).refreshToken, ORDERS.refreshToken, 'others untouched');
  assert.equal(loadRegistry(w.dataDir).accounts.lab.savedAt, new Date(w.time.now).toISOString());
});

test('a renewal is saved even when no usage reading came back; the check then reports a failure', async (t) => {
  const w = bw(t);
  w.set({ ryan: 10, lab: { rotate: true }, orders: 5 }); // lab: no pct, so no rate_limit_event
  const res = await w.tick();
  assert.equal(by(res, 'lab').ok, false);
  assert.match(String(by(res, 'lab').error), /no usage reading/i);
  assert.equal(JSON.parse(w.vault.entries.get('account/lab')).refreshToken, `${LAB.refreshToken}-rot`);
});

test('a dead saved login is marked as having no saved login, and the other accounts are still checked', async (t) => {
  const w = bw(t);
  w.set({ ryan: 10, lab: { delete: true, pct: 20 }, orders: 5 });
  const res = await w.tick();
  assert.equal(by(res, 'lab').ok, false);
  assert.equal(loadRegistry(w.dataDir).accounts.lab.savedAt, null);
  assert.equal(by(res, 'orders').ok, true);
  assert.equal(by(res, 'ryan').ok, true);
});

// ---- failures ----

test('a failed check is logged without secrets, leaves the base alone, and the next tick retries', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  await w.tick();
  const baseBefore = JSON.stringify(w.readBusy().lab.base);
  w.set({ ryan: 10, orders: 5 }); // lab gives no reading
  const res = await w.tick();
  assert.equal(by(res, 'lab').ok, false);
  assert.ok(w.logs.length >= 1, 'the failure was logged');
  assert.ok(!w.logs.join('\n').match(/FAKE|sk-ant/), 'no secrets in the log');
  assert.equal(JSON.stringify(w.readBusy().lab.base), baseBefore);
  w.set(LEVELS(23)); // retried: the rise is measured against the last good base
  const again = await w.tick();
  assert.equal(by(again, 'lab').ok, true);
  assert.equal(inUse(w).by, 'someone-else');
  assert.equal(inUse(w).up, 3);
});

// ---- the rise rule through the loop ----

test('a rise of at least 1 point with no explanation: In use by someone else, with up, since and lastRiseAt', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  await w.tick();
  const t0 = w.time.now;
  w.set(LEVELS(23));
  await w.tick();
  const u = inUse(w);
  assert.equal(u.by, 'someone-else');
  assert.equal(u.up, 3);
  assert.equal(msOf(u.since), t0);
  assert.equal(msOf(u.lastRiseAt), w.time.now);
  assert.equal(inUse(w, 'orders'), null);
  assert.equal(inUse(w, 'ryan'), null);
});

test('a rise under 1 point is not flagged; exactly 1 is', async (t) => {
  const w = bw(t);
  await twoChecks(w, LEVELS(20), LEVELS(20.9));
  assert.equal(inUse(w), null);
  w.set(LEVELS(21.8));
  await w.tick();
  assert.equal(inUse(w), null, 'the base moves on with every check: 20.9 -> 21.8 is again under 1');
});

test('a rise of exactly 1.0 is flagged and up is at least 1', async (t) => {
  const w = bw(t);
  await twoChecks(w, LEVELS(20), LEVELS(21));
  assert.equal(inUse(w).by, 'someone-else');
  assert.equal(inUse(w).up, 1);
});

test('the flag clears after 60 minutes of quiet checks (it cools until then)', async (t) => {
  const w = bw(t);
  await twoChecks(w, LEVELS(20), LEVELS(24));
  assert.equal(inUse(w).by, 'someone-else');
  w.set(LEVELS(24));
  for (let i = 0; i < 5; i++) await w.tick();
  assert.equal(inUse(w).by, 'someone-else', '50 min quiet: still cooling');
  await w.tick();
  assert.equal(inUse(w), null);
});

test('a streak keeps its since, adds up the rises, and stays someone-else even if a busy chat appears later (sticky)', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  await w.tick();
  const t0 = w.time.now;
  w.set(LEVELS(23));
  await w.tick();
  w.chat(4100, { startedAt: NOW - 5 * DAY, status: 'busy' }); // would explain the next rise
  w.set(LEVELS(25));
  await w.tick();
  const u = inUse(w);
  assert.equal(u.by, 'someone-else');
  assert.equal(u.up, 5);
  assert.equal(msOf(u.since), t0);
  assert.equal(msOf(u.lastRiseAt), w.time.now);
});

test('up is rounded to a whole number, at least 1, and adds the unrounded rises', async (t) => {
  const w = bw(t);
  await twoChecks(w, LEVELS(20), LEVELS(21.4));
  assert.equal(inUse(w).up, 1);
  w.set(LEVELS(22.8));
  await w.tick();
  assert.equal(inUse(w).up, 3, '1.4 + 1.4 = 2.8 rounds to 3');
});

test('a 5-hour reset between checks is not a rise', async (t) => {
  const w = bw(t);
  w.set({ ryan: 10, lab: { pct: 40 }, orders: 5 });
  await w.tick();
  w.set({ ryan: 10, lab: { pct: 5, reset: RESET.lab + 18000 }, orders: 5 });
  await w.tick();
  assert.equal(inUse(w), null);
});

test('a new window that already shows use counts as a rise from 0', async (t) => {
  const w = bw(t);
  w.set({ ryan: 10, lab: { pct: 40 }, orders: 5 });
  await w.tick();
  w.set({ ryan: 10, lab: { pct: 60, reset: RESET.lab + 18000 }, orders: 5 });
  await w.tick();
  assert.equal(inUse(w).by, 'someone-else');
  assert.equal(inUse(w).up, 60);
});

test('the base is the previous check, not what a run or the statusline wrote in between', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  await w.tick();
  // a statusline-style reading of 40% lands in the usage file; the check then sees 41%: rise is 1 against the check's 20, not against 40
  writeUsage(w.dataDir, 'lab', { reading: { five_hour: { used_percentage: 40, resets_at: RESET.lab }, seven_day: null, at: new Date(w.time.now).toISOString() }, limit: null });
  w.set(LEVELS(41));
  await w.tick();
  assert.equal(inUse(w).up, 21);
});

test('no 5-hour window in the new reading: the verdict and base stay, only checkedAt moves', async (t) => {
  const w = bw(t);
  await twoChecks(w, LEVELS(20), LEVELS(24));
  const before = JSON.stringify(inUse(w));
  const baseBefore = JSON.stringify(w.readBusy().lab.base);
  const checked = w.row('lab').checkedAt;
  w.set({ ryan: 10, lab: { pct: 30, only7: true }, orders: 5 });
  await w.tick();
  assert.equal(JSON.stringify(inUse(w)), before);
  assert.equal(JSON.stringify(w.readBusy().lab.base), baseBefore);
  assert.ok(msOf(w.row('lab').checkedAt) > msOf(checked));
});

// ---- Ryan's own use explains a rise ----

test('(a) a run reported on that account since the last check: maybe-own, not someone-else', async (t) => {
  const w = bw(t);
  const res = await twoChecks(w, LEVELS(20), LEVELS(23), () => {
    w.time.now += MIN;
    w.m.recordRateLimit('lab', { status: 'allowed', rateLimitType: 'five_hour', resetsAt: RESET.lab, unifiedWindows: { five_hour: { utilization: 0.22, resetsAt: RESET.lab } } });
  });
  assert.equal(by(res, 'lab').ok, true);
  assert.equal(inUse(w).by, 'maybe-you');
  assert.equal(inUse(w).up, 3);
});

test('(a) a run report on a different account does not explain this account; one from before the last check does not either', async (t) => {
  const w = bw(t);
  const info = (n) => ({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: RESET[n], unifiedWindows: { five_hour: { utilization: 0.3, resetsAt: RESET[n] } } });
  w.time.now += 5 * MIN;
  w.m.recordRateLimit('lab', info('lab')); // before the first check
  await twoChecks(w, LEVELS(20), LEVELS(23), () => { w.time.now += MIN; w.m.recordRateLimit('orders', info('orders')); });
  assert.equal(inUse(w).by, 'someone-else');
});

test('the checks own readings never count as your own use', async (t) => {
  const w = bw(t);
  await twoChecks(w, LEVELS(20), LEVELS(23));
  assert.equal(inUse(w).by, 'someone-else', 'the check recorded a reading itself, which must not explain the rise');
});

test('(c) the first check after a restart cannot rule out your own use: maybe-own; later unexplained rises are someone else', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  await w.tick();
  w.time.now += 5 * MIN; // the new manager starts watching here, after the base was taken
  const m2 = createAccounts({ dataDir: w.dataDir, home: w.home, vault: w.vault, clock: () => w.time.now, ...w.opts });
  t.after(() => m2.close());
  const lab = () => m2.list().find((r) => r.name === 'lab').inUse;
  w.set(LEVELS(23));
  w.time.now += 5 * MIN;
  await m2.checkNow();
  assert.equal(lab().by, 'maybe-you');
  w.set(LEVELS(26));
  w.time.now += 10 * MIN;
  await m2.checkNow();
  assert.equal(lab().by, 'someone-else', 'now fully watched: this rise has no explanation');
  w.time.now += 10 * MIN;
  await m2.checkNow();
  assert.equal(lab().by, 'someone-else', 'one quiet check later: still cooling, not free yet');
  assert.equal(lab().quietMin, 10);
});

// ---- chats ----

async function withChat(t, { chat, history, rise = 'lab', pre }) {
  const w = bw(t);
  if (history) w.history(history);
  w.set(LEVELS(20));
  await w.tick();
  const lv = { ryan: 10, lab: 20, orders: 5 };
  lv[rise] += 3;
  w.set(lv);
  w.time.now += 10 * MIN;
  chat?.(w);
  pre?.(w);
  await w.m.checkNow();
  return w;
}
const at = (ms) => new Date(ms).toISOString();

test('(b) a busy chat that started after the last switch can only be on the account switched to', async (t) => {
  const history = [{ accountUuid: 'uuid-ryan', at: at(NOW - 2 * DAY) }, { accountUuid: 'uuid-lab', at: at(NOW - 2 * HOUR) }];
  const chat = (w) => w.chat(4201, { startedAt: NOW - HOUR, status: 'busy' });
  assert.equal(inUse(await withChat(t, { chat, history, rise: 'lab' })).by, 'maybe-you');
  assert.equal(inUse(await withChat(t, { chat, history, rise: 'orders' }), 'orders').by, 'someone-else');
  assert.equal(inUse(await withChat(t, { chat, history, rise: 'ryan' }), 'ryan').by, 'someone-else');
});

test('(b) a chat that started before a switch could be on the old or the new account, not on a third', async (t) => {
  const history = [{ accountUuid: 'uuid-ryan', at: at(NOW - 2 * DAY) }, { accountUuid: 'uuid-lab', at: at(NOW - 2 * HOUR) }];
  const chat = (w) => w.chat(4202, { startedAt: NOW - 5 * HOUR, status: 'busy' });
  assert.equal(inUse(await withChat(t, { chat, history, rise: 'ryan' }), 'ryan').by, 'maybe-you');
  assert.equal(inUse(await withChat(t, { chat, history, rise: 'lab' })).by, 'maybe-you');
  assert.equal(inUse(await withChat(t, { chat, history, rise: 'orders' }), 'orders').by, 'someone-else');
});

test('(b) a chat older than the whole history could be on any account; so can any chat when there is no history at all', async (t) => {
  const history = [{ accountUuid: 'uuid-ryan', at: at(NOW - DAY) }];
  const old = (w) => w.chat(4203, { startedAt: NOW - 3 * DAY, status: 'busy' });
  assert.equal(inUse(await withChat(t, { chat: old, history, rise: 'orders' }), 'orders').by, 'maybe-you');
  assert.equal(inUse(await withChat(t, { chat: old, rise: 'orders' }), 'orders').by, 'maybe-you');
});

test('(b) with an empty history file the registry live account stands in for it', async (t) => {
  const mk = (rise) => withChat(t, {
    rise,
    pre: (w) => { const reg = loadRegistry(w.dataDir); reg.live = { accountUuid: 'uuid-ryan', at: at(NOW - 3 * DAY) }; saveRegistry(w.dataDir, reg); },
    chat: (w) => w.chat(4204, { startedAt: NOW - HOUR, status: 'busy' }),
  });
  assert.equal(inUse(await mk('ryan'), 'ryan').by, 'maybe-you');
  assert.equal(inUse(await mk('orders'), 'orders').by, 'someone-else');
});

test('(b) an idle chat, a chat that stopped being busy before the last check, and a busy chat with a dead process do not explain a rise', async (t) => {
  const idleLong = (w) => w.chat(4205, { startedAt: NOW - 5 * DAY, status: 'idle', statusUpdatedAt: w.time.now - 3 * HOUR });
  assert.equal(inUse(await withChat(t, { chat: idleLong })).by, 'someone-else');
  const deadBusy = (w) => w.chat(4206, { startedAt: NOW - 5 * DAY, status: 'busy', statusUpdatedAt: w.time.now - 3 * HOUR, alive: false });
  assert.equal(inUse(await withChat(t, { chat: deadBusy })).by, 'someone-else');
});

test('(b) a chat that went idle during the interval was busy during it: maybe-own', async (t) => {
  const justIdle = (w) => w.chat(4207, { startedAt: NOW - 5 * DAY, status: 'idle', statusUpdatedAt: w.time.now - 2 * MIN });
  assert.equal(inUse(await withChat(t, { chat: justIdle })).by, 'maybe-you');
});

test('(b) a chat that started after the check does not explain it', async (t) => {
  const later = (w) => w.chat(4208, { startedAt: w.time.now + 2 * HOUR, status: 'busy' });
  assert.equal(inUse(await withChat(t, { chat: later })).by, 'someone-else');
});

test('(b) a chat seen busy at the last check and gone before this one still explains the rise', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  w.chat(4209, { startedAt: NOW - 5 * DAY, status: 'busy' });
  w.time.now += 10 * MIN;
  w.chat(4209, { startedAt: NOW - 5 * DAY, status: 'busy' });
  await w.m.checkNow(); // base stored; the chat is sampled busy here
  w.unchat(4209);
  w.set(LEVELS(23));
  await w.tick();
  assert.equal(inUse(w).by, 'maybe-you');
});

test('(b) Agent Monitor own helper chats (cwd inside the data dir) are not your chats', async (t) => {
  const own = (w) => w.chat(4210, { startedAt: NOW - 5 * DAY, status: 'busy', cwd: path.join(w.dataDir, 'accounts', 'live-reading') });
  assert.equal(inUse(await withChat(t, { chat: own })).by, 'someone-else');
  const wake = (w) => w.chat(4211, { startedAt: NOW - 5 * DAY, status: 'busy', cwd: path.join(w.dataDir, 'chat-wake') });
  assert.equal(inUse(await withChat(t, { chat: wake })).by, 'someone-else');
});

test('(b) only <pid>.json files are read; bad, oversized and incomplete entries are ignored', async (t) => {
  const bad = (w) => {
    const good = { pid: 4301, sessionId: 's', cwd: '/x', startedAt: NOW - 5 * DAY, status: 'busy', statusUpdatedAt: w.time.now };
    w.alive.add(4301); w.alive.add(4302); w.alive.add(4303); w.alive.add(4304); w.alive.add(4305);
    const put = (name, body) => fs.writeFileSync(path.join(w.sessionsDir, name), body);
    put('4301.key', JSON.stringify(good)); // a secret file name: never opened, never counted
    put('4301.abc.key', JSON.stringify(good));
    put('notapid.json', JSON.stringify(good));
    put('4302.json', '{not json');
    put('4303.json', JSON.stringify({ ...good, pid: 4303, sessionId: undefined }));
    put('4304.json', JSON.stringify({ ...good, pid: 4304, startedAt: 'yesterday' }));
    put('4305.json', JSON.stringify({ ...good, pid: 4305, pad: 'x'.repeat(70_000) }));
  };
  assert.equal(inUse(await withChat(t, { chat: bad })).by, 'someone-else');
});

test('(b) a chat not seen for more than 6 hours is forgotten', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  w.chat(4212, { startedAt: NOW - 5 * DAY, status: 'busy' });
  w.time.now += 10 * MIN;
  await w.m.checkNow(); // chat seen busy now, base stored
  w.unchat(4212);
  w.set(LEVELS(23));
  w.time.now += 7 * HOUR;
  w.set({ ryan: 10, lab: { pct: 23, reset: RESET.lab + 40000 }, orders: 5 });
  await w.m.checkNow();
  assert.equal(inUse(w).by, 'someone-else');
});

// ---- outputs and files ----

test('list(): checkedAt is an ISO string after a check; inUse is null by default', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  await w.tick();
  const r = w.row('lab');
  assert.match(r.checkedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(r.inUse, null);
});

test('a missing or corrupt busy.json reads as empty and a check still works', async (t) => {
  const w = bw(t);
  fs.mkdirSync(path.dirname(w.busyFile), { recursive: true });
  fs.writeFileSync(w.busyFile, '{definitely not json');
  assert.equal(w.row('lab').checkedAt, null);
  w.set(LEVELS(20));
  const res = await w.tick();
  assert.equal(by(res, 'lab').ok, true);
  assert.equal(w.readBusy().lab.base.pct, 20);
});

test('entries for accounts that were removed are dropped on the next write', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  await w.tick();
  assert.ok(w.readBusy().orders);
  const reg = loadRegistry(w.dataDir);
  delete reg.accounts.orders;
  saveRegistry(w.dataDir, reg);
  await w.tick();
  assert.equal(w.readBusy().orders, undefined);
  assert.ok(w.readBusy().lab);
});

// ---- startSync ----

const calls = (w) => w.starts().length;

test('startSync with checkMs runs a first check soon, then keeps checking; close() stops it', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  w.m.startSync({ intervalMs: 3_600_000, refreshMs: 3_600_000, checkMs: 300 });
  await until(() => calls(w) >= 3);
  await until(() => calls(w) >= 6, 8000);
  w.m.close();
  await sleep(400);
  const n = calls(w);
  await sleep(900);
  assert.equal(calls(w), n, 'no more checks after close()');
});

test('startSync: checkMs 0 and AGENT_MONITOR_BUSY_CHECK=off both turn the check off', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  w.m.startSync({ intervalMs: 3_600_000, refreshMs: 3_600_000, checkMs: 0 });
  await sleep(700);
  assert.equal(calls(w), 0);
  w.m.close();
  const off = bw(t, { env: { ...process.env, BZ_LOG: w.logFile, BZ_STUB: w.env.BZ_STUB, AGENT_MONITOR_BUSY_CHECK: 'off' } });
  off.m.startSync({ intervalMs: 3_600_000, refreshMs: 3_600_000, checkMs: 200 });
  await sleep(900);
  assert.equal(calls(w), 0, 'nothing ran (the off world logs to the same file)');
  off.m.close();
});

test('startSync without checkMs does not check at once (the first check waits)', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20));
  w.m.startSync({ intervalMs: 3_600_000, refreshMs: 3_600_000 });
  await sleep(800);
  assert.equal(calls(w), 0);
});

test('close() during a tick stops it before the next account', async (t) => {
  const w = bw(t);
  w.set(LEVELS(20), { delayMs: 400 });
  w.time.now += 10 * MIN;
  const p = w.m.checkNow();
  await until(() => calls(w) >= 1);
  w.m.close();
  await p;
  await sleep(300);
  assert.ok(calls(w) <= 1, `expected at most the account in progress, got ${calls(w)}`);
});
