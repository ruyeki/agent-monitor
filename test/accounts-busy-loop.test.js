// The background usage check (checkNow / startSync), the live-login history, the "someone else" verdicts it writes to
// busy.json, and the auto-switch preference. Temp homes, a memory vault, the stub claude and an injected clock only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { loadRegistry, saveRegistry, readLiveHistory, writeLiveHistory, writeBusy } from '../src/accounts/state.js';
import { accountView } from '../src/accounts/api.js';
import { DEAD_LOGIN, LIVE_ARGS } from '../src/accounts/refresh.js';
import { until } from './codex-helpers.js';
import { world, oauth, tmp, readLog, readJson, credsText, STUB, NOW, DAY, win, secs } from './accounts-helpers.js';

const RYAN = oauth('uuid-ryan');
const LAB = oauth('uuid-lab');
const ORDERS = oauth('uuid-orders');
const three = { ryan: RYAN, lab: LAB, orders: ORDERS };
const MIN = 60_000;
const HOUR = 3600_000;
const R5 = secs(NOW + 3 * HOUR);
const REFRESH_ARGS = ['-p', '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--max-turns', '1', '--strict-mcp-config'];
const iso = (ms) => new Date(ms).toISOString();
const info = (pct, resetsAt = R5) => ({ status: 'allowed', resetsAt, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: pct / 100, resetsAt }, seven_day: { utilization: 0.1, resetsAt: secs(NOW + 3 * DAY) } } });
const OK3 = [{ name: 'lab', ok: true }, { name: 'orders', ok: true }, { name: 'ryan', ok: true }];

// readings: {name: pct | stub cfg}: what the stub reports per account; no renewal (write 'none') unless a cfg says so.
function setReadings(x, readings) {
  const per = {};
  for (const [name, v] of Object.entries(readings)) per[`uuid-${name}`] = typeof v === 'number' ? { rateLimit: info(v) } : v;
  x.env.AM_LOGIN_STUB = JSON.stringify({ write: 'none', per });
}

function busyWorld(t, { readings = {}, envExtra = {}, ...opts } = {}) {
  const log = path.join(tmp(t, 'am-log-'), 'stub.log');
  const sessionsDir = tmp(t, 'am-sessions-');
  const env = { ...process.env, AM_LOGIN_LOG: log, AM_LOGIN_STUB: '{}', ...envExtra };
  const logged = [];
  const alive = new Set();
  const w = world(t, { accounts: three, live: RYAN, claude: { command: process.execPath, args: [STUB] }, env, sessionsDir, isAlive: (pid) => alive.has(pid), log: (m) => logged.push(m), ...opts });
  const busyFile = path.join(w.dataDir, 'accounts', 'busy.json');
  const x = { ...w, env, sessionsDir, logged, alive, busyFile, calls: () => readLog(log), busy: () => (fs.existsSync(busyFile) ? readJson(busyFile) : {}) };
  setReadings(x, readings);
  return x;
}

let pids = 4000;
// A chat in the sessions registry; alive: its pid answers isAlive.
function chat(x, { startedAt, status = 'busy', statusUpdatedAt = startedAt, cwd = path.join(x.home, 'repo'), alive = true }) {
  const pid = pids++;
  if (alive) x.alive.add(pid);
  fs.writeFileSync(path.join(x.sessionsDir, `${pid}.json`), JSON.stringify({ pid, sessionId: `0000-${pid}`, cwd, startedAt, status, statusUpdatedAt, kind: 'interactive' }));
  return pid;
}

// One check at NOW (the base), then one at NOW + 10 min with the second readings.
async function twoChecks(x, first, second) {
  setReadings(x, first);
  assert.deepEqual(await x.m.checkNow(), OK3);
  x.time.now = NOW + 10 * MIN;
  setReadings(x, second);
  assert.deepEqual(await x.m.checkNow(), OK3);
  const b = x.busy();
  return Object.fromEntries(Object.keys(three).sort().map((n) => [n, b[n].verdict]));
}

