// Media over HTTP and MCP: attach_media, the agent from the PreToolUse hook, GET /api/runs/:id/media, GET /api/media/:id.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer } from '../src/server.js';
import { tmp, jsonHeaders } from './helpers.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz'.repeat(2))]);
const MP4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(52, 7)]);

async function boot() {
  const s = await startServer({ port: 0, dataDir: tmp(), projectsDir: tmp(), webDir: path.join(tmp(), 'missing') });
  const files = tmp('am-media-src');
  const write = (name, buf) => { const p = path.join(files, name); fs.writeFileSync(p, buf); return p; };
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${s.url}/mcp`)));
  const attach = async (args) => {
    const r = await client.callTool({ name: 'attach_media', arguments: args });
    return { text: r.content[0].text, isError: !!r.isError };
  };
  const { run } = s.store.startRun({ title: 'Shots' });
  return { s, run, write, attach, close: async () => { await client.close(); await s.close(); } };
}
const get = (s, p, headers = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: s.port, method: 'GET', path: p, headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  r.on('error', reject);
  r.end();
});

test('MCP: attach_media stores the file, answers in plain words and refuses bad input', async (t) => {
  const b = await boot();
  t.after(b.close);
  const ok = await b.attach({ run: b.run.id, path: b.write('a.png', PNG), caption: 'Login page' });
  assert.equal(ok.isError, false);
  assert.match(ok.text, new RegExp(`^RUN ${b.run.id} \u00b7 attached image [a-f0-9]{32} .*Changes tab`));
  const bad = await b.attach({ run: b.run.id, path: b.write('a.html', Buffer.from('<html>')), caption: 'x' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /^ERROR: .*not a PNG, JPEG, WebP, GIF, MP4 or WebM file/);
  assert.match((await b.attach({ run: 'nope', path: b.write('c.png', PNG), caption: 'x' })).text, /^ERROR: No run 'nope'/);
});

test('MCP: the agent comes from the PreToolUse hook call with the same input; stage defaults and the stage input wins', async (t) => {
  const b = await boot();
  t.after(b.close);
  b.s.store.linkSession('s1', b.run.id);
  const input = { run: b.run.id, path: b.write('a.png', PNG), caption: 'Hooked' };
  const hook = (extra) => fetch(`${b.s.url}/hook`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ session_id: 's1', cwd: '/x', hook_event_name: 'PreToolUse', tool_name: 'mcp__agent-monitor__attach_media', ...extra }) });
  await hook({ tool_use_id: 'tu1', tool_input: input });
  assert.equal((await b.attach(input)).isError, false);
  const second = { ...input, path: b.write('b.png', PNG), caption: 'Staged', stage: 'verify' };
  await hook({ tool_use_id: 'tu2', tool_input: second });
  assert.equal((await b.attach(second)).isError, false);
  const unhooked = { ...input, path: b.write('c.png', PNG), caption: 'No hook' };
  assert.equal((await b.attach(unhooked)).isError, false);
  const rows = Object.fromEntries((await get(b.s, `/api/runs/${b.run.id}/media`).then((r) => JSON.parse(r.body))).map((r) => [r.caption, r]));
  assert.equal(rows.Hooked.agentId, 'main:s1');
  assert.equal(rows.Hooked.stage, 'frame');
  assert.equal(rows.Staged.agentId, 'main:s1');
  assert.equal(rows.Staged.stage, 'verify');
  assert.equal(rows['No hook'].agentId, null);
});

test('API: run media list is newest first with urls; 404 for an unknown run; summary.media follows', async (t) => {
  const b = await boot();
  t.after(b.close);
  assert.deepEqual(JSON.parse((await get(b.s, `/api/runs/${b.run.id}/media`)).body), []);
  assert.equal((await get(b.s, '/api/runs/nope/media')).status, 404);
  await b.attach({ run: b.run.id, path: b.write('a.png', PNG), caption: 'one' });
  await b.attach({ run: b.run.id, path: b.write('b.mp4', MP4), caption: 'two' });
  const list = JSON.parse((await get(b.s, `/api/runs/${b.run.id}/media`)).body);
  assert.deepEqual(list.map((m) => m.caption), ['two', 'one']);
  assert.deepEqual(Object.keys(list[0]).sort(), ['agentId', 'at', 'bytes', 'caption', 'id', 'kind', 'mime', 'stage', 'url']);
  assert.equal(list[0].url, `/api/media/${list[0].id}`);
  assert.equal(list[0].kind, 'video');
  const detail = JSON.parse((await get(b.s, `/api/runs/${b.run.id}`)).body);
  assert.deepEqual(detail.run.media, { count: 2, images: [{ id: list[1].id, caption: 'one', url: `/api/media/${list[1].id}` }] });
  assert.equal(JSON.parse((await get(b.s, '/api/runs')).body)[0].media.count, 2);
});

test('API: serving sends the stored bytes with safe headers', async (t) => {
  const b = await boot();
  t.after(b.close);
  await b.attach({ run: b.run.id, path: b.write('a.png', PNG), caption: 'one' });
  const [m] = JSON.parse((await get(b.s, `/api/runs/${b.run.id}/media`)).body);
  const r = await get(b.s, m.url);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, PNG);
  assert.equal(r.headers['content-type'], 'image/png');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['content-security-policy'], "default-src 'none'; sandbox");
  assert.equal(r.headers['accept-ranges'], 'bytes');
  assert.equal(r.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(r.headers['content-disposition'], 'inline');
  assert.equal(r.headers['content-length'], String(PNG.length));
});

test('API: Range requests (a-b, a-, suffix, 416, malformed and multi-range fall back to 200)', async (t) => {
  const b = await boot();
  t.after(b.close);
  await b.attach({ run: b.run.id, path: b.write('a.mp4', MP4), caption: 'rec' });
  const [m] = JSON.parse((await get(b.s, `/api/runs/${b.run.id}/media`)).body);
  const size = MP4.length;
  const range = (v) => get(b.s, m.url, { Range: v });
  let r = await range('bytes=4-11');
  assert.equal(r.status, 206);
  assert.equal(r.headers['content-range'], `bytes 4-11/${size}`);
  assert.deepEqual(r.body, MP4.subarray(4, 12));
  assert.equal(r.headers['content-type'], 'video/mp4');
  r = await range('bytes=60-');
  assert.deepEqual([r.status, r.headers['content-range']], [206, `bytes 60-${size - 1}/${size}`]);
  assert.deepEqual(r.body, MP4.subarray(60));
  r = await range('bytes=-5');
  assert.deepEqual([r.status, r.headers['content-range']], [206, `bytes ${size - 5}-${size - 1}/${size}`]);
  assert.deepEqual(r.body, MP4.subarray(size - 5));
  r = await range('bytes=0-9999');
  assert.deepEqual([r.status, r.headers['content-range']], [206, `bytes 0-${size - 1}/${size}`]);
  for (const v of [`bytes=${size}-`, `bytes=${size + 5}-${size + 9}`, 'bytes=9-3', 'bytes=-0']) {
    r = await range(v);
    assert.deepEqual([r.status, r.headers['content-range']], [416, `bytes */${size}`], v);
  }
  for (const v of ['bytes=0-1,4-5', 'items=0-1', 'bytes=abc', 'bytes=-']) {
    r = await range(v);
    assert.equal(r.status, 200, v);
    assert.equal(r.body.length, size);
  }
});

test('API: unknown or malformed ids are 404, a foreign Host is 403, only GET', async (t) => {
  const b = await boot();
  t.after(b.close);
  await b.attach({ run: b.run.id, path: b.write('a.png', PNG), caption: 'one' });
  const [m] = JSON.parse((await get(b.s, `/api/runs/${b.run.id}/media`)).body);
  for (const id of ['f'.repeat(32), 'F'.repeat(32), 'abc', '..%2F..%2Fagent-monitor.db', '%2e%2e', `${m.id}.png`, `${m.id}0`]) {
    const r = await get(b.s, `/api/media/${id}`);
    assert.equal(r.status, 404, id);
    assert.equal(r.headers['content-type'], 'application/json');
  }
  assert.equal((await get(b.s, m.url, { Host: 'evil.example' })).status, 403);
  assert.equal((await get(b.s, `/api/runs/${b.run.id}/media`, { Host: 'evil.example' })).status, 403);
  const post = await fetch(b.s.url + m.url, { method: 'POST', headers: jsonHeaders, body: '{}' });
  assert.notEqual(post.status, 200);
});

test('SSE: attaching sends a media change event', async (t) => {
  const b = await boot();
  t.after(b.close);
  const ac = new AbortController();
  const res = await fetch(`${b.s.url}/api/events`, { signal: ac.signal });
  const reader = res.body.getReader();
  let seen = '';
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        seen += Buffer.from(value).toString();
        if (seen.includes('"type":"media"')) return;
      }
    } catch { /* aborted */ }
  })();
  await b.attach({ run: b.run.id, path: b.write('a.png', PNG), caption: 'one' });
  await Promise.race([pump, new Promise((r) => setTimeout(r, 3000))]);
  ac.abort();
  assert.match(seen, new RegExp(`"type":"media","runId":"${b.run.id}"`));
});
