// Holdout (AC1, AC2, AC9): the attach_media MCP tool.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { boot, mcpClient, runIdOf, hook } from './holdout-am-change-media-helpers.js';
import { HEAD, EXT, KIND, MIME, MiB, scratch, put, big, mediaFiles, idFromText } from './holdout-am-change-media-helpers.js';

let S; let M; let src;
before(async () => { S = await boot(); M = await mcpClient(S.url); src = scratch(); });
after(async () => {
  try { await M?.client.close(); } catch {}
  await S?.srv.close();
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(S?.home, { recursive: true, force: true });
});

let n = 0;
const newRun = async (title = 'Media run') => runIdOf((await M.call('start_run', { title: `${title} ${++n}` })).text);
const list = async (run) => (await S.api('GET', `/api/runs/${run}/media`)).json;
const attach = (run, p, caption = 'a caption', extra = {}) => M.call('attach_media', { run, path: p, caption, ...extra });

test('the tool is listed, with a short description and the agreed inputs', async () => {
  const { tools } = await M.client.listTools();
  const t = tools.find((x) => x.name === 'attach_media');
  assert.ok(t, 'attach_media is not listed');
  assert.ok(t.description.length <= 200);
  const props = Object.keys(t.inputSchema.properties).sort();
  assert.deepEqual(props, ['caption', 'path', 'run', 'stage']);
  assert.deepEqual([...t.inputSchema.required].sort(), ['caption', 'path', 'run']);
});

for (const type of Object.keys(HEAD).filter((k) => k !== 'mp4')) {
  test(`AC1/AC2 ${type}: accepted, stored under a server-made name with the right kind, mime and size`, async () => {
    const run = await newRun();
    const content = HEAD[type];
    // Whatever the caller's file name says, the type comes from the contents.
    const file = put(src, 'we ird name.txt', content);
    const r = await attach(run, file, `  ${type} shot  `);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text.split('\n')[0], new RegExp(`^RUN ${run} · attached`));
    assert.match(r.text, /Changes/);
    const id = idFromText(r.text);
    assert.ok(id, 'the text names the media id');
    const rows = await list(run);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, id);
    assert.equal(rows[0].kind, KIND[type]);
    assert.equal(rows[0].mime, MIME[type]);
    assert.equal(rows[0].bytes, content.length);
    assert.equal(rows[0].caption, `${type} shot`, 'caption is trimmed');
    assert.equal(rows[0].url, `/api/media/${id}`);
    const files = mediaFiles(S.home, run);
    assert.deepEqual(files, [`${id}.${EXT[type]}`], 'one file, named by the server from the sniffed type');
    assert.deepEqual(fs.readFileSync(path.join(S.home, 'media', run, files[0])), content, 'a byte-for-byte copy');
  });
}

for (const brand of ['isom', 'iso2', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'dash', 'mmp4']) {
  test(`AC2 mp4 with major brand "${brand}" is accepted as video/mp4`, async () => {
    const run = await newRun();
    const r = await attach(run, put(src, 'v.bin', HEAD.mp4(brand)), 'clip');
    assert.equal(r.isError, false, r.text);
    const [row] = await list(run);
    assert.equal(row.kind, 'video');
    assert.equal(row.mime, 'video/mp4');
    assert.match(mediaFiles(S.home, run)[0], /^[a-f0-9]{32}\.mp4$/);
  });
}

test('AC2 not media, whatever the extension: refused with a plain reason, nothing stored, content not echoed', async () => {
  const run = await newRun();
  const bad = {
    'a.png': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    'b.png': Buffer.from('<!doctype html><html><script>alert(2)</script></html>'),
    'c.jpg': Buffer.from('SECRET-TEXT-CONTENT-12345 just some text'),
    'd.mp4': Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
    'e.png': Buffer.from('<?xml version="1.0"?><svg/>'),
    'f.webp': Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 0, 0, 0]), Buffer.from('WAVEfmt ')]),
    'g.mp4': HEAD.mp4('avif'),
    'h.mp4': HEAD.mp4('heic'),
    'i.mp4': HEAD.mp4('qt  '),
    'j.webm': Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('matroska'), Buffer.alloc(60, 0x41)]),
    'k.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    'l.gif': Buffer.from('GIF90a-------'),
  };
  for (const [name, content] of Object.entries(bad)) {
    const r = await attach(run, put(src, name, content));
    assert.equal(r.isError, true, `${name} must be refused`);
    assert.match(r.text, /^ERROR: /);
    assert.match(r.text, /PNG, JPEG, WebP, GIF, MP4 or WebM/, name);
    assert.equal(r.text.includes('SECRET-TEXT-CONTENT'), false, 'file contents never leave in an error');
  }
  assert.deepEqual(await list(run), []);
  assert.deepEqual(mediaFiles(S.home, run), []);
});