test('checkNow: every account, one claude at a time; saved logins used as they are (no forced renewal), the live one in its own profile', async (t) => {
  let running = 0;
  let most = 0;
  const spawn = (cmd, args, o) => { const c = cp.spawn(cmd, args, o); running++; most = Math.max(most, running); c.on('close', () => { running--; }); return c; };
  const x = busyWorld(t, { spawn, readings: { ryan: 20, lab: 10, orders: 30 } });
  let writes = 0;
  for (const k of ['set', 'setMany']) { const f = x.vault[k]; x.vault[k] = async (...a) => { writes++; return f(...a); }; }

  assert.deepEqual(await x.m.checkNow(), OK3);
  assert.equal(most, 1, 'never two claude processes at once');
  const [lab, orders, ryan] = x.calls();
  for (const [c, o] of [[lab, LAB], [orders, ORDERS]]) {
    assert.deepEqual(c.argv, REFRESH_ARGS);
    assert.notEqual(c.configDir.toLowerCase(), x.home.toLowerCase(), 'a temp profile');
    assert.equal(c.seen.expiresAt, o.expiresAt, 'the saved login as it is: expiresAt not forced to 0');
    assert.equal(c.seen.refreshToken, o.refreshToken);
    assert.equal(fs.existsSync(c.configDir), false, 'temp profile removed');
  }
  assert.deepEqual(ryan.argv, LIVE_ARGS);
  assert.equal(ryan.configDir.toLowerCase(), x.home.toLowerCase(), 'the live account through the live profile');
  assert.equal(writes, 0, 'no renewal: nothing written to the vault');
  assert.equal(x.vault.entries.get('account/lab'), JSON.stringify(LAB));

  const b = x.busy();
  assert.deepEqual(Object.keys(b).sort(), ['lab', 'orders', 'ryan']);
  assert.deepEqual(b.lab, { base: { pct: 10, resetsAt: R5, at: iso(NOW) }, checkedAt: iso(NOW), quietSince: iso(NOW), verdict: null, since: null, up: null, lastRiseAt: null });
  for (const row of x.m.list()) {
    assert.equal(row.checkedAt, iso(NOW));
    assert.equal(row.inUse, null);
  }
  assert.equal(x.m.list().find((r) => r.name === 'orders').fiveHour, 30, 'the reading is recorded on the account');
  assert.deepEqual(x.logged, []);
});

test('checkNow: a renewal is saved to the vault before a missing reading fails; the failure is logged and retried next tick', async (t) => {
  const x = busyWorld(t, { readings: { ryan: 20, lab: { write: 'rotate' }, orders: { write: 'rotate', rateLimit: info(30) } } });
  const r = await x.m.checkNow();
  assert.deepEqual(r, [{ name: 'lab', ok: false, error: 'Claude Code returned no usage reading' }, { name: 'orders', ok: true }, { name: 'ryan', ok: true }]);
  for (const [name, o] of [['lab', LAB], ['orders', ORDERS]]) {
    const saved = JSON.parse(x.vault.entries.get(`account/${name}`));
    assert.equal(saved.refreshToken, `${o.refreshToken}-rotated`, `${name}: the renewed login is saved`);
    assert.equal(saved.accountUuid, o.accountUuid);
    assert.equal(loadRegistry(x.dataDir).accounts[name].savedAt, iso(NOW));
  }
  assert.equal(x.busy().lab, undefined, "a failed check leaves the account's state alone");
  assert.equal(x.logged.length, 1);
  assert.match(x.logged[0], /"lab".*no usage reading/);
  assert.doesNotMatch(x.logged.join('\n'), /FAKE|sk-ant/);

  x.time.now = NOW + 10 * MIN;
  setReadings(x, { ryan: 20, lab: 10, orders: 30 });
  assert.deepEqual(await x.m.checkNow(), OK3, 'the next tick tries again');
  const labCalls = x.calls().filter((c) => c.seen?.accountUuid === 'uuid-lab');
  assert.equal(labCalls[1].seen.refreshToken, `${LAB.refreshToken}-rotated`, 'the renewed login is the one used next');
  assert.equal(x.busy().lab.base.pct, 10);
});

