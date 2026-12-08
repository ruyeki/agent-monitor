// One HTTP server on 127.0.0.1: REST + SSE (/api), MCP (/mcp), hooks (/hook) and the built UI.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { openStore } from './store.js';
import { createMedia } from './media.js';
import { createHooks } from './hooks.js';
import { createMcpHandler } from './mcp.js';
import { openUsage } from './usage.js';
import { usageStats, versionStats, runAttribution, sum } from './stats.js';
import { createCodex } from './codex.js';
import { createClaudeResume } from './claude-resume.js';
import { createChatWake } from './chat-wake.js';
import { toTokens, emptyAcc } from './attribution.js';
import { contextOf } from './context.js';
import { classifyChanges, redact } from './ledger.js';
import { createAccountsApi } from './accounts/api.js';
import { createFactory } from './factory.js';

const MAX_BODY = 5 * 1024 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.map': 'application/json',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const NO_BUILD = '<!doctype html><meta charset="utf-8"><title>Agent Monitor</title><p>Agent Monitor is running, but the UI is not built. Run <code>npm run build</code>.</p>';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function send(res, status, body, type = 'application/json') {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) reject(new HttpError(413, 'Body too large.'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// A switch onto an account someone else seems to be using (handleLimit someoneElse): say so in the notice.
const busyNote = (d) => (d?.someoneElse ? ` Someone else seems to be using ${d.next} too: every account with usage left looks busy.` : '');

const parseJson = (raw) => {
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw new HttpError(400, 'Body is not valid JSON.'); }
};

