import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createFactory, isFactoryCard, parseCard, readHeaders } from '../src/factory.js';
import { startServer } from '../src/server.js';
import { tmp, jsonHeaders } from './helpers.js';
import { TOKEN, claudeJson, card, fakeHephaestus } from './factory-helpers.js';

// A real server with the factory option pointed at a fake Hephaestus. The factory polls itself once at start.
async function setup(tasks) {
  const hep = await fakeHephaestus(tasks);
  const logs = [];
  const factory = { apiUrl: hep.url, webUrl: 'https://web.test', claudeJson: claudeJson(), intervalMs: 0, log: (m) => logs.push(m) };
  const s = await startServer({ port: 0, dataDir: tmp(), projectsDir: tmp(), webDir: path.join(tmp(), 'missing'), factory });
  const events = [];
  s.store.bus.on('change', (e) => { if (e.type === 'factory') events.push(e); });
  const get = async () => (await fetch(`${s.url}/api/factory`)).text();
  const list = async () => JSON.parse(await get());
  const post = async (p, body) => {
    const r = await fetch(`${s.url}/api/factory/${p}`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body ?? {}) });
    return { status: r.status, body: await r.json() };
  };
  for (let i = 0; i < 100 && (await list()).ok === null; i++) await new Promise((r) => setTimeout(r, 20));
  return { hep, s, logs, events, get, list, post, done: async () => { await s.close(); await hep.close(); } };
}

const direct = (hep, over = {}) => createFactory({ apiUrl: hep.url, claudeJson: claudeJson(), intervalMs: 0, log() {}, ...over });
const ids = (f) => f.status().cards.map((c) => c.id);

test('disabled without the factory option', async () => {
  const s = await startServer({ port: 0, dataDir: tmp(), projectsDir: tmp(), webDir: path.join(tmp(), 'missing') });
  assert.deepEqual(await (await fetch(`${s.url}/api/factory`)).json(), { enabled: false, ok: null, error: null, checkedAt: null, okAt: null, cards: [] });
  const p = await fetch(`${s.url}/api/factory/1/resolve`, { method: 'POST', headers: jsonHeaders, body: '{}' });
  assert.equal(p.status, 404);
  await s.close();
});

test('filter: marker, assignee and status Done', () => {
  assert.equal(isFactoryCard(card(1), 1), true);
  assert.equal(isFactoryCard(card(1, { description: '\n\n  Factory-Decision: k\nx' }), 1), true);
  assert.equal(isFactoryCard(card(1, { status: 'Done' }), 1), false);
  assert.equal(isFactoryCard(card(1, { assignee_ids: [2] }), 1), false);
  assert.equal(isFactoryCard(card(1, { description: 'hello\nFactory-Decision: k' }), 1), false);
  assert.equal(isFactoryCard(card(1, { description: null }), 1), false);
});

test('parseCard: strips the title prefix, reads sections and replies', () => {
  const c = parseCard(card(7, {
    description: 'Factory-Decision: why-key \nloose text\nWhat I found: a\nb\nWhat I need from you:\nc\nRecommendation: d\n\n'
      + 'Reply from Ryan (Agent Monitor, 2026-11-30 10:00 UTC):\nyes\nplease\n\nReply from Ryan (Agent Monitor, 2026-11-30 11:00 UTC):\nlater',
  }), 'https://web.test');
  assert.equal(c.title, 'Question 7?');
  assert.equal(c.cause, 'why-key');
  assert.equal(c.url, 'https://web.test/tasks?highlight=7');
  assert.deepEqual(c.sections, { found: 'a\nb', need: 'c', recommendation: 'd', links: '' });
  assert.equal(c.other, 'loose text');
  assert.deepEqual(c.replies, [{ at: '2026-11-30 10:00 UTC', text: 'yes\nplease' }, { at: '2026-11-30 11:00 UTC', text: 'later' }]);
});

test('readHeaders: top level first, else a project, else null', () => {
  assert.deepEqual(readHeaders(claudeJson('hep_a')), { Authorization: 'Bearer hep_a' });
  assert.equal(readHeaders(path.join(tmp(), 'nope.json')), null);
});

test('GET /api/factory lists open cards oldest first, with no token anywhere', async () => {
  const t = await setup([
    card(3, { date_created: '2026-11-25' }), card(2, { date_created: '2026-11-20' }), card(4, { status: 'Done' }),
    card(5, { assignee_ids: [2] }), card(6, { description: 'plain' }),
  ]);
  const text = await t.get();
  const r = JSON.parse(text);
  assert.equal(r.enabled, true);
  assert.equal(r.ok, true);
  assert.equal(r.error, null);
  assert.deepEqual(r.cards.map((c) => c.id), [2, 3]);
  assert.equal(r.cards[0].cause, 'cause-2');
  assert.ok(!text.includes(TOKEN));
  assert.ok(!t.logs.join('\n').includes(TOKEN));
  assert.ok(t.events.length >= 1);
  await t.done();
});