test('checkNow: skips limited, no-login and expired-login accounts without starting claude; a dead login is marked', async (t) => {
  const extra = { full: oauth('uuid-full'), gone: oauth('uuid-gone'), old: oauth('uuid-old') };
  const x = busyWorld(t, {
    accounts: { ...three, ...extra },
    usage: { lab: { limit: { at: iso(NOW - MIN), resetsAt: R5 } }, full: { reading: { five_hour: win(100, R5), seven_day: null } } },
    readings: { ryan: 20, orders: { write: 'delete', exit: 1 } },
  });
  const reg = loadRegistry(x.dataDir);
  reg.accounts.gone.savedAt = null;
  reg.accounts.old.refreshExpiresAt = iso(NOW - 1);
  saveRegistry(x.dataDir, reg);
  assert.deepEqual(await x.m.checkNow(), [
    { name: 'full', ok: false, skipped: 'limited' },
    { name: 'gone', ok: false, skipped: 'no-login' },
    { name: 'lab', ok: false, skipped: 'limited' },
    { name: 'old', ok: false, skipped: 'login-expired' },
    { name: 'orders', ok: false, error: DEAD_LOGIN },
    { name: 'ryan', ok: true },
  ]);
  assert.deepEqual(x.calls().map((c) => c.seen?.accountUuid), ['uuid-orders', 'uuid-ryan']);
  assert.equal(loadRegistry(x.dataDir).accounts.orders.savedAt, null, 'a dead login is marked like refresh() does');
  assert.deepEqual((await x.m.checkNow()).find((e) => e.name === 'orders'), { name: 'orders', ok: false, skipped: 'no-login' });
});

test('checkNow: a second call joins the running one; close() stops the loop before the next account', async (t) => {
  let x;
  let first = true;
  const spawn = (cmd, args, o) => { if (first) { first = false; x.m.close(); } return cp.spawn(cmd, args, o); };
  x = busyWorld(t, { spawn, readings: { ryan: 20, lab: 10, orders: 30 } });
  const a = x.m.checkNow();
  assert.equal(x.m.checkNow(), a);
  assert.deepEqual(await a, [{ name: 'lab', ok: true }]);
  assert.equal(x.calls().length, 1);
  assert.deepEqual(await x.m.checkNow(), OK3, 'a later check runs in full');
});

test('rise rule: a rise nobody explains is someone else; it sticks through a 60-minute quiet cool-down; list and accountView show it', async (t) => {
  const x = busyWorld(t);
  assert.deepEqual(await twoChecks(x, { ryan: 20, lab: 10, orders: 30 }, { ryan: 20.4, lab: 14, orders: 30 }), { lab: 'other', orders: null, ryan: null });
  assert.deepEqual(x.busy().lab, {
    base: { pct: 14, resetsAt: R5, at: iso(NOW + 10 * MIN) }, checkedAt: iso(NOW + 10 * MIN), verdict: 'other', since: iso(NOW), up: 4, lastRiseAt: iso(NOW + 10 * MIN), quietSince: iso(NOW + 10 * MIN),
  });
  const row = x.m.list().find((r) => r.name === 'lab');
  assert.deepEqual(row.inUse, { by: 'someone-else', up: 4, since: iso(NOW), lastRiseAt: iso(NOW + 10 * MIN) });
  const v = accountView(row);
  assert.equal(v.checkedAt, iso(NOW + 10 * MIN));
  assert.deepEqual(v.inUse, { by: 'someone-else', up: 4, since: iso(NOW), lastRiseAt: iso(NOW + 10 * MIN) });

  x.time.now = NOW + 15 * MIN;
  x.m.recordRateLimit('lab', info(15)); // a run of Ryan's now reports on lab: still other until a quiet check
  x.time.now = NOW + 20 * MIN;
  setReadings(x, { ryan: 20.4, lab: 16.2, orders: 30 });
  await x.m.checkNow();
  assert.deepEqual(x.m.list().find((r) => r.name === 'lab').inUse, { by: 'someone-else', up: 6, since: iso(NOW), lastRiseAt: iso(NOW + 20 * MIN) });

  x.time.now = NOW + 30 * MIN;
  setReadings(x, { ryan: 20.4, lab: 16.5, orders: 30 });
  await x.m.checkNow();
  const quiet = x.m.list().find((r) => r.name === 'lab');
  assert.deepEqual(quiet.inUse, { by: 'someone-else', up: 6, since: iso(NOW), lastRiseAt: iso(NOW + 20 * MIN), quietMin: 10, freeAfter: iso(NOW + 80 * MIN) }, 'a check with no rise starts the cool-down');
  assert.equal(quiet.quiet, null, 'flagged: no quiet line');
  assert.equal(quiet.checkedAt, iso(NOW + 30 * MIN));
});

