// Holdouts: auto-switch prefers accounts nobody else is on (pickBest, handleLimit) and the switch notices.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { startServer } from '../src/server.js';
import { req } from './holdout-helpers.js';
import { tmp as ctmp, until as cuntil, makeWorld, calls as claudeCalls, readLog } from './codex-helpers.js';
import { bw, oauth, NOW, HOUR, secs, RYAN, LAB, ORDERS } from './holdout-busy-helpers.js';
import { win } from './accounts-helpers.js';

const R = secs(NOW + 2 * HOUR);
const at = new Date(NOW).toISOString();
const usage = { orders: { reading: { five_hour: win(10, R + 3600), seven_day: null } }, lab: { reading: { five_hour: win(50, R + 7200), seven_day: null } } };
const flag = (verdict) => ({ base: { pct: 10, resetsAt: R, at: at }, checkedAt: at, verdict, since: at, up: 3, lastRiseAt: at });
const stubFor = (w) => w.set({ ryan: { pct: 40, rotate: false }, lab: { pct: 50, rotate: true, reset: R + 7200 }, orders: { pct: 10, rotate: true, reset: R + 3600 } });
const limit = (w) => w.m.handleLimit({ at, resetsAt: new Date(R * 1000).toISOString(), source: 'stopfailure' });

test('handleLimit: a flagged best account is skipped for an unflagged one; the result has no someoneElse', async (t) => {
  const w = bw(t, { usage });
  w.writeBusy({ orders: flag('other') });
  stubFor(w);
  assert.equal(w.row('orders').inUse.by, 'someone-else');
  const r = await limit(w);
  assert.deepEqual(r, { hitAccount: 'ryan', next: 'lab', switched: true, duplicate: false });
  assert.equal(w.m.activeName(), 'lab');
  assert.deepEqual(w.ends().map((e) => e.uuid), ['uuid-lab'], 'the flagged account was not even checked');
  assert.equal(w.ends()[0].seen.expiresAt, 0, 'the pre-switch check (#2436) still forces a renewal');
});

test('handleLimit: every account with usage left flagged: switches to the best flagged one and says so', async (t) => {
  const w = bw(t, { usage });
  w.writeBusy({ orders: flag('other'), lab: flag('other') });
  stubFor(w);
  const r = await limit(w);
  assert.deepEqual(r, { hitAccount: 'ryan', next: 'orders', switched: true, duplicate: false, someoneElse: true });
  assert.equal(w.m.activeName(), 'orders');
});

test('handleLimit: a maybe-own verdict does not count as someone else', async (t) => {
  const w = bw(t, { usage });
  w.writeBusy({ orders: flag('maybe-own') });
  stubFor(w);
  assert.equal(w.row('orders').inUse.by, 'maybe-you');
  assert.deepEqual(await limit(w), { hitAccount: 'ryan', next: 'orders', switched: true, duplicate: false });
});

test('handleLimit: staying on the active account (a duplicate hit) never carries someoneElse, even if it is flagged', async (t) => {
  const w = bw(t, { usage, live: LAB });
  w.writeBusy({ lab: flag('other'), orders: flag('other') });
  stubFor(w);
  const r = await w.m.handleLimit({ at, resetsAt: R + 3600, source: 'stopfailure' }); // orders' stored 5h reset: not the live account's hit
  assert.deepEqual(r, { hitAccount: 'orders', next: 'lab', switched: false, duplicate: true });
});

test('pickBest() (manager) skips accounts flagged someone-else when an unflagged one has usage left', async (t) => {
  const w = bw(t, { usage });
  w.writeBusy({ orders: flag('other') });
  assert.equal(w.m.pickBest({ exclude: ['ryan'] }), 'lab');
  assert.equal(w.m.pickBest({ exclude: ['ryan', 'lab'] }), 'orders', 'a flagged one is still better than none');
  w.writeBusy({});
  assert.equal(w.m.pickBest({ exclude: ['ryan'] }), 'orders');
});

test('a manual switch to a flagged account is still allowed', async (t) => {
  const w = bw(t, { usage });
  w.writeBusy({ orders: flag('other') });
  const r = await w.m.use('orders', { reason: 'manual' });
  assert.equal(r.switched, true);
  assert.equal(w.m.activeName(), 'orders');
});

// ---- the notices ----

const SUFFIX = 'Someone else seems to be using b too: every account with usage left looks busy.';