test('AC2 an empty file is refused', async () => {
  const run = await newRun();
  const r = await attach(run, put(src, 'empty.png', Buffer.alloc(0)));
  assert.equal(r.isError, true);
  assert.deepEqual(await list(run), []);
});

test('AC2 missing path, relative path, directory and special file are refused cleanly', async () => {
  const run = await newRun();
  let r = await attach(run, path.join(src, 'does-not-exist.png'));
  assert.equal(r.isError, true);
  assert.match(r.text, /no file/i);
  r = await attach(run, 'relative/shot.png');
  assert.equal(r.isError, true);
  assert.match(r.text, /absolute|full path/i);
  r = await attach(run, '');
  assert.equal(r.isError, true);
  const d = path.join(src, 'a-dir.png');
  fs.mkdirSync(d);
  r = await attach(run, d);
  assert.equal(r.isError, true);
  assert.match(r.text, /^ERROR: /);
  if (process.platform !== 'win32') {
    r = await attach(run, '/dev/null');
    assert.equal(r.isError, true);
  }
  assert.deepEqual(await list(run), []);
  assert.deepEqual(mediaFiles(S.home, run), []);
});

test('AC2 a symbolic link is refused, even to a real picture; so is a link to a text file', async (t) => {
  const run = await newRun();
  const real = put(src, 'real.png', HEAD.png);
  const secret = put(src, 'secret.txt', 'top secret');
  const l1 = path.join(src, 'link1.png');
  const l2 = path.join(src, 'link2.png');
  try { fs.symlinkSync(real, l1); fs.symlinkSync(secret, l2); } catch { return t.skip('this OS refuses symlinks'); }
  for (const l of [l1, l2]) {
    const r = await attach(run, l);
    assert.equal(r.isError, true, l);
    assert.match(r.text, /link/i);
  }
  assert.deepEqual(await list(run), []);
});

test('AC1 unknown run: a clear error that names the run, and nothing is stored', async () => {
  const r = await attach('no-such-run-xyz', put(src, 'ok.png', HEAD.png));
  assert.equal(r.isError, true);
  assert.match(r.text, /No run 'no-such-run-xyz'/);
  assert.equal(fs.existsSync(path.join(S.home, 'media', 'no-such-run-xyz')), false);
});

test('AC1 caption and stage limits: empty, blank and over-long refused; 500 and 80 characters allowed', async () => {
  const run = await newRun();
  const f = put(src, 'c.png', HEAD.png);
  for (const caption of ['', '   \n\t ', 'x'.repeat(501)]) {
    const r = await attach(run, f, caption);
    assert.equal(r.isError, true, JSON.stringify(caption.slice(0, 10)));
  }
  assert.equal((await attach(run, f, 'y', { stage: 's'.repeat(81) })).isError, true);
  assert.deepEqual(await list(run), []);
  assert.equal((await attach(run, f, 'x'.repeat(500), { stage: 's'.repeat(80) })).isError, false);
  assert.equal((await list(run))[0].caption.length, 500);
});

test('AC1 stage: the optional input wins, else the current stage of the run; an ended run can still get media', async () => {
  const run = await newRun();
  const f = put(src, 's.png', HEAD.png);
  assert.equal((await attach(run, f, 'no stage')).isError, false);
  assert.equal((await attach(run, f, 'with stage', { stage: 'my-stage' })).isError, false);
  const rows = await list(run);
  const byCap = Object.fromEntries(rows.map((r) => [r.caption, r.stage]));
  assert.equal(byCap['with stage'], 'my-stage');
  assert.equal(byCap['no stage'], 'frame');
  assert.equal((await S.api('POST', `/api/runs/${run}/stop`, { body: {} })).status, 200);
  const r = await attach(run, f, 'after the end');
  assert.equal(r.isError, false, r.text);
  assert.equal((await list(run)).length, 3);
});