test("rise rule: a run report on the account since the last check explains a rise; one before it, or a refresh(), does not", async (t) => {
  const x = busyWorld(t);
  x.time.now = NOW - MIN;
  x.m.recordRateLimit('lab', info(9)); // before the base check: does not explain later rises
  x.time.now = NOW;
  setReadings(x, { ryan: 20, lab: 10, orders: 30 });
  await x.m.checkNow();
  x.time.now = NOW + 5 * MIN;
  x.m.recordRateLimit('orders', info(31));
  setReadings(x, { lab: { write: 'rotate', rateLimit: info(12) } });
  await x.m.refresh('lab'); // an internal reading, not Ryan's run
  x.time.now = NOW + 10 * MIN;
  setReadings(x, { ryan: 25, lab: 15, orders: 35 });
  await x.m.checkNow();
  const b = x.busy();
  assert.deepEqual([b.lab.verdict, b.orders.verdict, b.ryan.verdict], ['other', 'maybe-own', 'other']);
  assert.deepEqual(x.m.list().find((r) => r.name === 'orders').inUse, { by: 'maybe-you', up: 5, since: iso(NOW), lastRiseAt: iso(NOW + 10 * MIN) });
});

test('rise rule: a base from before Agent Monitor started watching (a restart) could be Ryan\'s own use', async (t) => {
  const x = busyWorld(t);
  writeBusy(x.dataDir, { lab: { base: { pct: 10, resetsAt: R5, at: iso(NOW - 10 * MIN) }, checkedAt: iso(NOW - 10 * MIN), verdict: null, since: null, up: null, lastRiseAt: null } });
  setReadings(x, { ryan: 20, lab: 14, orders: 30 });
  await x.m.checkNow();
  assert.equal(x.busy().lab.verdict, 'maybe-own');
});

test('rise rule: a window reset between checks is not a rise; a new window that shows use counts from 0', async (t) => {
  const x = busyWorld(t);
  const next = R5 + 5 * 3600;
  setReadings(x, { ryan: 80, lab: 10, orders: 30 });
  await x.m.checkNow();
  x.time.now = NOW + 10 * MIN;
  setReadings(x, { ryan: { rateLimit: info(3, next) }, lab: { rateLimit: info(12, next) }, orders: 30 });
  await x.m.checkNow();
  const b = x.busy();
  assert.equal(b.ryan.verdict, null, '80% -> 3% in a new window: a reset');
  assert.deepEqual([b.lab.verdict, b.lab.up], ['other', 12]);
});

// Live history: orders became live at NOW - 3 h, ryan at NOW - 1 h. Every account rises 5 points between the checks.
async function chatScenario(t, makeChat) {
  const x = busyWorld(t);
  x.time.now = NOW - 3 * HOUR;
  await x.m.use('orders');
  x.time.now = NOW - HOUR;
  await x.m.use('ryan');
  x.time.now = NOW;
  makeChat?.(x);
  return twoChecks(x, { ryan: 20, lab: 10, orders: 30 }, { ryan: 25, lab: 15, orders: 35 });
}

test('history rule: a busy chat started before a switch could be on the old and the new account', async (t) => {
  assert.deepEqual(await chatScenario(t, (x) => chat(x, { startedAt: NOW - 2 * HOUR })), { lab: 'other', orders: 'maybe-own', ryan: 'maybe-own' });
});

test('history rule: a busy chat started after a switch could be only on the new account', async (t) => {
  assert.deepEqual(await chatScenario(t, (x) => chat(x, { startedAt: NOW - 30 * MIN })), { lab: 'other', orders: 'other', ryan: 'maybe-own' });
});

test('history rule: a busy chat started before the oldest entry could be on any account', async (t) => {
  assert.deepEqual(await chatScenario(t, (x) => chat(x, { startedAt: NOW - 4 * HOUR })), { lab: 'maybe-own', orders: 'maybe-own', ryan: 'maybe-own' });
});

