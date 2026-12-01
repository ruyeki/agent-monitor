// Baseline (am-factory-needs-you): what the server does today, so the factory wiring cannot break it.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { tmp } from './helpers.js';

const boot = () => startServer({ port: 0, dataDir: tmp(), projectsDir: tmp(), webDir: path.join(tmp(), 'missing') });
const call = async (s, method, p, body, headers = {}) => {
  const res = await fetch(s.url + p, { method, headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body: json };
};

test('GET /api/runs lists nothing on a fresh store; an unknown API path is 404 JSON', async () => {
  const s = await boot();
  try {
    const r = await call(s, 'GET', '/api/runs');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, []);
    const n = await call(s, 'GET', '/api/definitely-not-a-route');
    assert.equal(n.status, 404);
    assert.equal(n.body.error, 'Not found.');
  } finally { await s.close(); }
});

test('POST to an unknown run is 404 and a wrong Origin is refused (existing guards)', async () => {
  const s = await boot();
  try {
    assert.equal((await call(s, 'POST', '/api/runs/nope/respond', { action: 'x' })).status, 404);
    const o = await call(s, 'POST', '/api/runs/nope/respond', { action: 'x' }, { Origin: 'http://evil.example' });
    assert.equal(o.status, 403);
  } finally { await s.close(); }
});

test('the SSE stream connects with its comment line and stays open', async () => {
  const s = await boot();
  const ac = new AbortController();
  try {
    const res = await fetch(s.url + '/api/events', { signal: ac.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const reader = res.body.getReader();
    const { value } = await reader.read();
    assert.match(new TextDecoder().decode(value), /: connected/);
    ac.abort();
  } finally { ac.abort(); await s.close(); }
});

test('close() resolves and frees the port; a second server can start', async () => {
  const s = await boot();
  const port = s.port;
  await s.close();
  await new Promise((resolve, reject) => {
    const r = http.get({ host: '127.0.0.1', port, path: '/api/runs' }, () => reject(new Error('still listening')));
    r.on('error', () => resolve());
  });
  const s2 = await boot();
  assert.equal((await call(s2, 'GET', '/api/runs')).status, 200);
  await s2.close();
});

test('bin serve without factory env still starts a working server (poll seconds 0 = off)', async () => {
  const { spawn } = await import('node:child_process');
  const home = tmp('am-bin-');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(import.meta.dirname, '..', 'bin', 'agent-monitor.js'), 'serve'], {
    env: { ...process.env, AGENT_MONITOR_PORT: String(port), AGENT_MONITOR_HOME: home, AGENT_MONITOR_PROJECTS_DIR: home, AGENT_MONITOR_CLAUDE_HOME: home, AGENT_MONITOR_ACCOUNTS: 'off', AGENT_MONITOR_CODEX: 'off', AGENT_MONITOR_FACTORY_POLL_SECONDS: '0' },
    stdio: 'ignore',
  });
  try {
    let ok = false;
    for (let i = 0; i < 100 && !ok; i++) {
      try { ok = (await fetch(`http://127.0.0.1:${port}/api/runs`)).ok; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(ok, 'server did not come up');
  } finally { child.kill(); }
});