test('AC1 list is newest first; the run summary carries a media count and up to 3 newest picture captions', async () => {
  const run = await newRun();
  const png = put(src, 'o.png', HEAD.png);
  const mp4 = put(src, 'o.mp4', HEAD.mp4());
  const before = (await S.api('GET', `/api/runs/${run}`)).json.run;
  assert.deepEqual(before.media, { count: 0, images: [] });
  for (const [f, c] of [[png, 'one'], [png, 'two'], [mp4, 'vid'], [png, 'three'], [png, 'four']]) {
    assert.equal((await attach(run, f, c)).isError, false);
  }
  const rows = await list(run);
  assert.deepEqual(rows.map((r) => r.caption), ['four', 'three', 'vid', 'two', 'one']);
  const run2 = (await S.api('GET', `/api/runs/${run}`)).json.run;
  assert.equal(run2.media.count, 5);
  assert.deepEqual(run2.media.images.map((i) => i.caption), ['four', 'three', 'two']);
  assert.deepEqual(Object.keys(run2.media.images[0]).sort(), ['caption', 'id', 'url']);
  assert.equal(run2.media.images[0].url, `/api/media/${rows[0].id}`);
  const inList = (await S.api('GET', '/api/runs')).json.find((r) => r.id === run);
  assert.equal(inList.media.count, 5);
  assert.match((await M.call('get_run', { run })).text, /^RUN /);
});

test('AC2 size caps: a picture over 10 MiB and a video over 50 MiB are refused (limit said in MB); exactly at the limit is allowed', async () => {
  const run = await newRun();
  const fat = big(src, 'fat.png', HEAD.png, 10 * MiB + 1);
  let r = await attach(run, fat);
  assert.equal(r.isError, true);
  assert.match(r.text, /10 ?MB/);
  const fatV = big(src, 'fat.mp4', HEAD.mp4(), 50 * MiB + 1);
  r = await attach(run, fatV);
  assert.equal(r.isError, true);
  assert.match(r.text, /50 ?MB/);
  // The picture cap is by kind: an 11 MiB webm is a video and is fine.
  const okV = big(src, 'ok.webm', HEAD.webm, 11 * MiB);
  assert.equal((await attach(run, okV)).isError, false);
  assert.equal(mediaFiles(S.home, run).length, 1, 'refusals leave no file or .part behind');
  assert.equal((await attach(run, big(src, 'edge.png', HEAD.png, 10 * MiB))).isError, false);
  assert.equal((await attach(run, big(src, 'edge.mp4', HEAD.mp4(), 50 * MiB))).isError, false);
  assert.equal(mediaFiles(S.home, run).filter((f) => f.endsWith('.part')).length, 0);
  for (const f of [fat, fatV, okV]) fs.rmSync(f, { force: true });
  fs.rmSync(path.join(S.home, 'media', run), { recursive: true, force: true });
});

test('AC2 per-run cap: 300 MiB in total is allowed, one more byte is refused, another run is unaffected', async () => {
  const run = await newRun();
  const other = await newRun();
  const v = big(src, 'v50.mp4', HEAD.mp4(), 50 * MiB);
  for (let i = 0; i < 6; i++) assert.equal((await attach(run, v, `v${i}`)).isError, false, `video ${i}`);
  const r = await attach(run, put(src, 'tiny.png', HEAD.png), 'one more');
  assert.equal(r.isError, true);
  assert.match(r.text, /300 ?MB/);
  assert.equal(mediaFiles(S.home, run).length, 6);
  assert.equal(mediaFiles(S.home, run).some((f) => f.endsWith('.part')), false);
  assert.equal((await list(run)).length, 6);
  assert.equal((await attach(other, put(src, 'tiny2.png', HEAD.png), 'fine')).isError, false);
  fs.rmSync(path.join(S.home, 'media', run), { recursive: true, force: true });
  fs.rmSync(v, { force: true });
});