test('Reply appends a dated note, keeps old text, and reads fresh first', async () => {
  const t = await setup([card(2)]);
  const old = t.hep.tasks[0].description;
  t.hep.tasks[0].description = `${old}\n\n\n`; // changed behind our back: the reply must build on this fresh copy
  const r = await t.post('2/reply', { text: '  go ahead  ' });
  assert.equal(r.status, 200);
  const d = t.hep.tasks[0].description;
  assert.ok(d.startsWith(`${old}\n\nReply from Ryan (Agent Monitor, `));
  assert.match(d, /\n\nReply from Ryan \(Agent Monitor, \d{4}-\d\d-\d\d \d\d:\d\d UTC\):\ngo ahead$/);
  assert.equal(d.split('Reply from Ryan').length, 2);
  assert.deepEqual(r.body.card.replies.map((x) => x.text), ['go ahead']);
  assert.equal((await t.list()).cards[0].replies.length, 1);
  assert.ok(!JSON.stringify(r.body).includes(TOKEN));
  await t.done();
});

test('Reply keeps the card age: the fresh task has no date_created, the list and the reply still show created', async () => {
  const t = await setup([card(2, { date_created: '2026-11-20' })]);
  assert.equal((await t.list()).cards[0].created, '2026-11-20');
  delete t.hep.tasks[0].date_created; // as the real GET /api/task/:id and PATCH answers: no date
  const r = await t.post('2/reply', { text: 'keep my age' });
  assert.equal(r.status, 200);
  assert.equal(r.body.card.created, '2026-11-20');
  assert.equal((await t.list()).cards[0].created, '2026-11-20');
  assert.equal((await t.list()).cards[0].replies.length, 1);
  await t.done();
});

test('Reply: 400 bad text or id, 404 for an unlisted id, 409 when it is Done now', async () => {
  const t = await setup([card(2), card(9, { status: 'Done' })]);
  assert.equal((await t.post('2/reply', { text: '   ' })).status, 400);
  assert.equal((await t.post('2/reply', { text: 'x'.repeat(4001) })).status, 400);
  assert.equal((await t.post('9/reply', { text: 'hi' })).status, 404);
  assert.equal((await t.post('abc/reply', { text: 'hi' })).status, 400);
  assert.equal((await t.post('0/resolve', {})).status, 400);
  t.hep.tasks[0].status = 'Done';
  assert.equal((await t.post('2/reply', { text: 'late' })).status, 409);
  assert.equal(t.hep.patches.length, 0);
  assert.deepEqual((await t.list()).cards, []);
  await t.done();
});

test('Resolve sets Done; the card stays gone even after a poll that raced it', async () => {
  const hep = await fakeHephaestus([card(2), card(3)]);
  const f = direct(hep);
  await f.poll();
  assert.equal(f.status().cards.length, 2);
  // A poll that reads the list before the PATCH lands and returns after it.
  let release;
  hep.onList = () => new Promise((r) => { release = r; });
  const racing = f.poll();
  while (!release) await new Promise((r) => setTimeout(r, 10));
  hep.onList = null;
  assert.deepEqual(await f.resolve(2), { ok: true });
  assert.deepEqual(hep.patches, [{ status: 'Done' }]);
  assert.equal(hep.tasks[0].status, 'Done');
  release();
  await racing;
  assert.deepEqual(ids(f), [3]);
  await f.poll();
  assert.deepEqual(ids(f), [3]);
  assert.equal((await f.resolve(2)).status, 404);
  f.close();
  await hep.close();
});

test('a card leaves when the fake marks it Done or unassigns it', async () => {
  const hep = await fakeHephaestus([card(2), card(3), card(4)]);
  const f = direct(hep);
  await f.poll();
  assert.deepEqual(ids(f), [2, 3, 4]);
  hep.tasks[0].status = 'Done';
  hep.tasks[1].assignee_ids = [5];
  await f.poll();
  assert.deepEqual(ids(f), [4]);
  f.close();
  await hep.close();
});

test('unreachable keeps the last list, reports once, and never leaks', async () => {
  const hep = await fakeHephaestus([card(2)]);
  const logs = [];
  const f = direct(hep, { log: (m) => logs.push(m) });
  await f.poll();
  assert.equal(f.status().ok, true);
  const okAt = f.status().okAt;
  await hep.close();
  for (let i = 0; i < 3; i++) await f.poll();
  const s = f.status();
  assert.equal(s.ok, false);
  assert.equal(s.error, 'unreachable');
  assert.equal(s.okAt, okAt);
  assert.deepEqual(ids(f), [2]);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes(TOKEN) && !logs[0].includes('127.0.0.1'));
  assert.equal((await f.reply(2, 'hi')).error, 'Hephaestus is unreachable.');
  f.close();
});