async function chatSetup(t, decisions) {
  const handled = [];
  const manager = { hasAccounts: () => true, recordRateLimit() {}, close() {}, handleLimit: async (a) => { handled.push(a); return decisions.shift(); } };
  const notes = [];
  const srv = await startServer({
    port: 0, dataDir: ctmp(), projectsDir: ctmp('am-proj-'), webDir: path.join(ctmp('am-web-'), 'nope'),
    accounts: { manager, command: process.execPath, args: [], notify: (a, b) => notes.push([a, b]) },
  });
  t.after(() => srv.close());
  const limitHook = () => req(srv.port, 'POST', '/hook', { body: { session_id: 'chat', hook_event_name: 'StopFailure', error: 'rate_limit', error_details: { resetsAt: 1791655200 } } });
  return { handled, notes, limit: limitHook };
}

test('chat limit notice: someoneElse adds the warning to the switch notice; without it the text is unchanged', async (t) => {
  const s = await chatSetup(t, [{ hitAccount: 'a', next: 'b', switched: true, someoneElse: true }, { hitAccount: 'a', next: 'b', switched: true }]);
  await s.limit();
  await cuntil(() => s.notes.length === 1);
  assert.equal(s.notes[0][0], 'Claude account switched');
  assert.match(s.notes[0][1], /^Now on b \(a hit its usage limit\)\./);
  assert.ok(s.notes[0][1].includes(SUFFIX), s.notes[0][1]);
  await new Promise((r) => setTimeout(r, 30));
  await s.limit();
  await cuntil(() => s.notes.length === 2);
  assert.equal(s.notes[1][1], 'Now on b (a hit its usage limit). Type "continue" in the chat that stopped.');
});

const RESETS = 1791655200;
const ORIG = '11111111-1111-4111-8111-111111111111';
const HL1 = '22222222-2222-4222-8222-222222222221';
const CLAUDE_STUB = path.join(import.meta.dirname, 'fixtures', 'claude-stub.mjs');

test('run limit notice: someoneElse adds the warning to the headless-switch notice', async (t) => {
  const world = makeWorld();
  const projectsDir = ctmp('am-proj-');
  const work = fs.realpathSync(ctmp('am-work-'));
  const transcript = path.join(projectsDir, 'proj', 'orig.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'summary' })}\n${JSON.stringify({ cwd: work })}\n`);
  const log = path.join(world.base, 'stub.log');
  const decisions = [{ hitAccount: 'a', next: 'b', someoneElse: true }];
  const manager = { hasAccounts: () => true, handleLimit: async () => decisions.shift(), recordRateLimit() {}, close() {} };
  const notes = [];
  const steps = [{ lines: [{ type: 'system', subtype: 'init', session_id: HL1 }, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: RESETS, rateLimitType: 'five_hour' }, session_id: 'x' }], sleep: 1500 }];
  const env = { ...process.env, AM_STUB_LOG: log, AM_STUB_CALLS: claudeCalls(steps) };
  const srv = await startServer({
    port: 0, dataDir: ctmp(), projectsDir, webDir: path.join(ctmp('am-web-'), 'nope'), usageIntervalMs: 100,
    codex: { command: process.execPath, root: world.root, env: process.env, spawn: () => { const c = new EventEmitter(); c.pid = 0; c.stdin = { on() {}, end() {} }; c.stderr = { resume() {} }; c.stdout = Object.assign(new EventEmitter(), { setEncoding() {} }); setTimeout(() => { c.stdout.emit('end'); c.emit('close', 0); }, 10); return c; } },
    accounts: { manager, command: process.execPath, args: [CLAUDE_STUB], env, notify: (a, b) => notes.push([a, b]) },
  });
  t.after(() => srv.close());
  const id = srv.store.startRun({ title: 'Rot', repo: world.repo }).run.id;
  srv.store.linkSession(ORIG, id);
  const post = (body) => req(srv.port, 'POST', '/hook', { body });
  await post({ session_id: ORIG, hook_event_name: 'Notification', message: 'hi', transcript_path: transcript, cwd: work, permission_mode: 'acceptEdits' });
  await post({ session_id: ORIG, hook_event_name: 'StopFailure', error: 'rate_limit', error_details: { resetsAt: RESETS } });
  await cuntil(() => notes.length === 1);
  assert.equal(notes[0][0], 'Claude account switched');
  assert.match(notes[0][1], /^Run rot continues headless on account b\./);
  assert.ok(notes[0][1].includes(SUFFIX), notes[0][1]);
});
