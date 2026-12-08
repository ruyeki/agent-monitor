// Holdout (AC3, AC4 live updates, AC1 list API): serving stored media.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { boot, mcpClient, runIdOf, until } from './holdout-am-change-media-helpers.js';
import { HEAD, MIME, MiB, scratch, put, big, getRaw, idFromText } from './holdout-am-change-media-helpers.js';

let S; let M; let src; let run;
const SIZE = 1000;
// 1000 bytes: the PNG header, then a counting pattern so every range has a known body.
const body = Buffer.concat([HEAD.png.subarray(0, 8), Buffer.from(Array.from({ length: SIZE - 8 }, (_, i) => i % 251))]);
let id; let png;
before(async () => {
  S = await boot(); M = await mcpClient(S.url); src = scratch();
  run = runIdOf((await M.call('start_run', { title: 'Serve run' })).text);
  png = put(src, 'p.png', body);
  const r = await M.call('attach_media', { run, path: png, caption: 'served' });
  assert.equal(r.isError, false, r.text);
  id = idFromText(r.text);
});
after(async () => {
  try { await M?.client.close(); } catch {}
  await S?.srv.close();
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(S?.home, { recursive: true, force: true });
});

const get = (p, h) => getRaw(S.port, p, h);

test('AC3 full response: the stored mime, nosniff, ranges advertised, sandboxing CSP, inline, long private cache, exact bytes', async () => {
  const r = await get(`/api/media/${id}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'image/png');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['accept-ranges'], 'bytes');
  assert.equal(r.headers['content-security-policy'], "default-src 'none'; sandbox");
  assert.match(r.headers['content-disposition'], /^inline/);
  assert.match(r.headers['cache-control'], /private/);
  assert.match(r.headers['cache-control'], /immutable/);
  assert.equal(Number(r.headers['content-length']), SIZE);
  assert.deepEqual(r.body, body);
});

test('AC3 every kind comes back with its own content type', async () => {
  for (const type of ['jpeg', 'gif89', 'webp', 'webm', 'mp4']) {
    const content = type === 'mp4' ? HEAD.mp4() : HEAD[type];
    const a = await M.call('attach_media', { run, path: put(src, `k-${type}`, content), caption: type });
    assert.equal(a.isError, false, a.text);
    const r = await get(`/api/media/${idFromText(a.text)}`);
    assert.equal(r.headers['content-type'], MIME[type]);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(r.body, content);
  }
});

test('AC3 the list route: 404 JSON for an unknown run; otherwise the rows, each with a url that serves its file', async () => {
  const miss = await S.api('GET', '/api/runs/no-such-run/media');
  assert.equal(miss.status, 404);
  assert.ok(miss.json.error);
  const ok = await S.api('GET', `/api/runs/${run}/media`);
  assert.equal(ok.status, 200);
  assert.ok(Array.isArray(ok.json));
  const row = ok.json.find((x) => x.id === id);
  assert.deepEqual(Object.keys(row).sort(), ['agentId', 'at', 'bytes', 'caption', 'id', 'kind', 'mime', 'stage', 'url']);
  assert.equal((await get(row.url)).status, 200);
});

test('AC3 only a 32-character lower-case hex id is looked up; every other spelling is a 404 with JSON, never a file', async () => {
  const other = path.join(S.home, 'agent-monitor.db');
  const bad = [
    'nope', id.toUpperCase(), id.slice(1), `${id}0`, `${id}.png`, `${id}/`, `..%2f..%2fagent-monitor.db`, '%2e%2e%2f%2e%2e%2fagent-monitor.db',
    '..%5c..%5cagent-monitor.db', `${run}%2f${id}.png`, `%2e%2e`, `..`, '', 'a'.repeat(32), `${id}%00.png`, encodeURIComponent(path.relative(S.home, other)),
    `${id.slice(0, 16)}%2e%2e%2f${id.slice(16)}`,
  ];
  for (const b of bad) {
    const r = await get(`/api/media/${b}`);
    assert.notEqual(r.status, 200, `/api/media/${b}`);
    assert.ok(r.status === 404 || r.status === 400 || r.status === 403, `${b} -> ${r.status}`);
    assert.equal(r.body.includes(Buffer.from('SQLite format')), false);
    assert.equal(r.body.subarray(0, 8).equals(body.subarray(0, 8)), false);
  }
  const unknown = await get(`/api/media/${'0'.repeat(32)}`);
  assert.equal(unknown.status, 404);
  assert.match(unknown.headers['content-type'], /json/);
  assert.ok(JSON.parse(unknown.body.toString()).error);
});

test('AC3 a query string or odd headers do not change what is served', async () => {
  const r = await get(`/api/media/${id}?x=../../etc/passwd`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, body);
});

test('AC3 Range: a to b, a to the end, the last n bytes, and an end past the file are 206 with Content-Range', async () => {
  const cases = [
    ['bytes=0-9', 0, 9], ['bytes=10-', 10, SIZE - 1], ['bytes=-5', SIZE - 5, SIZE - 1], ['bytes=990-5000', 990, SIZE - 1],
    ['bytes=0-0', 0, 0], ['bytes=999-999', 999, 999], ['bytes=-5000', 0, SIZE - 1],
  ];
  for (const [range, a, b] of cases) {
    const r = await get(`/api/media/${id}`, { Range: range });
    assert.equal(r.status, 206, range);
    assert.equal(r.headers['content-range'], `bytes ${a}-${b}/${SIZE}`, range);
    assert.equal(Number(r.headers['content-length']), b - a + 1, range);
    assert.deepEqual(r.body, body.subarray(a, b + 1), range);
    assert.equal(r.headers['content-type'], 'image/png');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
  }
});

test('AC3 Range: a start at or past the end is 416 with Content-Range bytes */size', async () => {
  for (const range of ['bytes=1000-', 'bytes=1000-1100', 'bytes=5000-']) {
    const r = await get(`/api/media/${id}`, { Range: range });
    assert.equal(r.status, 416, range);
    assert.equal(r.headers['content-range'], `bytes */${SIZE}`, range);
  }
});

test('AC3 Range: malformed, unknown-unit and multi-range headers are ignored and the full body is sent', async () => {
  for (const range of ['bytes=abc', 'bytes=', 'bytes=-', 'items=0-5', 'bytes=0-1,5-6', 'bytes=0-9 junk', '0-9']) {
    const r = await get(`/api/media/${id}`, { Range: range });
    assert.equal(r.status, 200, range);
    assert.deepEqual(r.body, body, range);
  }
});

test('AC3 Range works across a large video (a middle slice of an 11 MiB file) without sending the whole file', async () => {
  const v = big(src, 'bigv.webm', HEAD.webm, 11 * MiB);
  const fd = fs.openSync(v, 'r+');
  fs.writeSync(fd, Buffer.from('MARKER-IN-THE-MIDDLE'), 0, 20, 5 * MiB);
  fs.closeSync(fd);
  const a = await M.call('attach_media', { run, path: v, caption: 'big video' });
  assert.equal(a.isError, false, a.text);
  const vid = idFromText(a.text);
  const r = await get(`/api/media/${vid}`, { Range: `bytes=${5 * MiB}-${5 * MiB + 19}` });
  assert.equal(r.status, 206);
  assert.equal(r.body.toString(), 'MARKER-IN-THE-MIDDLE');
  assert.equal(r.headers['content-range'], `bytes ${5 * MiB}-${5 * MiB + 19}/${11 * MiB}`);
  const tail = await get(`/api/media/${vid}`, { Range: 'bytes=-4' });
  assert.equal(tail.body.length, 4);
  fs.rmSync(v, { force: true });
});

test('AC3 only GET: other methods never return the file', async () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const r = await getRaw(S.port, `/api/media/${id}`, { 'Content-Type': 'application/json', 'Content-Length': '2', Connection: 'close' }, method).catch(() => ({ status: 0, body: Buffer.alloc(0) }));
    assert.notEqual(r.status, 200, method);
    assert.equal(r.body.subarray(0, 8).equals(body.subarray(0, 8)), false, method);
  }
});

test('AC3 the existing Host check still covers the media routes (no DNS-rebinding read)', async () => {
  const r = await get(`/api/media/${id}`, { Host: 'evil.example:80' });
  assert.equal(r.status, 403);
  const l = await get(`/api/runs/${run}/media`, { Host: 'evil.example:80' });
  assert.equal(l.status, 403);
});

test('AC3 the served file comes from the row, not the request: deleting the file gives a clean 404, not a crash', async () => {
  const a = await M.call('attach_media', { run, path: put(src, 'gone.png', HEAD.png), caption: 'gone' });
  const gid = idFromText(a.text);
  const dir = path.join(S.home, 'media', run);
  for (const f of fs.readdirSync(dir)) if (f.startsWith(gid)) fs.rmSync(path.join(dir, f));
  const r = await get(`/api/media/${gid}`);
  assert.equal(r.status, 404);
  assert.equal((await get(`/api/media/${id}`)).status, 200, 'the server is still fine');
});

test('AC4 live: an attach sends an SSE change event of type media with the run id', async () => {
  const events = [];
  const ac = new AbortController();
  await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: S.port, path: '/api/events', method: 'GET', signal: ac.signal }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (c) => { for (const m of c.matchAll(/^data: (.*)$/gm)) events.push(JSON.parse(m[1])); });
      resolve();
    });
    r.on('error', (e) => (e.name === 'AbortError' ? null : reject(e)));
    r.end();
  });
  const a = await M.call('attach_media', { run, path: put(src, 'live.png', HEAD.png), caption: 'live' });
  assert.equal(a.isError, false);
  const got = await until(() => events.find((e) => e.type === 'media' && e.runId === run), 3000);
  ac.abort();
  assert.ok(got, `no media event in ${JSON.stringify(events)}`);
});