test('recovery logs once; 401 is refused; 500 is bad response; no entry is not configured', async () => {
  const hep = await fakeHephaestus([card(2)]);
  const logs = [];
  const f = direct(hep, { log: (m) => logs.push(m) });
  await f.poll();
  hep.mode = 500;
  await f.poll();
  assert.equal(f.status().error, 'bad response');
  hep.mode = null;
  await f.poll();
  await f.poll();
  assert.equal(f.status().ok, true);
  assert.equal(logs.length, 2);
  assert.ok(!logs.join('\n').includes('secret-body'));
  const a = direct(hep, { claudeJson: claudeJson('hep_WRONG') });
  await a.poll();
  assert.equal(a.status().error, 'refused');
  const c = direct(hep, { claudeJson: path.join(tmp(), 'none.json') });
  await c.poll();
  assert.equal(c.status().error, 'not configured');
  [f, a, c].forEach((x) => x.close());
  await hep.close();
});

test('not configured is shown through status only: no log line across several polls', async () => {
  const hep = await fakeHephaestus([card(2)]);
  const logs = [];
  const f = direct(hep, { claudeJson: path.join(tmp(), 'none.json'), log: (m) => logs.push(m) });
  for (let i = 0; i < 4; i++) await f.poll();
  assert.equal(f.status().ok, false);
  assert.equal(f.status().error, 'not configured');
  assert.deepEqual(logs, []);
  f.close();
  await hep.close();
});

test('CRLF descriptions parse cleanly: no stray carriage return anywhere', () => {
  const description = ['Factory-Decision: why-key', 'What I found: a', 'b', 'What I need from you:', 'c', '',
    'Reply from Ryan (Agent Monitor, 2026-11-30 10:00 UTC):', 'yes', 'please'].join('\r\n');
  assert.equal(isFactoryCard(card(1, { description: '\r\n\r\nFactory-Decision: k\r\nx' }), 1), true);
  const c = parseCard(card(7, { description }), 'https://web.test');
  assert.equal(c.cause, 'why-key');
  assert.deepEqual(c.sections, { found: 'a\nb', need: 'c', recommendation: '', links: '' });
  assert.deepEqual(c.replies, [{ at: '2026-11-30 10:00 UTC', text: 'yes\nplease' }]);
  assert.ok(!JSON.stringify(c).includes('\r'));
});

test('a redirecting Hephaestus is not followed: the target never sees the token', async () => {
  const seen = [];
  const target = http.createServer((req, res) => { seen.push(req.headers.authorization ?? null); res.end('{"tasks":[]}'); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const redirector = http.createServer((req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/api/tasks` });
    res.end();
  });
  await new Promise((r) => redirector.listen(0, '127.0.0.1', r));
  const logs = [];
  const f = createFactory({ apiUrl: `http://127.0.0.1:${redirector.address().port}`, claudeJson: claudeJson(), intervalMs: 0, log: (m) => logs.push(m) });
  await f.poll();
  assert.equal(f.status().ok, false);
  assert.equal(f.status().error, 'unreachable'); // a refused redirect counts as unreachable
  assert.deepEqual(seen, []);
  assert.ok(!logs.join(' ').includes(TOKEN));
  f.close();
  for (const sv of [target, redirector]) await new Promise((r) => { sv.close(r); sv.closeAllConnections(); });
});

test('a malformed date_created cannot crash a poll: the cards still list, oldest dated first', async () => {
  const hep = await fakeHephaestus([
    card(3, { date_created: 12345 }), card(4, { date_created: { a: 1 } }), card(5, { date_created: null }), card(6, { date_created: ['2026-11-01'] }),
    card(7, { date_created: '2026-11-02' }),
  ]);
  const f = direct(hep);
  await f.poll();
  const s = f.status();
  assert.equal(s.ok, true);
  assert.deepEqual(ids(f), [7, 3, 4, 5, 6]);
  assert.ok(s.cards.every((c) => c.created === null || c.created === '2026-11-02'));
  f.close();
  await hep.close();
});

test('a card description over 20000 characters is cut with a note, but a reply appends to the full text', async () => {
  const big = `Factory-Decision: big\nWhat I found: ${'x'.repeat(50_000)}`;
  const t = await setup([card(2, { description: big })]);
  const c = (await t.list()).cards[0];
  assert.ok(c.sections.found.length < 20100);
  assert.ok(c.sections.found.endsWith('(cut: open the card in Hephaestus for the rest)'));
  assert.ok((await t.get()).length < 40_000);
  const r = await t.post('2/reply', { text: 'ok' });
  assert.equal(r.status, 200);
  assert.ok(t.hep.tasks[0].description.startsWith(big));
  assert.match(t.hep.tasks[0].description, /Reply from Ryan[^\n]*\):\nok$/);
  assert.ok(!t.hep.tasks[0].description.includes('(cut:'));
  assert.ok(r.body.card.replies.length === 0 || r.body.card.replies[0].text === 'ok'); // after the cut the reply may fall outside the shown text
  await t.done();
});