test('AC2 two attaches at the same moment cannot together push a run over 300 MiB', async () => {
  const run = await newRun();
  const v50 = big(src, 'c50.mp4', HEAD.mp4(), 50 * MiB);
  for (let i = 0; i < 5; i++) assert.equal((await attach(run, v50, `pre${i}`)).isError, false);
  const a = big(src, 'c40a.mp4', HEAD.mp4(), 40 * MiB);
  const b = big(src, 'c40b.mp4', HEAD.mp4(), 40 * MiB);
  const [r1, r2] = await Promise.all([attach(run, a, 'race a'), attach(run, b, 'race b')]);
  assert.equal([r1, r2].filter((r) => !r.isError).length, 1, `${r1.text} / ${r2.text}`);
  const rows = await list(run);
  assert.ok(rows.reduce((s, r) => s + r.bytes, 0) <= 300 * MiB);
  assert.equal(mediaFiles(S.home, run).length, rows.length, 'no stray or .part files');
  fs.rmSync(path.join(S.home, 'media', run), { recursive: true, force: true });
  for (const f of [v50, a, b]) fs.rmSync(f, { force: true });
});

// ---- who attached it ----
const hookPost = (payload) => hook(S.port, payload);
const link = (session, agent, runId) => hookPost({
  hook_event_name: 'PostToolUse', session_id: session, cwd: '/x', ...(agent ? { agent_id: agent, agent_type: 'sonnet-engineer' } : {}),
  tool_name: 'mcp__agent-monitor__start_run', tool_input: { title: runId },
  tool_response: { content: [{ type: 'text', text: `RUN ${runId} · stage frame (Frame) · round 0/5 · status active` }] },
});

test('AC1 the agent of the row is the agent whose PreToolUse announced this call (same input)', async () => {
  const run = await newRun();
  const f = put(src, 'ag.png', HEAD.png);
  const sid = `sess-${Math.random().toString(16).slice(2)}`;
  await link(sid, 'agentA1', run);
  const input = { run, path: f, caption: 'from the sub agent' };
  await hookPost({ hook_event_name: 'PreToolUse', session_id: sid, agent_id: 'agentA1', agent_type: 'sonnet-engineer', tool_name: 'mcp__agent-monitor__attach_media', tool_use_id: 'tu-media-1', tool_input: input });
  assert.equal((await M.call('attach_media', input)).isError, false);
  const [row] = await list(run);
  assert.equal(row.agentId, 'agentA1');
  await hookPost({ hook_event_name: 'PostToolUse', session_id: sid, agent_id: 'agentA1', tool_name: 'mcp__agent-monitor__attach_media', tool_use_id: 'tu-media-1', tool_input: input, tool_response: 'x' });
});

test('AC1 two agents attaching different captions are each credited correctly; a call nobody announced gets no stray credit', async () => {
  const run = await newRun();
  const f = put(src, 'ag2.png', HEAD.png);
  const sid = `sess-${Math.random().toString(16).slice(2)}`;
  await link(sid, 'agentB1', run);
  await link(sid, 'agentB2', run);
  const inA = { run, path: f, caption: 'by B1' };
  const inB = { run, path: f, caption: 'by B2' };
  for (const [aid, tu, input] of [['agentB1', 'tu-b1', inA], ['agentB2', 'tu-b2', inB]]) {
    await hookPost({ hook_event_name: 'PreToolUse', session_id: sid, agent_id: aid, agent_type: 'x', tool_name: 'mcp__agent-monitor__attach_media', tool_use_id: tu, tool_input: input });
  }
  await Promise.all([M.call('attach_media', inB), M.call('attach_media', inA)]);
  const by = Object.fromEntries((await list(run)).map((r) => [r.caption, r.agentId]));
  assert.equal(by['by B1'], 'agentB1');
  assert.equal(by['by B2'], 'agentB2');
  assert.equal((await M.call('attach_media', { run, path: f, caption: 'nobody announced' })).isError, false);
  const unknown = (await list(run)).find((r) => r.caption === 'nobody announced');
  assert.ok(!unknown.agentId || !String(unknown.agentId).startsWith('agentB'), 'no stray credit');
});
