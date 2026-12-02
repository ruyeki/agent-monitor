// Claude accounts manager: saved logins (vault), usage per account, swapping the live login, limit hand-offs,
// refreshes through Claude Code, saving rotated tokens back from the live file, and the background check that spots
// accounts someone else is using (busy.js).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import cp from 'node:child_process';
import { NAME, loadRegistry, saveRegistry, readUsage, writeUsage, removeUsage, withLock, readBusy, writeBusy, readLiveHistory, writeLiveHistory } from './state.js';
import { readCredsText, parseCreds, liveOauth, hasTokens, readOauthAccount, liveIdentity, parseOauth, validOauth, applySwap, credsPath } from './creds.js';
import { usageLeft, windowPct, limitedUntil, isAvailable, pickBest as best, attribute, toSecs, toMs, fromRateLimitInfo } from './usage.js';
import { recordWindows } from './record.js';
import { refreshLogin, checkLogin, signIn, liveReading } from './refresh.js';
import { startSignIn as beginSignIn } from './signin.js';
import { judge, inUseOf, quietOf, accountsSince, addLive } from './busy.js';
import { guardReal } from './paths.js';

const DUPLICATE_MS = 120_000;
const CHECK_RETRY_MS = 600_000;
const MAX_LIMIT_S = 7 * 86400; // a recorded reset is at most a week after the hit (a forged far-future one cannot park an account)
const LIMIT_WAIT_MS = 150_000; // longer than a refresh (120 s) holds the lock, so a limit during one waits instead of going to Codex
const REFRESH_AHEAD_MS = 7 * 86400_000;
const REFRESH_EVERY_MS = 6 * 3600_000;
const CHECK_EVERY_MS = 10 * 60_000;
const CHAT_KEEP_MS = 6 * 3600_000; // a chat not seen for this long is forgotten
const MAX_SESSION_BYTES = 64 * 1024;
const SESSION_FILE = /^\d+\.json$/; // never open anything else in sessions/: the <pid>.<id>.key files are secrets
const capReset = (secs, atMs) => (secs == null ? null : Math.min(secs, Math.floor(atMs / 1000) + MAX_LIMIT_S));
const iso = (ms) => new Date(ms).toISOString();
const isoOrNull = (v) => { const ms = toMs(v); return ms == null || ms <= 0 ? null : iso(ms); };
const key = (name) => `account/${name}`;
const hash = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');

function checkName(name) {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error(`invalid account name "${String(name).slice(0, 40)}" (a-z, 0-9, -; starts with a letter)`);
  return name;
}

function defaultIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } // ESRCH = gone
}

