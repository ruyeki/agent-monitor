// Shared helpers for the factory holdouts: a fake Hephaestus (in-memory tasks, one Bearer token) plus an Agent Monitor boot.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { startServer } from '../src/server.js';
import { tmp } from './helpers.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, ms = 5000, step = 25) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch { /* retry */ }
    await sleep(step);
  }
  return last;
}

export const desc = (cause, { found = 'It broke.', need = 'Pick one.', rec = 'Option A.', links = 'http://x/1' } = {}) =>
  `Factory-Decision: ${cause}\n\nWhat I found:\n${found}\n\nWhat I need from you:\n${need}\n\nRecommendation:\n${rec}\n\nLinks:\n${links}\n`;

export const factoryTask = (id, over = {}) => ({
  id, task_name: `[Factory] Question ${id}?`, description: desc(`cause-${id}`), status: 'On Hold', assignee_ids: [1],
  date_created: '2026-11-28', team_name: 'Nike', ...over,
});

export async function fakeHeph({ tasks = [], token = `hep_TESTTOKEN_${crypto.randomBytes(6).toString('hex')}` } = {}) {
  const state = { tasks: new Map(tasks.map((t) => [t.id, { ...t }])), token, calls: [], listGate: null, listDelayMs: 0, down: false, mode: 'ok', inList: 0, maxInList: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const rec = { method: req.method, path: req.url, auth: req.headers.authorization, body: raw ? (() => { try { return JSON.parse(raw); } catch { return raw; } })() : undefined };
    state.calls.push(rec);
    const out = (code, obj, text) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(text ?? JSON.stringify(obj)); };
    if (state.down) return req.socket.destroy();
    if (req.headers.authorization !== `Bearer ${state.token}`) return out(401, { error: 'SECRET-BODY-401' });
    let m;
    if (req.method === 'GET' && req.url === '/api/tasks') {
      state.inList++; state.maxInList = Math.max(state.maxInList, state.inList);
      try {
        if (state.mode === 'garbage') return out(200, null, '<html>SECRET-BODY-HTML</html>');
        if (state.mode === 'noTasks') return out(200, { nothing: true });
        const snapshot = [...state.tasks.values()].map((t) => ({ ...t }));
        if (state.listGate) await state.listGate;
        if (state.listDelayMs) await sleep(state.listDelayMs);
        return out(200, { tasks: snapshot, epics: [], teams: [], users: [], filter_team: null });
      } finally { state.inList--; }
    }
    if (req.method === 'GET' && (m = req.url.match(/^\/api\/task\/(\d+)$/))) {
      const t = state.tasks.get(Number(m[1]));
      return t ? out(200, { task: { ...t }, teams: [], epics: [], users: [], stories: [] }) : out(404, { error: 'SECRET-BODY-404' });
    }
    if (req.method === 'PATCH' && (m = req.url.match(/^\/api\/mcp\/tasks\/(\d+)$/))) {
      if (state.patchStatus) return out(state.patchStatus, { error: 'SECRET-BODY-PATCH' });
      const t = state.tasks.get(Number(m[1]));
      if (!t) return out(404, { error: 'x' });
      if (typeof rec.body?.description === 'string') t.description = rec.body.description;
      if (typeof rec.body?.status === 'string') t.status = rec.body.status;
      return out(200, { changed: true, task: { ...t } });
    }
    return out(404, { error: 'nope' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    state, url: `http://127.0.0.1:${port}`, port, token,
    set(id, patch) { state.tasks.set(id, { ...state.tasks.get(id), ...patch }); },
    add(t) { state.tasks.set(t.id, { ...t }); },
    remove(id) { state.tasks.delete(id); },
    patches() { return state.calls.filter((c) => c.method === 'PATCH'); },
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
  };
}

// A temp ~/.claude.json holding a fake token; where = 'top' | 'project' | 'none'.
export function claudeJson(token, where = 'top') {
  const f = path.join(tmp('am-fx-cj-'), '.claude.json');
  const entry = { hephaestus: { type: 'http', url: 'http://x/mcp', headers: { Authorization: `Bearer ${token}` } } };
  const body = where === 'top' ? { mcpServers: entry }
    : where === 'project' ? { mcpServers: {}, projects: { '/a': { mcpServers: {} }, '/b': { mcpServers: entry } } }
      : { mcpServers: { other: { type: 'http', url: 'http://y' } } };
  fs.writeFileSync(f, JSON.stringify(body));
  return f;
}

// Boots Agent Monitor with the factory option against a fake Hephaestus. intervalMs large by default (one poll at start).
export async function boot(heph, { intervalMs = 3_600_000, where = 'top', cj, userId = 1, extra = {} } = {}) {
  const logs = [];
  const claude = cj ?? claudeJson(heph.token, where);
  const s = await startServer({
    port: 0, dataDir: tmp(), projectsDir: tmp(), webDir: path.join(tmp(), 'missing'),
    factory: { apiUrl: heph.url, webUrl: 'https://hephweb.test:5173', claudeJson: claude, intervalMs, userId, log: (...a) => logs.push(a.join(' ')), ...extra },
  });
  const call = async (method, p, body, headers) => {
    const h = { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers };
    const res = await fetch(s.url + p, { method, headers: h, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const factory = async () => (await call('GET', '/api/factory')).body;
  const ready = async () => until(async () => { const f = await factory(); return f && f.ok !== null ? f : null; });
  return { s, logs, call, factory, ready, claude, close: () => s.close() };
}
