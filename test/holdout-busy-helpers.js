// Shared by the busy-accounts verifier tests. Not a test file. Fake logins only.
import fs from 'node:fs';
import path from 'node:path';
import { world, oauth, tmp, readLog, NOW, DAY, secs } from './accounts-helpers.js';

export { NOW, DAY, oauth, tmp, secs };
export const MIN = 60_000;
export const HOUR = 3600_000;
export const STUB = path.join(import.meta.dirname, 'holdout-busy-stub.mjs');
export const RYAN = oauth('uuid-ryan');
export const LAB = oauth('uuid-lab');
export const ORDERS = oauth('uuid-orders');
export const UUID = { ryan: 'uuid-ryan', lab: 'uuid-lab', orders: 'uuid-orders' };
export const R0 = secs(NOW + 4 * HOUR);
export const RESET = { ryan: R0, lab: R0 + 60, orders: R0 + 120 };
export const msOf = (v) => (typeof v === 'number' ? v : Date.parse(v));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await sleep(25); }
}

// A world with the verifier stub as claude, a temp sessions dir, injectable liveness, and a log collector.
export function bw(t, { accounts = { ryan: RYAN, lab: LAB, orders: ORDERS }, live = RYAN, ...extra } = {}) {
  const logFile = path.join(tmp(t, 'am-bzlog-'), 'stub.log');
  const sessionsDir = tmp(t, 'am-bzsess-');
  const alive = new Set();
  const logs = [];
  const env = { ...process.env, BZ_LOG: logFile, BZ_STUB: '{}' };
  const w = world(t, { accounts, live, claude: { command: process.execPath, args: [STUB] }, env, sessionsDir, isAlive: (p) => alive.has(p), log: (...a) => logs.push(a.join(' ')), ...extra });
  Object.assign(w, { env, sessionsDir, alive, logs, logFile });
  w.opts = { sessionsDir, isAlive: (p) => alive.has(p), log: (...a) => logs.push(a.join(' ')), claude: { command: process.execPath, args: [STUB] }, env };
  // map {name: pct | {pct, reset, rotate, delete, exit}}; more: {delayMs}
  w.set = (map, more = {}) => {
    const per = {};
    for (const [n, v] of Object.entries(map)) per[UUID[n]] = { reset: RESET[n], ...(typeof v === 'number' ? { pct: v } : v) };
    env.BZ_STUB = JSON.stringify({ ...more, per });
  };
  w.tick = async (advance = 10 * MIN) => { w.time.now += advance; return w.m.checkNow(); };
  w.row = (n) => w.m.list().find((r) => r.name === n);
  w.ends = () => readLog(logFile).filter((e) => e.type === 'end');
  w.starts = () => readLog(logFile).filter((e) => e.type === 'start');
  w.chat = (pid, o = {}) => {
    fs.writeFileSync(path.join(sessionsDir, `${pid}.json`), JSON.stringify({
      pid, sessionId: o.sessionId ?? `sess-${pid}`, cwd: o.cwd ?? '/work/repo', startedAt: o.startedAt ?? w.time.now - HOUR,
      status: o.status ?? 'busy', statusUpdatedAt: o.statusUpdatedAt ?? w.time.now,
    }));
    if (o.alive !== false) alive.add(pid);
  };
  w.unchat = (pid) => fs.rmSync(path.join(sessionsDir, `${pid}.json`), { force: true });
  const acc = () => path.join(w.dataDir, 'accounts');
  w.historyFile = path.join(acc(), 'live-history.json');
  w.busyFile = path.join(acc(), 'busy.json');
  w.history = (entries) => { fs.mkdirSync(acc(), { recursive: true }); fs.writeFileSync(w.historyFile, JSON.stringify(entries)); };
  w.readHistory = () => JSON.parse(fs.readFileSync(w.historyFile, 'utf8'));
  w.readBusy = () => JSON.parse(fs.readFileSync(w.busyFile, 'utf8'));
  w.writeBusy = (o) => { fs.mkdirSync(acc(), { recursive: true }); fs.writeFileSync(w.busyFile, JSON.stringify(o)); };
  return w;
}

// Two checks of the same fake world: first at base levels, then (optionally after `between`) at the new levels.
export async function twoChecks(w, first, second, between) {
  w.set(first);
  await w.tick();
  between?.();
  w.set(second);
  return w.tick();
}
export const LEVELS = (lab) => ({ ryan: 10, lab, orders: 5 });