const inside = (dir, p) => {
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

export function createAccounts({
  dataDir, home, claudeJson = path.join(home, '.claude.json'), vault, claude = null, spawn = cp.spawn, clock = Date.now, env = process.env,
  limitWaitMs = LIMIT_WAIT_MS, sessionsDir = path.join(home, 'sessions'), isAlive = defaultIsAlive, log = console.error,
} = {}) {
  guardReal(sessionsDir, env);
  const checkFailed = new Map(); // name -> {at, error}: a pre-switch check that failed without a dead login; skipped for CHECK_RETRY_MS
  const saved = new Map(); // name -> hash of the login last written to or read from the vault (sync-back skips equal ones)
  const runUse = new Map(); // name -> ms of the last rate_limit_event a headless run of Ryan's reported on it
  const chats = new Map(); // sessionId -> {startedAt, lastBusyAt, seenAt}: Ryan's chats, from the sessions registry
  let watchingSince = null; // first chat sample: before it, runs and chats are unknown (they are only kept in memory)
  let ticking = null; // the background check running now
  let gen = 0; // bumped by close(): a running check stops before its next account
  let timers = [];
  let watcher = null;
  let debounce = null;

  const registry = () => loadRegistry(dataDir);
  const nameFor = (reg, uuid) => (uuid ? Object.keys(reg.accounts).find((n) => reg.accounts[n].accountUuid === uuid) ?? null : null);
  const identity = (reg) => liveIdentity({ home, claudeJson, reg });
  const activeOf = (reg) => nameFor(reg, identity(reg).accountUuid);
  // Why the live login's account is unknown (tokens but no usable account id), else null.
  const liveReason = () => { try { return identity(registry()).reason; } catch { return null; } };
  const need = (reg, name) => { if (!reg.accounts[checkName(name)]) throw new Error(`no account named "${name}"`); return reg.accounts[name]; };
  const note = (msg) => { try { log(msg); } catch { /* logging is best effort */ } };
  // someoneElse: the background check saw a rise none of Ryan's own use explains (pickBest prefers accounts without it).
  const accountsOf = (reg) => {
    const busy = readBusy(dataDir);
    return Object.keys(reg.accounts).map((n) => ({ name: n, saved: Boolean(reg.accounts[n].savedAt), usage: readUsage(dataDir, n), someoneElse: busy[n]?.verdict === 'other' }));
  };
  const usages = (names) => Object.fromEntries(names.map((n) => [n, readUsage(dataDir, n)]));
  // The registered account a reading or hit with this reset time belongs to (see usage.js attribute).
  const owner = (reg, active, secs) => attribute(Object.keys(reg.accounts), active, usages(Object.keys(reg.accounts)), secs);

  function activeName() {
    try { return activeOf(registry()); } catch { return null; }
  }
  const hasAccounts = () => { try { return Object.keys(registry().accounts).length > 0; } catch { return false; } };

  // Marks name's saved login fresh in the registry (caller holds the lock).
  function markSaved(reg, name, oauth) {
    const a = reg.accounts[name];
    if (!a) return;
    a.savedAt = iso(clock());
    a.refreshExpiresAt = isoOrNull(oauth.refreshTokenExpiresAt);
    saved.set(name, hash(oauth));
  }

  // Rows for `accounts list`; reads the registry, usage files, busy.json and the live file, never the vault.
  function list() {
    const reg = registry();
    const now = clock();
    const active = activeOf(reg);
    const busy = readBusy(dataDir);
    return Object.keys(reg.accounts).sort().map((name) => {
      const a = reg.accounts[name];
      const { reading, limit } = readUsage(dataDir, name);
      const until = limitedUntil(limit);
      const pct = (w) => (w ? windowPct(w, now) : null);
      const resets = (w) => (Number.isFinite(w?.resets_at) && w.resets_at * 1000 > now ? w.resets_at * 1000 : null);
      const available = isAvailable({ name, saved: Boolean(a.savedAt), usage: { reading, limit } }, now);
      const exp = toMs(a.refreshExpiresAt);
      const ctx = { live: name === active, usable: available && !(exp != null && exp <= now) }; // limited or no login: no quiet line
      return {
        name, email: a.email ?? null, accountUuid: a.accountUuid, active: name === active, saved: Boolean(a.savedAt), reading, limit,
        fiveHour: pct(reading?.five_hour), sevenDay: pct(reading?.seven_day), fiveHourResetsAt: resets(reading?.five_hour),
        sevenDayResetsAt: resets(reading?.seven_day), left: usageLeft(reading, now), limitedUntil: until != null && now < until ? until : null,
        available,
        refreshExpiresAt: a.refreshExpiresAt ?? null, checkedAt: isoOrNull(busy[name]?.checkedAt), inUse: inUseOf(busy[name], ctx), quiet: quietOf(busy[name], now, ctx),
      };
    });
  }

  async function add(name, { current = false, email = null } = {}) {
    checkName(name);
    if (!current) return saveLogin(name, await signIn({ claude, spawn, env, email }), email);
    const id = identity(registry());
    if (id.reason) throw new Error(id.reason);
    if (!validOauth(id.oauth)) throw new Error('there is no usable live login to save');
    return saveLogin(name, id, email);
  }

  // The Accounts page's sign-in (piped `claude auth login`, see signin.js); its done saves the login as add() does.
  function startSignIn(name, { email = null, timeoutMs, onUpdate } = {}) {
    checkName(name);
    const s = beginSignIn({ claude, spawn, env, email, timeoutMs, onUpdate });
    return { ...s, done: s.done.then((r) => saveLogin(name, r, email)) };
  }

  // Saves a signed-in login {oauth, email: found} as name, for every way in: one account per name, one name per account.
  async function saveLogin(name, { oauth, email: found = null }, email) {
    if (!validOauth(oauth)) throw new Error('the sign-in returned no usable login');
    return withLock(dataDir, async () => {
      const reg = registry();
      const other = nameFor(reg, oauth.accountUuid);
      if (other && other !== name) throw new Error(`that login is already saved as "${other}"`);
      const old = reg.accounts[name];
      if (old && old.accountUuid !== oauth.accountUuid) throw new Error(`"${name}" is a different account; remove it first`);
      await vault.set(key(name), JSON.stringify(oauth));
      const now = iso(clock());
      reg.accounts[name] = { accountUuid: oauth.accountUuid, email: found ?? email ?? old?.email ?? null, addedAt: old?.addedAt ?? now, savedAt: null, refreshExpiresAt: null };
      markSaved(reg, name, oauth);
      saveRegistry(dataDir, reg);
      return { name, email: reg.accounts[name].email, accountUuid: oauth.accountUuid };
    });
  }

  // The swap itself (caller holds the lock). Any failure before the write leaves .credentials.json untouched.
  // A live Claude process may rotate the token while the (slow) vault batch runs, so the file is re-read right before the
  // write; a changed file is saved again (same account only), at most 3 times.
  async function swap(name, reason) {
    const reg = registry();
    const entry = need(reg, name);
    let first;
    for (let attempt = 0; ; attempt++) {
      const curText = readCredsText(home);
      parseCreds(curText); // a corrupt file stops here, before any vault write
      const id = identity(reg);
      if (id.reason) throw new Error(`cannot tell which account the live login is: ${id.reason}; not switching`);
      const curOauth = id.oauth;
      const from = nameFor(reg, curOauth?.accountUuid);
      // A login nobody saved would survive only in `backup`, which the next swap overwrites.
      if (curOauth && !from) throw new Error('the live login is not a saved account; save it first: agent-monitor accounts add <name> --current');
      if (attempt === 0) first = from;
      else if (from !== first) throw new Error('the live login changed while switching; try again');
      const keys = from && from !== name ? [key(name), key(from)] : [key(name)];
      const got = await vault.getMany(keys);
      const writes = {};
      if (from && JSON.stringify(curOauth) !== got[key(from)]) writes[key(from)] = JSON.stringify(curOauth);
      else if (from) saved.set(from, hash(curOauth));
      if (from === name) {
        // Already live: the live file is newer than the vault, so only save it back.
        if (writes[key(from)]) { await vault.setMany(writes); markSaved(reg, from, curOauth); saveRegistry(dataDir, reg); }
        return { from, to: name, switched: false };
      }
      const target = entry.savedAt ? parseOauth(got[key(name)]) : null; // a login marked dead stays out of use
      if (!target) {
        entry.savedAt = null;
        saveRegistry(dataDir, reg);
        throw new Error(`no saved login for "${name}"; run: agent-monitor accounts add ${name}`);
      }
      if (target.accountUuid !== entry.accountUuid) throw new Error(`the saved login for "${name}" belongs to another account`);
      if (curText != null) writes.backup = curText;
      await vault.setMany(writes);
      if (writes[key(from)]) markSaved(reg, from, curOauth);
      if (readCredsText(home) !== curText) {
        if (attempt >= 3) throw new Error('the live login keeps changing; try again');
        continue;
      }
      applySwap(home, curText, target);
      saved.set(name, hash(target));
      const at = iso(clock());
      const prev = reg.live;
      reg.lastSwitch = { from, to: name, at, reason };
      reg.live = { accountUuid: target.accountUuid, oauthAccount: readOauthAccount(claudeJson)?.accountUuid ?? null, organizationUuid: target.organizationUuid ?? null, at };
      saveRegistry(dataDir, reg);
      noteLive(prev, reg.live);
      return { from, to: name, switched: true };
    }
  }

  // Adds a live-login change to live-history.json (caller holds the lock). Never throws: the switch has already happened.
  function noteLive(prev, live) {
    try {
      const h = addLive(readLiveHistory(dataDir), prev, live?.accountUuid, live?.at, clock());
      if (h) writeLiveHistory(dataDir, h);
    } catch { /* the history is best effort */ }
  }

  const use = (name, { reason = 'manual', waitMs } = {}) => withLock(dataDir, () => swap(checkName(name), reason), waitMs == null ? {} : { waitMs });

  async function remove(name) {
    return withLock(dataDir, async () => {
      const reg = registry();
      need(reg, name);
      await vault.delete(key(name));
      delete reg.accounts[name];
      saved.delete(name);
      saveRegistry(dataDir, reg);
      removeUsage(dataDir, name);
      return { name };
    });
  }

  // reading {five_hour, seven_day} (statusline windows); name null = attribute by five_hour.resets_at.
  // Never throws; -> the account it was recorded on, or null.
  function recordReading(name, reading, { touch = false } = {}) {
    try { return recordWindows({ dataDir, home, claudeJson, name, reading, now: clock(), touch }); } catch { return null; }
  }

  // A hit without a reset time keeps a stored limit that is still in force (it would only lose information).
  function recordLimit(name, { at, resetsAt = null } = {}) {
    try {
      if (!name || !registry().accounts[name]) return false;
      const u = readUsage(dataDir, name);
      const atMs = toMs(at) ?? clock();
      const secs = capReset(toSecs(resetsAt), atMs);
      if (secs == null && (limitedUntil(u.limit) ?? 0) > atMs) return true;
      writeUsage(dataDir, name, { ...u, limit: { at: iso(atMs), resetsAt: secs } });
      return true;
    } catch { return false; }
  }

  // A stream-json rate_limit_info: its windows as a reading (stamped now, a call just confirmed them), and a limit
  // when status is rejected. Sync, never throws. -> the account it was recorded on, or null.
  function record(name, info) {
    try {
      const target = recordReading(name, fromRateLimitInfo(info), { touch: true }) ?? name ?? activeName();
      if (info?.status === 'rejected') recordLimit(target, { at: clock(), resetsAt: Number.isFinite(info.resetsAt) ? info.resetsAt : null });
      return target;
    } catch { return null; }
  }

  // record() for callers outside the manager (headless runs, claude-resume.js): that is Ryan's own use of the account,
  // which explains a rise there. Checks, refresh() and readActive() record through record() and are not.
  function recordRateLimit(name, info) {
    const target = record(name, info);
    if (target) runUse.set(target, clock());
  }

  function pickBest({ exclude = [] } = {}) {
    try { return best(accountsOf(registry()), clock(), exclude); } catch { return null; }
  }

  // A limit hit -> which account hit it, and the account to continue on (switching the live login when needed).
  // someoneElse: true when that account is another one that someone else seems to be using (every unflagged one was out).
  // Never throws; a failed swap returns next null with error, and the caller falls back to Codex.
  async function handleLimit(info) {
    const { runAccount = null, at = null, resetsAt = null, source = 'limit' } = info ?? {};
    let hit = null;
    let duplicate = false;
    try {
      const reg = registry();
      const names = Object.keys(reg.accounts);
      if (!names.length) return { next: null };
      const active = activeOf(reg);
      const atMs = toMs(at) ?? clock();
      const secs = toSecs(resetsAt);
      hit = runAccount ?? owner(reg, active, secs);
      if (!runAccount) {
        const since = reg.lastSwitch ? atMs - (toMs(reg.lastSwitch.at) ?? 0) : Infinity;
        const recent = reg.lastSwitch && since >= 0 && since < DUPLICATE_MS;
        if (hit !== active) duplicate = true;
        else if (recent) { // a chat hit is not tied to a run: at most one switch per window, whatever reset time it claims
          duplicate = true;
          hit = secs == null ? reg.lastSwitch.from ?? null : null;
        }
      }
      if (hit) recordLimit(hit, { at: atMs, resetsAt: secs });
      const now = clock();
      const accounts = accountsOf(registry());
      const avail = (n) => isAvailable(accounts.find((a) => a.name === n), now);
      const exclude = hit ? [hit] : [];
      let next = duplicate && active && avail(active) ? active : best(accounts, now, exclude);
      if (next && next !== active) {
        const id = identity(reg);
        // Refreshing an account that may be the live one would kill the live token.
        if (id.reason) throw new Error(`cannot tell which account the live login is: ${id.reason}; not switching`);
      }
      const failed = [];
      const moved = (to, switched) => ({ hitAccount: hit, next: to, switched, duplicate, ...(readBusy(dataDir)[to]?.verdict === 'other' ? { someoneElse: true } : {}) });
      while (next) {
        if (next === active) return { hitAccount: hit, next, switched: false, duplicate };
        let ok = false;
        const recent = checkFailed.get(next);
        if (recent && clock() - recent.at < CHECK_RETRY_MS) failed.push(`${next}: ${recent.error}`); // failed lately: do not spawn again
        else try { // check the saved login first: a dead one is marked by refresh() and the next best is tried
          await refresh(next, { waitMs: limitWaitMs });
          ok = isAvailable(accountsOf(registry()).find((a) => a.name === next), clock());
        } catch (e) {
          failed.push(`${next}: ${e.message}`);
          if (e.code !== 'LOGIN_DEAD') checkFailed.set(next, { at: clock(), error: e.message }); // dead logins are marked in the registry
        }
        if (ok) {
          const r = await use(next, { reason: `${source} limit${hit ? ` on ${hit}` : ''}`, waitMs: limitWaitMs });
          return moved(next, r.switched);
        }
        const live = activeName();
        if (live !== active) { // a concurrent limit hit switched the login while this one waited: do not switch twice
          if (live) return moved(live, false);
          throw new Error(`the live login changed during the check and is no longer a known account: ${liveReason() ?? 'unknown'}; not switching`);
        }
        exclude.push(next);
        next = best(accountsOf(registry()), clock(), exclude);
      }
      return { hitAccount: hit, next: null, switched: false, duplicate, ...(failed.length ? { error: `no saved login could be used (${failed.join('; ')})` } : {}) };
    } catch (e) {
      return { hitAccount: hit, next: null, switched: false, duplicate, error: e.message };
    }
  }

  // The saved login of a non-live account, for a refresh or a check (caller holds the lock).
  async function savedLogin(name, doing) {
    const reg = registry();
    need(reg, name);
    const id = identity(reg);
    if (id.reason) throw new Error(`cannot tell which account the live login is: ${id.reason}; not ${doing}`);
    if (nameFor(reg, id.accountUuid) === name) throw new Error(`"${name}" is the live login; Claude Code refreshes it itself`);
    const login = parseOauth(await vault.get(key(name)));
    if (!login) throw new Error(`no saved login for "${name}"`);
    return login;
  }

  // A login Claude Code reported dead: not available again until it is re-added or saved back (caller holds the lock).
  function markDead(name) {
    const dead = registry();
    const a = dead.accounts[name];
    if (a) { a.savedAt = null; a.refreshExpiresAt = null; saved.delete(name); saveRegistry(dataDir, dead); }
  }

  // Refreshes a non-active account's saved login through Claude Code, holding the lock so no swap reads a stale token.
  async function refresh(name, { waitMs } = {}) {
    return withLock(dataDir, async () => {
      const login = await savedLogin(name, 'refreshing');
      let oauth;
      try {
        ({ oauth } = await refreshLogin(login, { claude, spawn, env, onRateLimit: (info) => record(name, info) }));
      } catch (e) {
        if (e.code === 'LOGIN_DEAD') markDead(name);
        throw e;
      }
      await vault.set(key(name), JSON.stringify(oauth));
      checkFailed.delete(name);
      const fresh = registry();
      markSaved(fresh, name, oauth);
      saveRegistry(dataDir, fresh);
      return { name, refreshExpiresAt: fresh.accounts[name]?.refreshExpiresAt ?? null };
    }, waitMs == null ? {} : { waitMs });
  }

  // The background check of a non-active account: its saved login as it is (refresh.js checkLogin), under the lock like
  // refresh(). A renewal Claude Code made is saved before anything else can fail (the old refresh token no longer works).
  // -> the rate_limit_infos seen; throws when there was none.
  async function checkAccount(name) {
    return withLock(dataDir, async () => {
      const login = await savedLogin(name, 'checking');
      const infos = [];
      let r;
      try {
        r = await checkLogin(login, { claude, spawn, env, onRateLimit: (info) => infos.push(info) });
      } catch (e) {
        if (e.code === 'LOGIN_DEAD') markDead(name);
        throw e;
      }
      if (r.renewed) {
        await vault.set(key(name), JSON.stringify(r.oauth));
        const fresh = registry();
        markSaved(fresh, name, r.oauth);
        saveRegistry(dataDir, fresh);
      }
      for (const info of infos) record(name, info);
      if (!infos.length) throw new Error('Claude Code returned no usage reading');
      checkFailed.delete(name);
      return infos;
    });
  }

  // A fresh reading for the live login's account without touching its tokens (refresh.js liveReading). Recorded only
  // when the live account is the same before and after, so a switch meanwhile cannot misfile it. -> {name, infos}
  async function readLive({ timeoutMs } = {}) {
    const name = activeName();
    if (!name) throw new Error(liveReason() ?? 'the live login is not a saved account');
    const infos = await liveReading({ claude, spawn, env, home, dataDir, timeoutMs });
    if (activeName() !== name) throw new Error('the live login changed during the reading; nothing was recorded');
    for (const info of infos) record(name, info);
    return { name, infos };
  }
  const readActive = async (opts) => ({ name: (await readLive(opts)).name });

  // Refreshes the non-active accounts whose refresh token expires within 7 days. -> [{name, ok, error?}]
  async function refreshDue() {
    const out = [];
    let reg;
    try { reg = registry(); } catch (e) { return [{ name: null, ok: false, error: e.message }]; }
    const active = activeName();
    const now = clock();
    for (const [name, a] of Object.entries(reg.accounts).sort(([x], [y]) => (x < y ? -1 : 1))) {
      const exp = toMs(a.refreshExpiresAt);
      if (name === active || exp == null || exp - now > REFRESH_AHEAD_MS) continue;
      try { await refresh(name); out.push({ name, ok: true }); } catch (e) { out.push({ name, ok: false, error: e.message }); }
    }
    return out;
  }

  // Saves the live login to its account's vault entry when it changed (live processes rotate refresh tokens).
  // -> true saved, false nothing to save, null failed (retried on the next check).
  let syncing = null;
  // Checked once without the lock (cheap), then again under it: a swap in between may have changed the file.
  // Work due: a login to save, and/or a new carried identity (reg.live) to record. null when neither.
  const pending = () => {
    const reg = registry();
    const id = identity(reg);
    const raw = liveOauth(home);
    const oa = readOauthAccount(claudeJson);
    const oaUuid = oa?.accountUuid ?? null;
    const carried = reg.live;
    let live = null;
    if (hasTokens(raw) && raw.accountUuid && (carried?.accountUuid !== raw.accountUuid || (carried.oauthAccount ?? null) !== oaUuid)) {
      const org = raw.organizationUuid ?? (oaUuid === raw.accountUuid ? oa.organizationUuid : null);
      live = { accountUuid: raw.accountUuid, oauthAccount: oaUuid, organizationUuid: org ?? null, at: iso(clock()) };
    } else if (hasTokens(raw) && !raw.accountUuid && id.oauth && carried?.accountUuid === id.accountUuid && oaUuid === carried.accountUuid && carried.oauthAccount !== oaUuid) {
      live = { ...carried, oauthAccount: oaUuid }; // .claude.json caught up: confirmed
    }
    const name = id.oauth ? nameFor(reg, id.oauth.accountUuid) : null;
    const save = name && saved.get(name) !== hash(id.oauth);
    return save || live ? { reg, name: save ? name : null, oauth: id.oauth, live } : null;
  };
  async function doSync() {
    try {
      if (!pending()) return false;
      return await withLock(dataDir, async () => {
        const p = pending();
        if (!p) return false;
        if (p.name) {
          await vault.set(key(p.name), JSON.stringify(p.oauth));
          markSaved(p.reg, p.name, p.oauth);
        }
        const prev = p.reg.live;
        if (p.live) p.reg.live = p.live;
        saveRegistry(dataDir, p.reg);
        if (p.live) noteLive(prev, p.live);
        return Boolean(p.name);
      }, { waitMs: 5000 });
    } catch { return null; }
  }
  const syncBack = () => { if (!syncing) syncing = doSync().finally(() => { syncing = null; }); return syncing; };

  // Ryan's chats from <sessionsDir>/<pid>.json: when each started and was last busy. Agent Monitor's own helpers
  // (cwd inside dataDir: live-reading, chat-wake) are not Ryan's use. Never throws.
  function sampleChats() {
    const now = clock();
    watchingSince ??= now;
    let files = [];
    try { files = fs.readdirSync(sessionsDir).filter((f) => SESSION_FILE.test(f)); } catch { /* no sessions folder yet */ }
    for (const f of files) {
      let s;
      try {
        const file = path.join(sessionsDir, f);
        if (fs.statSync(file).size > MAX_SESSION_BYTES) continue;
        s = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch { continue; }
      if (!s || !Number.isInteger(s.pid) || typeof s.sessionId !== 'string' || !s.sessionId || !Number.isFinite(s.startedAt)) continue;
      if (typeof s.cwd === 'string' && inside(dataDir, s.cwd)) continue;
      let alive = false;
      if (s.status === 'busy') { try { alive = Boolean(isAlive(s.pid)); } catch { /* treat as gone */ } }
      const busyAt = alive ? now : Number.isFinite(s.statusUpdatedAt) ? s.statusUpdatedAt : null;
      const prev = chats.get(s.sessionId)?.lastBusyAt ?? null;
      chats.set(s.sessionId, { startedAt: s.startedAt, lastBusyAt: busyAt == null ? prev : Math.max(prev ?? busyAt, busyAt), seenAt: now });
    }
    for (const [id, c] of chats) if (now - c.seenAt > CHAT_KEEP_MS) chats.delete(id);
  }

  // Could Ryan's own use explain a rise on name between t0 and t1? Yes when t0 is from before Agent Monitor started
  // watching, a run of his reported on it since t0, or a chat busy in the interval could be on it (live-history.json).
  function maybeOwn(name, t0, t1) {
    if (watchingSince == null || t0 < watchingSince) return true;
    if ((runUse.get(name) ?? -Infinity) >= t0) return true;
    const reg = registry();
    const uuid = reg.accounts[name]?.accountUuid;
    const hist = readLiveHistory(dataDir);
    const history = hist.length ? hist : reg.live?.accountUuid ? [{ accountUuid: reg.live.accountUuid, at: reg.live.at }] : [];
    for (const c of chats.values()) {
      if (c.lastBusyAt == null || c.lastBusyAt < t0 || c.startedAt > t1) continue;
      const on = accountsSince(history, c.startedAt);
      if (!on || on.has(uuid)) return true;
    }
    return false;
  }

  // One background check: every account with a working saved login and usage left, one at a time (one claude at a time),
  // then the rise rule (busy.js) into busy.json. A failure is logged and leaves that account's state; the next tick retries.
  // -> [{name, ok, skipped?, error?}]
  async function tick() {
    const g = gen;
    const out = [];
    sampleChats();
    let names;
    try { names = Object.keys(registry().accounts).sort(); } catch (e) {
      note(`Account check: ${e.message}`);
      return [{ name: null, ok: false, error: e.message }];
    }
    for (const name of names) {
      if (g !== gen) break;
      try {
        const reg = registry();
        const a = reg.accounts[name];
        if (!a) continue;
        const now = clock();
        const exp = toMs(a.refreshExpiresAt);
        const skipped = !a.savedAt ? 'no-login' : exp != null && exp <= now ? 'login-expired'
          : !isAvailable({ name, saved: true, usage: readUsage(dataDir, name) }, now) ? 'limited' : null;
        if (skipped) { out.push({ name, ok: false, skipped }); continue; }
        let infos;
        if (activeOf(reg) === name) {
          const r = await withLock(dataDir, () => readLive()); // never beside a refresh, a pre-switch check or a switch
          if (r.name !== name) throw new Error('the live login changed before the check');
          infos = r.infos;
        } else infos = await checkAccount(name);
        sampleChats();
        const t1 = clock();
        const five = infos.map((i) => fromRateLimitInfo(i).five_hour).filter(Boolean).at(-1) ?? null;
        const busy = readBusy(dataDir);
        busy[name] = judge(busy[name], five, t1, (t0) => maybeOwn(name, t0, t1));
        const known = registry().accounts;
        writeBusy(dataDir, Object.fromEntries(Object.keys(busy).filter((n) => Object.hasOwn(known, n)).map((n) => [n, busy[n]])));
        out.push({ name, ok: true });
      } catch (e) {
        note(`Account check for "${name}" failed: ${e.message}`);
        out.push({ name, ok: false, error: e.message });
      }
    }
    return out;
  }
  // Runs a background check now; while one runs, a second call gets the running one.
  const checkNow = () => { if (!ticking) ticking = tick().finally(() => { ticking = null; }); return ticking; };

  // Watches the live file (fs.watch + an mtime poll) for sync-back, runs refreshDue every 6 h and the background check
  // every checkMs (0, or AGENT_MONITOR_BUSY_CHECK=off: no check), sampling chats every minute meanwhile.
  function startSync({ intervalMs = 15_000, refreshMs = REFRESH_EVERY_MS, checkMs = CHECK_EVERY_MS } = {}) {
    close();
    const file = credsPath(home);
    let last = null;
    const stamp = () => { try { const s = fs.statSync(file); return `${s.mtimeMs}:${s.size}`; } catch { return null; } };
    const check = () => {
      const s = stamp();
      if (s === last) return;
      last = s;
      syncBack().then((r) => { if (r === null && last === s) last = null; });
    };
    try {
      watcher = fs.watch(home, { persistent: false }, (_ev, f) => {
        if (f && String(f) !== '.credentials.json') return;
        clearTimeout(debounce);
        debounce = setTimeout(check, 300);
      });
      watcher.on('error', () => {});
    } catch { watcher = null; }
    const poll = setInterval(check, intervalMs);
    const first = setTimeout(() => { refreshDue().catch(() => {}); }, Math.min(60_000, refreshMs));
    const every = setInterval(() => { refreshDue().catch(() => {}); }, refreshMs);
    timers = [poll, first, every];
    if (checkMs > 0 && env.AGENT_MONITOR_BUSY_CHECK !== 'off') {
      const run = () => { checkNow().catch(() => {}); };
      sampleChats();
      timers.push(setInterval(sampleChats, Math.min(60_000, checkMs)), setTimeout(() => {
        run();
        const t = setInterval(run, checkMs);
        t.unref?.();
        timers.push(t);
      }, Math.min(120_000, checkMs)));
    }
    for (const t of timers) t.unref?.();
    check();
  }

  function close() {
    gen++;
    for (const t of timers) clearInterval(t); // clears timeouts too
    clearTimeout(debounce);
    timers = [];
    try { watcher?.close(); } catch { /* closed */ }
    watcher = null;
  }

  return {
    list, liveReason, activeName, hasAccounts, add, startSignIn, use, remove, recordReading, recordRateLimit, recordLimit, pickBest, handleLimit,
    refresh, readActive, refreshDue, syncBack, checkNow, startSync, close,
  };
}