test('history rule: no chats, idle chats, dead chats and Agent Monitor\'s own helpers explain nothing', async (t) => {
  assert.deepEqual(await chatScenario(t), { lab: 'other', orders: 'other', ryan: 'other' });
  const allOther = { lab: 'other', orders: 'other', ryan: 'other' };
  assert.deepEqual(await chatScenario(t, (x) => chat(x, { startedAt: NOW - 4 * HOUR, status: 'idle', statusUpdatedAt: NOW - 5 * MIN })), allOther, 'idle since before the interval');
  assert.deepEqual(await chatScenario(t, (x) => chat(x, { startedAt: NOW - 4 * HOUR, statusUpdatedAt: NOW - 5 * MIN, alive: false })), allOther, 'busy but its process is gone');
  assert.deepEqual(await chatScenario(t, (x) => chat(x, { startedAt: NOW - 4 * HOUR, cwd: path.join(x.dataDir, 'accounts', 'live-reading') })), allOther, 'a helper of ours');
  assert.deepEqual(await chatScenario(t, (x) => {
    const body = JSON.stringify({ pid: 9999, sessionId: 'k', cwd: x.home, startedAt: NOW - 4 * HOUR, status: 'busy', statusUpdatedAt: NOW });
    x.alive.add(9999);
    fs.writeFileSync(path.join(x.sessionsDir, '9999.abc.key'), body); // never opened
    fs.writeFileSync(path.join(x.sessionsDir, '9998.json'), body.replace('}', `,"pad":"${'x'.repeat(70_000)}"}`).replace('"k"', '"big"')); // over 64 KB
    fs.writeFileSync(path.join(x.sessionsDir, '9997.json'), '{not json');
  }), allOther, 'secrets, oversized and broken files are skipped');
  assert.deepEqual(await chatScenario(t, (x) => chat(x, { startedAt: NOW - 30 * MIN, status: 'idle', statusUpdatedAt: NOW + 5 * MIN })), { lab: 'other', orders: 'other', ryan: 'maybe-own' }, 'went idle during the interval');
});

test('live-history.json: switches and manual logins append changes, seeded from registry.live; repeats add nothing; old entries pruned', async (t) => {
  const x = busyWorld(t);
  const file = path.join(x.dataDir, 'accounts', 'live-history.json');
  x.time.now = NOW - 2 * HOUR;
  await x.m.use('lab');
  assert.deepEqual(readLiveHistory(x.dataDir), [{ accountUuid: 'uuid-lab', at: iso(NOW - 2 * HOUR) }], 'no earlier live login to seed from');
  await x.m.use('lab');
  assert.equal(readLiveHistory(x.dataDir).length, 1, 'already live: no switch, no entry');

  fs.rmSync(file);
  x.time.now = NOW - HOUR;
  await x.m.use('orders');
  assert.deepEqual(readLiveHistory(x.dataDir), [{ accountUuid: 'uuid-lab', at: iso(NOW - 2 * HOUR) }, { accountUuid: 'uuid-orders', at: iso(NOW - HOUR) }], 'seeded with registry.live');

  x.time.now = NOW;
  fs.writeFileSync(x.file, credsText({ ...RYAN, refreshToken: `${RYAN.refreshToken}-manual` })); // a manual /login as ryan
  assert.equal(await x.m.syncBack(), true);
  assert.deepEqual(readLiveHistory(x.dataDir).at(-1), { accountUuid: 'uuid-ryan', at: iso(NOW) });
  fs.writeFileSync(x.file, credsText({ ...RYAN, refreshToken: `${RYAN.refreshToken}-renewed` })); // then a renewal
  assert.equal(await x.m.syncBack(), true);
  assert.equal(readLiveHistory(x.dataDir).length, 3, 'the same account again: no entry');
  assert.equal(loadRegistry(x.dataDir).live.accountUuid, 'uuid-ryan', 'registry.live keeps its shape');

  const old = Array.from({ length: 60 }, (_, i) => ({ accountUuid: `uuid-x${i}`, at: iso(NOW - 10 * DAY + i * MIN) }));
  writeLiveHistory(x.dataDir, old);
  x.time.now = NOW + MIN;
  await x.m.use('lab');
  assert.deepEqual(readLiveHistory(x.dataDir), [old.at(-1), { accountUuid: 'uuid-lab', at: iso(NOW + MIN) }]);
});

test('busy.json: corrupt reads as empty; removed accounts are dropped on the next write', async (t) => {
  const x = busyWorld(t, { readings: { ryan: 20, lab: 10, orders: 30 } });
  fs.mkdirSync(path.dirname(x.busyFile), { recursive: true });
  fs.writeFileSync(x.busyFile, '{not json');
  assert.ok(x.m.list().every((r) => r.inUse === null && r.checkedAt === null));
  writeBusy(x.dataDir, { gone: { verdict: 'other', up: 3 } });
  await x.m.checkNow();
  assert.deepEqual(Object.keys(x.busy()).sort(), ['lab', 'orders', 'ryan']);
});