export async function startServer({
  port = 4747, dataDir = path.join(os.homedir(), '.claude', 'agent-monitor'),
  projectsDir = path.join(os.homedir(), '.claude', 'projects'), webDir = fileURLToPath(new URL('../web/dist', import.meta.url)),
  usageIntervalMs = 5000, codex = null, accounts = null, factory = null,
} = {}) {
  const store = openStore(dataDir);
  const usage = await openUsage({ dataDir, projectsDir });
  let hooks;
  const media = createMedia({ store, dataDir, callerOf: (input) => hooks?.callerOf('attach_media', input) ?? null });
  const streams = new Set();
  let hostPorts = [];
  let mcp;
  // Codex hand-off. Only a caller that passes the codex option can spawn anything; otherwise a limit hit is only recorded.
  const launcher = createCodex({
    store, usage, enabled: Boolean(codex), command: codex?.command, args: codex?.args, root: codex?.root, spawn: codex?.spawn,
    killTree: codex?.killTree, env: codex?.env, onChange: () => store.bus.emit('change', { type: 'usage' }),
  });
  // Claude account rotation (only with the accounts option): a limit moves the run to the next account in a headless
  // `claude --resume`; Codex takes over only when no account is left or the switch fails.
  const manager = accounts?.manager ?? null;
  const notify = (title, text) => { try { accounts?.notify?.(title, text); } catch { /* a notification is best effort */ } };
  const claudeResume = manager ? createClaudeResume({
    store, projectsDir, manager, onRunLimit: (id, info) => onRunLimit(id, info), command: accounts.command, args: accounts.args, spawn: accounts.spawn,
    killTree: accounts.killTree, env: accounts.env, onChange: () => store.bus.emit('change', { type: 'usage' }),
  }) : null;
  // Wakes a stopped plain chat in place; on only when the caller passes accounts.sessionsDir (the real server does).
  const chatWake = manager && accounts.sessionsDir ? createChatWake({
    sessionsDir: accounts.sessionsDir, command: accounts.command, args: accounts.args, spawn: accounts.spawn, killTree: accounts.killTree,
    env: accounts.env, modeOf: (sid) => store.sessionMode(sid), cwd: path.join(dataDir, 'chat-wake'),
  }) : null;
  async function onRunLimit(runId, info) {
    if (!manager) return launcher.trigger(runId, info);
    const ra = store.runAccount(runId);
    if (ra?.resumed_at && Date.parse(info.at) <= Date.parse(ra.resumed_at)) return; // a hit from before the switch
    if (!store.markLimit(runId, info)) return;
    store.bus.emit('change', { type: 'usage' });
    if (manager.hasAccounts()) {
      let d;
      try { d = await manager.handleLimit({ runAccount: ra?.account ?? null, at: info.at, resetsAt: info.resetsAt, source: info.source }); } catch (e) { d = { next: null, error: e.message }; }
      if (d?.next) {
        claudeResume.stop(runId);
        store.resumeOnAccount(runId, { account: d.next, hit: d.hitAccount ?? null });
        notify('Claude account switched', `Run ${runId} continues headless on account ${d.next}. Other chats that stopped: type "continue".${busyNote(d)}`);
        if (store.getRun(runId)?.status === 'active') await claudeResume.start(runId); // a waiting run starts when Ryan answers
        return;
      }
      store.logRun(runId, d?.error ? `Account switch failed: ${d.error}; handing over to Codex` : 'All Claude accounts are out of usage; handing over to Codex');
    }
    await launcher.trigger(runId, info, { marked: true });
  }
  // A limit in a chat that is not a tracked run: switch the login, then wake the chat (or tell Ryan which chat to continue).
  async function onChatLimit(info) {
    if (!manager?.hasAccounts() || chatWake?.isHelper(info.sessionId)) return; // a wake helper's own hook events never start another wake
    const d = await manager.handleLimit({ runAccount: null, at: info.at, resetsAt: info.resetsAt, source: info.source });
    if (d?.error) return notify('Claude account switch failed', d.error);
    if (!d?.next) return d?.duplicate ? undefined : notify('Claude accounts all out', 'Every Claude account is at its usage limit.');
    const switched = Boolean(d.switched);
    const now = `Now on ${d.next} (${d.hitAccount} hit its usage limit).${busyNote(d)}`;
    if (!chatWake) return switched ? notify('Claude account switched', `${now} Type "continue" in the chat that stopped.`) : undefined;
    const r = await chatWake.wake(info.sessionId, { account: d.next });
    if (r.quiet) return; // a repeat or joined wake: one forged event must not mean one notification
    const q = r.name ? `"${r.name}"` : 'the chat that stopped';
    if (r.ok) notify(switched ? 'Claude account switched' : 'Claude chat continues', switched ? `${now} ${q} continues by itself.` : `${q} continues on ${d.next}.`);
    else if (switched) notify('Claude account switched', `${now} Type "continue" in ${q}.`);
    else if (r.found) notify('Claude chat stopped', `Type "continue" in ${q}.`);
  }
  // Ryan answered a gate: a Codex run continues on its thread, a run on another Claude account in its headless session,
  // a stopped one loses its child.
  const afterRespond = (runId) => {
    const r = store.getRun(runId);
    if (r?.provider === 'codex') {
      if (r.status === 'active') launcher.resume(runId).catch(() => {});
      else if (r.status === 'stopped') launcher.stop(runId);
    } else if (claudeResume && store.runAccount(runId)) {
      if (r?.status === 'active') claudeResume.resume(runId).catch(() => {});
      else if (r?.status === 'stopped') claudeResume.stop(runId);
    }
  };

  // The Accounts page API (/api/accounts*). liveRuns = Claude runs with an open chat: a waiting run's chat stays open
  // (the lead waits in the background, helpers may still work), so it counts too; a Codex run has no Claude chat.
  const accountsApi = createAccountsApi({
    manager,
    emit: () => store.bus.emit('change', { type: 'usage' }),
    liveRuns: () => store.listRuns().filter((r) => (r.status === 'active' || r.status === 'waiting') && r.provider !== 'codex').length,
  });

  // Factory decision cards from Hephaestus (only with the factory option; the real server passes it).
  const factoryCards = factory ? createFactory({ ...factory, onChange: () => store.bus.emit('change', { type: 'factory' }) }) : null;

  const handleApi = async (req, res, url) => {
    const m = (re) => re.exec(url.pathname);
    const method = req.method;
    const body = () => readBody(req).then(parseJson);
    let g;

    if (await accountsApi.handle(req, res, url, body)) return;
    if (method === 'GET' && url.pathname === '/api/factory') {
      return send(res, 200, factoryCards?.status() ?? { enabled: false, ok: null, error: null, checkedAt: null, okAt: null, cards: [] });
    }
    if (method === 'POST' && (g = m(/^\/api\/factory\/([^/]+)\/(reply|resolve)$/))) {
      const id = /^[1-9]\d{0,15}$/.test(g[1]) ? Number(g[1]) : 0;
      if (!id) return send(res, 400, { error: 'Bad card id.' });
      if (!factoryCards) return send(res, 404, { error: 'No such card.' });
      const r = g[2] === 'reply' ? await factoryCards.reply(id, (await body())?.text) : await factoryCards.resolve(id);
      return send(res, r.error ? r.status : 200, r.error ? { error: r.error } : r.card ? { card: r.card } : { ok: true });
    }
    if (method === 'GET' && url.pathname === '/api/runs') return send(res, 200, store.listRuns());
    if (method === 'GET' && (g = m(/^\/api\/runs\/([^/]+)$/))) {
      const d = store.detail(decodeURIComponent(g[1]));
      return d ? send(res, 200, withTokens(d)) : send(res, 404, { error: 'No such run.' });
    }
    if (method === 'GET' && (g = m(/^\/api\/runs\/([^/]+)\/media$/))) {
      const id = decodeURIComponent(g[1]);
      if (!store.getRun(id)) return send(res, 404, { error: 'No such run.' });
      return send(res, 200, store.mediaOf(id).map((r) => ({ ...r, url: `/api/media/${r.id}` })));
    }
    if (method === 'GET' && (g = m(/^\/api\/media\/([^/]+)$/))) return serveMedia(req, res, g[1]);
    if (method === 'GET' && (g = m(/^\/api\/runs\/([^/]+)\/ledger$/))) {
      const id = decodeURIComponent(g[1]);
      if (!store.getRun(id)) return send(res, 404, { error: 'No such run.' });
      const rows = store.changesOf(id);
      // Only a run from before the Ledger (no changes rows at all) falls back to the activity log (summary as input, no result).
      if (!rows.length) for (const a of store.toolActivity(id)) {
        rows.push({ id: `a${a.id}`, agentId: a.agentId, at: a.at, tool: a.tool, input: redact(a.summary), result: null, outcome: a.outcome });
      }
      return send(res, 200, classifyChanges(rows));
    }
    if (method === 'GET' && (g = m(/^\/api\/runs\/([^/]+)\/activity$/))) {
      const id = decodeURIComponent(g[1]);
      if (!store.getRun(id)) return send(res, 404, { error: 'No such run.' });
      const agent = url.searchParams.get('agent');
      if (!agent) return send(res, 400, { error: 'agent is required.' });
      return send(res, 200, store.agentActivity(id, agent, url.searchParams.get('limit') || 50));
    }
    if (method === 'POST' && (g = m(/^\/api\/runs\/([^/]+)\/respond$/))) {
      const b = await body();
      const r = store.respond(decodeURIComponent(g[1]), { action: b.action, text: typeof b.text === 'string' ? b.text : '' });
      if (r.run) afterRespond(r.run.id);
      return send(res, r.notFound ? 404 : r.error ? 400 : 200, r.error ? { error: r.error } : r.run);
    }
    if (method === 'POST' && (g = m(/^\/api\/runs\/([^/]+)\/stop$/))) {
      const r = store.stopRun(decodeURIComponent(g[1]));
      if (r.run) { launcher.stop(r.run.id); claudeResume?.stop(r.run.id); }
      return send(res, r.notFound ? 404 : r.error ? 400 : 200, r.error ? { error: r.error } : r.run);
    }
    if (method === 'GET' && (g = m(/^\/api\/runs\/([^/]+)\/wait$/))) return handleWait(req, res, decodeURIComponent(g[1]), url);

    if (method === 'GET' && url.pathname === '/api/workflow') {
      return send(res, 200, { published: store.published(), draft: store.draft() });
    }
    if (method === 'PUT' && url.pathname === '/api/workflow/draft') {
      const r = store.saveDraft((await body()).workflow);
      return send(res, r.error ? 400 : 200, r.error ? { error: r.error } : r.draft);
    }
    if (method === 'DELETE' && url.pathname === '/api/workflow/draft') return send(res, 200, store.resetDraft());
    if (method === 'POST' && url.pathname === '/api/workflow/publish') {
      const r = store.publish();
      return send(res, r.errors ? 400 : 200, r);
    }
    if (method === 'GET' && url.pathname === '/api/workflow/versions') {
      const stats = new Map(versionStats(store, usage).map((v) => [v.version, v]));
      return send(res, 200, store.versions().map((v) => {
        const { finishedRuns, avgTokens, avgDurationMs } = stats.get(v.version);
        return { ...v, stats: { finishedRuns, avgTokens, avgDurationMs } };
      }));
    }
    if (method === 'GET' && (g = m(/^\/api\/workflow\/versions\/(\d+)$/))) {
      const wf = store.version(Number(g[1]));
      return wf ? send(res, 200, { version: Number(g[1]), workflow: wf }) : send(res, 404, { error: 'No such version.' });
    }
    if (method === 'POST' && (g = m(/^\/api\/workflow\/versions\/(\d+)\/load$/))) {
      const d = store.loadVersion(Number(g[1]));
      return d ? send(res, 200, d) : send(res, 404, { error: 'No such version.' });
    }
    if (method === 'GET' && url.pathname === '/api/stats/usage') {
      const n = url.searchParams.get('days');
      const days = /^\d{1,3}$/.test(n ?? '') && Number(n) >= 1 && Number(n) <= 366 ? Number(n) : 90;
      return send(res, 200, usageStats({ usage, prices: usage.prices(), days }));
    }
    if (method === 'GET' && url.pathname === '/api/stats/versions') return send(res, 200, versionStats(store, usage));
    if (method === 'GET' && url.pathname === '/api/prices') return send(res, 200, usage.prices());
    if (method === 'PUT' && url.pathname === '/api/prices') {
      const r = usage.setPrices((await body())?.prices);
      if (!r.error) store.bus.emit('change', { type: 'usage' }); // cost figures change with the prices
      return send(res, r.error ? 400 : 200, r);
    }
    if (method === 'GET' && url.pathname === '/api/events') return handleEvents(req, res);
    return send(res, 404, { error: 'Not found.' });
  };

  // Adds indexer-based token numbers to a run detail: per node, per agent and run-wide.
  function withTokens(d) {
    const att = runAttribution(store, usage, d.run.id);
    for (const [id, t] of Object.entries(att.nodes)) (d.nodes[id] ??= { visits: 0, durationMs: 0 }).tokens = t;
    const none = toTokens(emptyAcc());
    d.agents = d.agents.map((a) => ({ ...a, tokens: (a.id.startsWith('main:') ? att.mainBySession[a.id.slice(5)] : att.agents[a.id]?.tokens) ?? none }));
    // Context fill: one batched usage query; Codex agents and agents with no message yet get null.
    const claude = d.agents.filter((a) => a.provider !== 'codex');
    const ctx = usage.latestContext({
      agentIds: claude.filter((a) => !a.id.startsWith('main:')).map((a) => a.id),
      sessionIds: claude.filter((a) => a.id.startsWith('main:')).map((a) => a.id.slice(5)),
    });
    d.agents = d.agents.map((a) => {
      const m = a.provider === 'codex' ? null : a.id.startsWith('main:') ? ctx.sessions[a.id.slice(5)] : ctx.agents[a.id];
      return { ...a, context: m ? contextOf(m.model ?? a.model, m.tokens) : null };
    });
    d.tokens = { nodes: att.nodes, main: att.main, unattributed: att.unattributed, total: att.total, codex: sum(usage.codexTotals(d.run.id), usage.prices()) };
    return d;
  }

  // Long poll: answer as soon as the run is no longer waiting on Ryan.
  async function handleWait(req, res, id, url) {
    if (!store.getRun(id)) return send(res, 404, { error: 'No such run.' });
    const ms = Math.min(Math.max(Number(url.searchParams.get('timeout')) || 25000, 0), 60000);
    const deadline = Date.now() + ms;
    let gone = false;
    res.on('close', () => { gone = true; });
    while (!gone && store.getRun(id).status === 'waiting') {
      const left = deadline - Date.now();
      if (left <= 0) return send(res, 200, { done: false });
      await new Promise((resolve) => {
        const finish = () => { clearTimeout(t); store.bus.off('change', onChange); res.off('close', finish); resolve(); };
        const onChange = (e) => { if (e.runId === id) finish(); };
        const t = setTimeout(finish, left);
        store.bus.on('change', onChange);
        res.on('close', finish);
      });
    }
    if (gone) return;
    const run = store.summary(store.getRun(id));
    const a = JSON.parse(store.getRun(id).answer_json ?? 'null');
    return send(res, 200, { done: true, run, action: a?.action ?? null, text: a?.text ?? '', stage: run.stage, status: run.status });
  }

  function handleEvents(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    const onChange = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    const beat = setInterval(() => res.write(': ping\n\n'), 25000);
    store.bus.on('change', onChange);
    streams.add(res);
    res.on('close', () => { clearInterval(beat); store.bus.off('change', onChange); streams.delete(res); });
  }

  // One stored media file, by id. Only the row's run id and file name build the path, never the request.
  function serveMedia(req, res, id) {
    const row = /^[a-f0-9]{32}$/.test(id) ? store.getMedia(id) : null;
    const file = row && media.filePath(row);
    if (!file || !fs.existsSync(file)) return send(res, 404, { error: 'No such media.' });
    const size = fs.statSync(file).size;
    const head = {
      'Content-Type': row.mime, 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes', 'Content-Disposition': 'inline',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=31536000, immutable',
    };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    let [start, end] = [0, size - 1];
    if (m && (m[1] || m[2])) {
      if (!m[1]) start = Math.max(0, size - Number(m[2]));
      else { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
      if (start >= size || start > end || (!m[1] && Number(m[2]) === 0)) {
        res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
        return res.end();
      }
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    } else {
      res.writeHead(200, { ...head, 'Content-Length': size });
    }
    if (!size) return res.end();
    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET') return send(res, 404, { error: 'Not found.' });
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'Bad path.' }); }
    const root = path.resolve(webDir);
    let file = path.resolve(root, `.${rel}`);
    if (file !== root && !file.startsWith(root + path.sep)) return send(res, 403, { error: 'Forbidden.' });
    let data;
    try {
      if (fs.statSync(file).isDirectory()) throw new Error('directory');
    } catch { file = path.join(root, 'index.html'); }
    try { data = fs.readFileSync(file); } catch { return send(res, 200, NO_BUILD, 'text/html; charset=utf-8'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': data.length });
    res.end(data);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const refuse = (status, error) => { res.setHeader('Connection', 'close'); return send(res, status, { error }); }; // body left unread: drop the connection
    if (!hostPorts.includes(req.headers.host)) return refuse(403, 'Bad Host header.');
    const origin = req.headers.origin;
    if (origin !== undefined && !hostPorts.some((h) => origin === `http://${h}`)) return refuse(403, 'Bad Origin header.');
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
      return refuse(415, 'Content-Type must be application/json.');
    }

    if (url.pathname === '/hook' || url.pathname === '/hook/codex') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only.' });
      let out = {};
      try { out = hooks.handle(JSON.parse(await readBody(req)), url.pathname === '/hook' ? 'claude' : 'codex'); } catch { /* fail open */ }
      return send(res, 200, out);
    }
    if (url.pathname === '/mcp') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only.' });
      return mcp(req, res, await readBody(req).then(parseJson));
    }
    if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
    return serveStatic(req, res, url);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.end();
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 413) res.setHeader('Connection', 'close'); // drop the rest of the oversized upload
      send(res, status, { error: status === 500 ? 'Internal error.' : e.message });
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const actual = server.address().port;
  hostPorts = [`127.0.0.1:${actual}`, `localhost:${actual}`];
  hooks = createHooks(store, { projectsDir, port: actual, onLimit: (info) => onRunLimit(info.runId, info).catch(() => {}), onChatLimit: manager ? (info) => onChatLimit(info) : undefined });
  mcp = createMcpHandler(store, hostPorts, { afterRespond, media });
  // A transcript hit names a session or subagent; its run is the agent's run, else the session's live run.
  const onTranscriptLimit = (h) => {
    const runId = (h.agentId && store.getAgent(h.agentId)?.run_id) || store.sessionRun(h.sessionId)?.id;
    if (runId) onRunLimit(runId, { at: h.ts, resetsAt: h.resetsAt, source: 'transcript' }).catch(() => {});
  };
  // The first scan (backfill) runs in the background; listen() has already resolved.
  usage.start({ intervalMs: usageIntervalMs, onLimit: onTranscriptLimit, onScan: (r) => { if (r.newMessages > 0) store.bus.emit('change', { type: 'usage' }); } });

  return {
    port: actual, url: `http://127.0.0.1:${actual}`, store, usage,
    close: () => new Promise((resolve) => {
      launcher.close();
      claudeResume?.close();
      chatWake?.close();
      accountsApi.close();
      factoryCards?.close();
      try { manager?.close?.(); } catch { /* closing is best effort */ }
      for (const s of streams) s.end();
      server.close(() => { usage.close().then(() => { store.close(); resolve(); }); });
      server.closeAllConnections();
    }),
  };
}
