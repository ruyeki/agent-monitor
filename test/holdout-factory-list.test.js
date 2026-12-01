// Holdout (am-factory-needs-you): the poller and GET /api/factory (criteria 1, 2, 3, 6, 7).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fakeHeph, factoryTask, desc, boot, claudeJson, until, sleep } from './holdout-factory-helpers.js';
import { startServer } from '../src/server.js';
import { tmp } from './helpers.js';

const ids = (f) => f.cards.map((c) => c.id);

test('without the factory option the endpoint reports disabled and lists nothing', async () => {
  const s = await startServer({ port: 0, dataDir: tmp(), projectsDir: tmp(), webDir: path.join(tmp(), 'missing') });
  try {
    const r = await fetch(s.url + '/api/factory');
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.enabled, false);
    assert.deepEqual(b.cards, []);
    const w = await fetch(s.url + '/api/factory/1/reply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"hi"}' });
    assert.equal(w.status, 404);
  } finally { await s.close(); }
});

test('filter: assignee 1, not Done, marker on the first non-blank line, case-sensitive prefix', async () => {
  const heph = await fakeHeph({
    tasks: [
      factoryTask(10),
      factoryTask(11, { assignee_ids: [2] }),
      factoryTask(12, { assignee_ids: [2, 1] }),
      factoryTask(13, { status: 'Done' }),
      factoryTask(14, { description: 'Just a note.\nFactory-Decision: late' }),
      factoryTask(15, { description: '\n\n  Factory-Decision: padded\nWhat I found:\nx' }),
      factoryTask(16, { description: 'factory-decision: lower' }),
      factoryTask(17, { description: null }),
      factoryTask(18, { assignee_ids: [] }),
      factoryTask(19, { status: 'In Progress' }),
      factoryTask(20, { assignee_ids: undefined }),
      factoryTask(21, { status: 'Planned' }),
    ],
  });
  const a = await boot(heph);
  try {
    const f = await a.ready();
    assert.equal(f.enabled, true);
    assert.equal(f.ok, true);
    assert.equal(f.error, null);
    assert.deepEqual(ids(f).sort((x, y) => x - y), [10, 12, 15, 19, 21]);
  } finally { await a.close(); await heph.close(); }
});

test('card shape: title, cause, created, url, four sections, other, replies', async () => {
  const d = 'Factory-Decision: nike-3 stuck\nstray line under no label\nWhat I found: line one\nline two\n\nWhat I need from you:\nPick A or B\nRecommendation: A, because cheap\nLinks:\nhttp://a/1\nhttp://a/2\n';
  const heph = await fakeHeph({ tasks: [factoryTask(5, { task_name: '[Factory] Which way?', description: d, date_created: '2026-11-27' }), factoryTask(6, { task_name: 'No prefix title' })] });
  const a = await boot(heph);
  try {
    const f = await a.ready();
    const c = f.cards.find((x) => x.id === 5);
    assert.equal(c.title, 'Which way?');
    assert.equal(c.cause, 'nike-3 stuck');
    assert.equal(c.created, '2026-11-27');
    assert.equal(c.url, 'https://hephweb.test:5173/tasks?highlight=5');
    assert.equal(c.sections.found, 'line one\nline two');
    assert.equal(c.sections.need, 'Pick A or B');
    assert.equal(c.sections.recommendation, 'A, because cheap');
    assert.equal(c.sections.links, 'http://a/1\nhttp://a/2');
    assert.match(c.other, /stray line under no label/);
    assert.deepEqual(c.replies, []);
    assert.equal(f.cards.find((x) => x.id === 6).title, 'No prefix title');
  } finally { await a.close(); await heph.close(); }
});

test('missing sections are empty strings, a bad date is null, no stray text means other is empty', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(900, { description: 'Factory-Decision: bare', date_created: 'garbage' })] });
  const a = await boot(heph);
  try {
    const bare = (await a.ready()).cards[0];
    assert.deepEqual(bare.sections, { found: '', need: '', recommendation: '', links: '' });
    assert.equal(bare.created, null);
    assert.equal(bare.other, '');
    assert.equal(bare.cause, 'bare');
  } finally { await a.close(); await heph.close(); }
});

test('cards are oldest first (created, then id) and at most 100', async () => {
  const tasks = [factoryTask(3, { date_created: '2026-11-20' }), factoryTask(2, { date_created: '2026-11-20' }), factoryTask(1, { date_created: '2026-11-25' })];
  for (let i = 0; i < 110; i++) tasks.push(factoryTask(1000 + i, { date_created: '2026-11-29' }));
  const heph = await fakeHeph({ tasks });
  const a = await boot(heph);
  try {
    const f = await a.ready();
    assert.equal(f.cards.length, 100);
    assert.deepEqual(ids(f).slice(0, 3), [2, 3, 1]);
  } finally { await a.close(); await heph.close(); }
});