test('startSync: the check runs every checkMs; checkMs 0 or AGENT_MONITOR_BUSY_CHECK=off turns it off', async (t) => {
  const readings = { ryan: 20, lab: 10, orders: 30 };
  const on = busyWorld(t, { readings });
  on.m.startSync({ intervalMs: 60_000, refreshMs: HOUR, checkMs: 50 });
  assert.ok(await until(() => Object.keys(on.busy()).length === 3, 15_000), 'the loop checked every account');
  on.m.close();
  await on.m.checkNow(); // let a running tick end before the temp dirs go

  const zero = busyWorld(t, { readings });
  zero.m.startSync({ intervalMs: 60_000, refreshMs: HOUR, checkMs: 0 });
  const off = busyWorld(t, { readings, envExtra: { AGENT_MONITOR_BUSY_CHECK: 'off' } });
  off.m.startSync({ intervalMs: 60_000, refreshMs: HOUR, checkMs: 50 });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(zero.calls().length, 0);
  assert.equal(off.calls().length, 0);
  assert.equal(fs.existsSync(zero.busyFile) || fs.existsSync(off.busyFile), false);
});

test('cool-down: a cooling account is still avoided by handleLimit/pickBest, and is picked again after 60 min of quiet checks', async (t) => {
  const x = busyWorld(t);
  await twoChecks(x, { ryan: 20, lab: 10, orders: 30 }, { ryan: 20, lab: 14, orders: 30 }); // lab rises at NOW + 10 min
  assert.equal(x.m.pickBest({ exclude: ['ryan'] }), 'orders', 'lab is flagged');
  for (let i = 2; i <= 5; i++) { // quiet checks up to 50 min after the rise
    x.time.now = NOW + (10 + i * 10) * MIN;
    setReadings(x, { ryan: 20, lab: 14, orders: 30 });
    await x.m.checkNow();
  }
  const cooling = x.m.list().find((r) => r.name === 'lab');
  assert.equal(cooling.inUse.quietMin, 50);
  assert.equal(accountView(cooling).inUse.freeAfter, iso(NOW + 70 * MIN));
  assert.equal(cooling.quiet, null);
  assert.equal(x.m.pickBest({ exclude: ['ryan'] }), 'orders', 'still avoided while cooling');
  x.time.now = NOW + 70 * MIN;
  await x.m.checkNow();
  const free = x.m.list().find((r) => r.name === 'lab');
  assert.equal(free.inUse, null);
  assert.deepEqual(free.quiet, { since: iso(NOW + 10 * MIN), free: true });
  assert.deepEqual(accountView(free).quiet, { since: iso(NOW + 10 * MIN), free: true });
  assert.equal(x.m.pickBest({ exclude: ['ryan'] }), 'lab', 'lab has the most left and is no longer flagged');
});

test('handleLimit: prefers an account nobody else seems to be on; all flagged -> the best flagged one, with someoneElse', async (t) => {
  const usage = { orders: { reading: { five_hour: win(10, R5 + 3600), seven_day: null } }, lab: { reading: { five_hour: win(50, R5 + 7200), seven_day: null } } };
  const hit = { at: iso(NOW), resetsAt: iso(R5 * 1000), source: 'stopfailure' };
  const flag = (verdict) => ({ base: null, checkedAt: iso(NOW), verdict, since: iso(NOW - MIN), up: 3, lastRiseAt: iso(NOW) });

  const one = world(t, { accounts: three, live: RYAN, usage });
  writeBusy(one.dataDir, { orders: flag('other') });
  assert.equal(one.m.pickBest({ exclude: ['ryan'] }), 'lab', 'orders has more left but is flagged');
  assert.deepEqual(await one.m.handleLimit(hit), { hitAccount: 'ryan', next: 'lab', switched: true, duplicate: false });

  const all = world(t, { accounts: three, live: RYAN, usage });
  writeBusy(all.dataDir, { orders: flag('other'), lab: flag('other') });
  assert.deepEqual(await all.m.handleLimit(hit), { hitAccount: 'ryan', next: 'orders', switched: true, duplicate: false, someoneElse: true });
  assert.equal(all.m.activeName(), 'orders');

  const maybe = world(t, { accounts: three, live: RYAN, usage });
  writeBusy(maybe.dataDir, { orders: flag('maybe-own') });
  assert.deepEqual(await maybe.m.handleLimit(hit), { hitAccount: 'ryan', next: 'orders', switched: true, duplicate: false }, 'maybe-own is not avoided');

  const stay = world(t, { accounts: three, live: LAB, usage });
  writeBusy(stay.dataDir, { lab: flag('other') });
  const r = await stay.m.handleLimit({ ...hit, resetsAt: R5 + 3600 }); // a duplicate of orders' window: stays on lab
  assert.equal(r.next, 'lab');
  assert.equal('someoneElse' in r, false, 'staying on the live account is not a switch target');
});