test('the token is read from the top-level entry or the first project entry and sent unchanged', async () => {
  for (const where of ['top', 'project']) {
    const heph = await fakeHeph({ tasks: [factoryTask(1)] });
    const a = await boot(heph, { where });
    try {
      const f = await a.ready();
      assert.equal(f.ok, true, where);
      assert.equal(ids(f).length, 1);
      assert.ok(heph.state.calls.every((c) => c.auth === `Bearer ${heph.token}`));
    } finally { await a.close(); await heph.close(); }
  }
});

test('error states carry fixed token-free strings', async () => {
  let heph = await fakeHeph({ tasks: [factoryTask(1)] });
  let a = await boot(heph, { where: 'none' });
  let f = await a.ready();
  assert.equal(f.ok, false); assert.equal(f.error, 'not configured'); assert.deepEqual(f.cards, []);
  await a.close();
  a = await boot(heph, { cj: path.join(tmp('am-fx-'), 'nope.json') });
  f = await a.ready();
  assert.equal(f.ok, false); assert.equal(f.error, 'not configured');
  await a.close();
  a = await boot(heph, { cj: claudeJson('hep_WRONG_TOKEN_1') });
  f = await a.ready();
  assert.equal(f.ok, false); assert.equal(f.error, 'refused');
  assert.ok(!JSON.stringify(f).includes('SECRET-BODY'));
  await a.close();
  for (const mode of ['garbage', 'noTasks']) {
    heph.state.mode = mode;
    a = await boot(heph);
    f = await a.ready();
    assert.equal(f.ok, false, mode); assert.equal(f.error, 'bad response', mode);
    assert.ok(!JSON.stringify(f).includes('SECRET-BODY'));
    assert.ok(!a.logs.join('\n').includes('SECRET-BODY'));
    await a.close();
  }
  await heph.close();
  a = await boot({ url: 'http://127.0.0.1:1', token: 'hep_TESTTOKEN_zz', state: { calls: [] } });
  f = await a.ready();
  assert.equal(f.ok, false); assert.equal(f.error, 'unreachable');
  await a.close();
});

test('ok is null before the first poll ends; checkedAt and okAt are set after', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1)] });
  let release; heph.state.listGate = new Promise((r) => { release = r; });
  const a = await boot(heph);
  try {
    const f0 = await a.factory();
    assert.equal(f0.enabled, true);
    assert.equal(f0.ok, null);
    release();
    const f1 = await a.ready();
    assert.equal(f1.ok, true);
    assert.ok(f1.checkedAt && f1.okAt);
  } finally { release?.(); await a.close(); await heph.close(); }
});

test('lifecycle: a card leaves when Done or unassigned; no duplicates across polls; new cards arrive', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1), factoryTask(2), factoryTask(3)] });
  const a = await boot(heph, { intervalMs: 60 });
  try {
    await a.ready();
    await sleep(300);
    assert.deepEqual(ids(await a.factory()).sort(), [1, 2, 3]);
    heph.set(1, { status: 'Done' });
    heph.set(2, { assignee_ids: [5] });
    assert.ok(await until(async () => JSON.stringify(ids(await a.factory())) === '[3]'));
    heph.add(factoryTask(4));
    assert.ok(await until(async () => ids(await a.factory()).includes(4)));
    heph.remove(3);
    assert.ok(await until(async () => JSON.stringify(ids(await a.factory())) === '[4]'));
  } finally { await a.close(); await heph.close(); }
});

test('SSE: a changed list emits a factory change event', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1)] });
  const a = await boot(heph, { intervalMs: 60 });
  const ac = new AbortController();
  try {
    await a.ready();
    const res = await fetch(a.s.url + '/api/events', { signal: ac.signal });
    const reader = res.body.getReader();
    let seen = '';
    const pump = (async () => { const dec = new TextDecoder(); for (;;) { const { value, done } = await reader.read(); if (done) return; seen += dec.decode(value); } })().catch(() => {});
    await sleep(200);
    heph.add(factoryTask(2));
    assert.ok(await until(() => /"type":"factory"/.test(seen), 4000), 'no factory event seen');
    ac.abort(); await pump;
  } finally { ac.abort(); await a.close(); await heph.close(); }
});

test('outage: last cards stay, ok false, logged once per outage and once on recovery; token and bodies never logged or returned', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1), factoryTask(2)] });
  const a = await boot(heph, { intervalMs: 40 });
  try {
    const f0 = await a.ready();
    assert.equal(f0.cards.length, 2);
    heph.state.down = true;
    const f1 = await until(async () => { const f = await a.factory(); return f.ok === false ? f : null; });
    assert.equal(f1.error, 'unreachable');
    assert.deepEqual(ids(f1).sort(), [1, 2]);
    await sleep(500); // about a dozen more failed polls
    const failLogs = a.logs.length;
    assert.ok(failLogs >= 1 && failLogs <= 2, `expected one failure line, got ${failLogs}`);
    heph.state.down = false;
    const f2 = await until(async () => { const f = await a.factory(); return f.ok === true ? f : null; });
    assert.equal(f2.error, null);
    await sleep(300);
    assert.ok(a.logs.length >= 2 && a.logs.length <= 3, `expected failure + recovery lines, got ${a.logs.length}`);
    heph.state.down = true;
    await until(async () => (await a.factory()).ok === false);
    await sleep(200);
    assert.ok(a.logs.length >= 3);
    const all = a.logs.join('\n') + JSON.stringify(f0) + JSON.stringify(f1) + JSON.stringify(f2);
    assert.ok(!all.includes(heph.token));
    assert.ok(!/Bearer/.test(all));
  } finally { await a.close(); await heph.close(); }
});

test('a 401 outage keeps the last cards too and recovers when the token works again', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1)] });
  const a = await boot(heph, { intervalMs: 50 });
  try {
    await a.ready();
    const oldTok = heph.state.token;
    heph.state.token = 'hep_ROTATED_other';
    const f = await until(async () => { const x = await a.factory(); return x.ok === false ? x : null; });
    assert.equal(f.error, 'refused');
    assert.deepEqual(ids(f), [1]);
    heph.state.token = oldTok;
    assert.ok(await until(async () => (await a.factory()).ok === true));
  } finally { await a.close(); await heph.close(); }
});

test('token rotation: the file is re-read on each poll', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1)] });
  const a = await boot(heph, { intervalMs: 50 });
  try {
    await a.ready();
    heph.state.token = 'hep_ROTATED_new1';
    fs.writeFileSync(a.claude, JSON.stringify({ mcpServers: { hephaestus: { headers: { Authorization: 'Bearer hep_ROTATED_new1' } } } }));
    assert.ok(await until(async () => (await a.factory()).ok === true && heph.state.calls.at(-1).auth === 'Bearer hep_ROTATED_new1'));
  } finally { await a.close(); await heph.close(); }
});

test('never two polls at once, even when the server is slower than the interval', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1)] });
  heph.state.listDelayMs = 200;
  const a = await boot(heph, { intervalMs: 20 });
  try {
    await sleep(1000);
    assert.equal(heph.state.maxInList, 1);
    assert.ok(heph.state.calls.filter((c) => c.path === '/api/tasks').length >= 2);
  } finally { await a.close(); await heph.close(); }
});

test('close() stops the poller', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1)] });
  const a = await boot(heph, { intervalMs: 30 });
  assert.equal((await a.ready()).ok, true);
  assert.ok(await until(() => heph.state.calls.length >= 3, 5000), 'poller never polled again');
  await a.close();
  await sleep(150);
  const n = heph.state.calls.length;
  await sleep(300);
  assert.equal(heph.state.calls.length, n);
  await heph.close();
});

test('a poll is read-only: GET /api/tasks and nothing else', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1)] });
  const a = await boot(heph, { intervalMs: 50 });
  try {
    assert.equal((await a.ready()).ok, true); await sleep(250);
    assert.ok(await until(() => heph.state.calls.length >= 3, 5000));
    assert.ok(heph.state.calls.every((c) => c.method === 'GET' && c.path === '/api/tasks'));
  } finally { await a.close(); await heph.close(); }
});

test('card text is data: markup passes through as plain strings', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const heph = await fakeHeph({ tasks: [factoryTask(1, { task_name: `[Factory] ${evil}`, description: desc('<script>x</script>', { found: evil }) })] });
  const a = await boot(heph);
  try {
    const f = await a.ready();
    assert.equal(f.cards[0].title, evil);
    assert.equal(f.cards[0].sections.found, evil);
    assert.equal(f.cards[0].cause, '<script>x</script>');
  } finally { await a.close(); await heph.close(); }
});
