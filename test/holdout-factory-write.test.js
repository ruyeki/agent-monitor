// Holdout (am-factory-needs-you): Reply and Resolve (criteria 3, 4, 5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeHeph, factoryTask, desc, boot, until, sleep } from './holdout-factory-helpers.js';

const NOTE = /\n\nReply from Ryan \(Agent Monitor, \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\):\n/;

async function setup(tasks, opts) {
  const heph = await fakeHeph({ tasks });
  const a = await boot(heph, opts);
  try {
    const f = await a.ready();
    assert.equal(f.ok, true);
  } catch (e) { await a.close(); await heph.close(); throw e; }
  return { heph, a, done: async () => { await a.close(); await heph.close(); } };
}

test('reply appends a dated note after the old description (trailing whitespace trimmed) and never overwrites it', async () => {
  const old = desc('c1') + '   \n\n';
  const { heph, a, done } = await setup([factoryTask(7, { description: old })]);
  try {
    const r = await a.call('POST', '/api/factory/7/reply', { text: '  Go with A.\nThanks  ' });
    assert.equal(r.status, 200);
    const now = heph.state.tasks.get(7).description;
    assert.ok(now.startsWith(old.trimEnd()));
    const rest = now.slice(old.trimEnd().length);
    assert.match(rest, NOTE);
    assert.equal(rest.replace(NOTE, ''), 'Go with A.\nThanks');
    assert.equal(heph.patches().length, 1);
    assert.deepEqual(Object.keys(heph.patches()[0].body), ['description']);
    assert.equal(heph.patches()[0].auth, `Bearer ${heph.token}`);
    const m = rest.match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) UTC/);
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    assert.ok(Math.abs(Date.now() - t) < 5 * 60_000);
    assert.equal(r.body.card.id, 7);
    assert.equal(r.body.card.replies.length, 1);
    assert.equal(r.body.card.replies[0].text, 'Go with A.\nThanks');
    assert.ok(r.body.card.replies[0].at.startsWith(m[0].slice(0, 10)));
    assert.equal(r.body.card.sections.need, 'Pick one.');
    assert.equal(r.body.card.cause, 'c1');
    const f = await a.factory();
    assert.equal(f.cards[0].replies.length, 1);
  } finally { await done(); }
});

test('a second reply appends another block; both are listed in order; the original text stays first', async () => {
  const { heph, a, done } = await setup([factoryTask(7)]);
  try {
    await a.call('POST', '/api/factory/7/reply', { text: 'one' });
    const r = await a.call('POST', '/api/factory/7/reply', { text: 'two' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.card.replies.map((x) => x.text), ['one', 'two']);
    const d = heph.state.tasks.get(7).description;
    assert.equal(d.match(/Reply from Ryan/g).length, 2);
    assert.ok(d.startsWith('Factory-Decision: cause-7'));
  } finally { await done(); }
});

test('reply re-reads the card first: it appends to the current description, not to the cached one', async () => {
  const { heph, a, done } = await setup([factoryTask(7)]);
  try {
    heph.set(7, { description: heph.state.tasks.get(7).description + '\nFactory added a line.' });
    const r = await a.call('POST', '/api/factory/7/reply', { text: 'hi' });
    assert.equal(r.status, 200);
    assert.match(heph.state.tasks.get(7).description, /Factory added a line\./);
    assert.ok(heph.state.calls.some((c) => c.method === 'GET' && c.path === '/api/task/7'));
  } finally { await done(); }
});

test('reply validation: empty, blank, missing, non-string and over 4000 chars are 400 with no write; 4000 is fine', async () => {
  const { heph, a, done } = await setup([factoryTask(7)]);
  try {
    for (const body of [{ text: '' }, { text: '   \n ' }, {}, { text: 5 }, { text: null }, { text: ['x'] }, { text: 'x'.repeat(4001) }]) {
      const r = await a.call('POST', '/api/factory/7/reply', body);
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 40));
    }
    const bad = await a.call('POST', '/api/factory/7/reply', '{not json');
    assert.ok(bad.status >= 400 && bad.status < 500);
    assert.equal(heph.patches().length, 0);
    const ok = await a.call('POST', '/api/factory/7/reply', { text: 'y'.repeat(4000) });
    assert.equal(ok.status, 200);
  } finally { await done(); }
});

test('writes only for ids in the current list: unknown, Done, other-assignee and non-marker tasks get 404 and nothing is sent', async () => {
  const { heph, a, done } = await setup([
    factoryTask(7), factoryTask(8, { assignee_ids: [2] }), factoryTask(9, { status: 'Done' }), factoryTask(10, { description: 'plain task' }),
  ]);
  try {
    for (const id of [8, 9, 10, 999]) {
      assert.equal((await a.call('POST', `/api/factory/${id}/reply`, { text: 'x' })).status, 404, `reply ${id}`);
      assert.equal((await a.call('POST', `/api/factory/${id}/resolve`, {})).status, 404, `resolve ${id}`);
    }
    for (const m of ['reply', 'resolve']) assert.ok([400, 404].includes((await a.call('POST', `/api/factory/0/${m}`, m === 'reply' ? { text: 'x' } : {})).status));
    for (const id of ['abc', '7x', '-1', '1.5', '07abc', '7%2F..']) {
      const r = await a.call('POST', `/api/factory/${id}/reply`, { text: 'x' });
      assert.ok([400, 404].includes(r.status), `${id} -> ${r.status}`);
    }
    assert.equal(heph.patches().length, 0);
  } finally { await done(); }
});

test('reply on a card that became Done, unassigned, or lost its marker is 409, nothing written, and it is dropped from the list', async () => {
  for (const patch of [{ status: 'Done' }, { assignee_ids: [3] }, { description: 'Marker removed.' }]) {
    const { heph, a, done } = await setup([factoryTask(7), factoryTask(8)]);
    try {
      heph.set(7, patch);
      const r = await a.call('POST', '/api/factory/7/reply', { text: 'x' });
      assert.equal(r.status, 409, JSON.stringify(patch));
      assert.equal(heph.patches().length, 0);
      assert.deepEqual((await a.factory()).cards.map((c) => c.id), [8]);
    } finally { await done(); }
  }
});

test('Hephaestus down on reply is 502 with the fixed message; a failing PATCH is 502 with the status only; no bodies or token echoed', async () => {
  const { heph, a, done } = await setup([factoryTask(7)]);
  try {
    heph.state.patchStatus = 500;
    let r = await a.call('POST', '/api/factory/7/reply', { text: 'x' });
    assert.equal(r.status, 502);
    assert.ok(/500/.test(r.body.error));
    assert.ok(!r.text.includes('SECRET-BODY'));
    heph.state.patchStatus = 403;
    r = await a.call('POST', '/api/factory/7/resolve', {});
    assert.equal(r.status, 502);
    assert.ok(/403/.test(r.body.error));
    assert.ok(!r.text.includes('SECRET-BODY'));
    assert.ok((await a.factory()).cards.some((c) => c.id === 7), 'a failed resolve keeps the card');
    heph.state.patchStatus = 0;
    heph.state.down = true;
    r = await a.call('POST', '/api/factory/7/reply', { text: 'x' });
    assert.equal(r.status, 502);
    assert.equal(r.body.error, 'Hephaestus is unreachable.');
    r = await a.call('POST', '/api/factory/7/resolve', {});
    assert.equal(r.status, 502);
    assert.ok(!r.text.includes(heph.token));
    assert.ok(!a.logs.join('\n').includes(heph.token));
  } finally { await done(); }
});

test('resolve sets status Done (status only), removes the card at once, and it stays gone', async () => {
  const { heph, a, done } = await setup([factoryTask(7), factoryTask(8)], { intervalMs: 50 });
  try {
    const r = await a.call('POST', '/api/factory/7/resolve', {});
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.deepEqual(heph.patches().map((p) => p.body), [{ status: 'Done' }]);
    assert.equal(heph.state.tasks.get(7).status, 'Done');
    assert.deepEqual((await a.factory()).cards.map((c) => c.id), [8]);
    await sleep(300);
    assert.deepEqual((await a.factory()).cards.map((c) => c.id), [8]);
    assert.equal((await a.call('POST', '/api/factory/7/resolve', {})).status, 404);
  } finally { await done(); }
});

test('a poll that started before the resolve cannot bring the card back (stale snapshot)', async () => {
  const { heph, a, done } = await setup([factoryTask(7), factoryTask(8)], { intervalMs: 40 });
  try {
    let release; heph.state.listGate = new Promise((r) => { release = r; });
    assert.ok(await until(() => heph.state.inList === 1));
    const r = await a.call('POST', '/api/factory/7/resolve', {});
    assert.equal(r.status, 200);
    heph.state.listGate = null;
    release(); // the stale response (card 7 still On Hold) now lands
    await sleep(150);
    assert.deepEqual((await a.factory()).cards.map((c) => c.id), [8]);
    await sleep(300);
    assert.deepEqual((await a.factory()).cards.map((c) => c.id), [8]);
  } finally { await done(); }
});

test('Agent Monitor server rules still apply to the new writes: wrong Origin and non-JSON content type are refused with no write', async () => {
  const { heph, a, done } = await setup([factoryTask(7)]);
  try {
    const o = await a.call('POST', '/api/factory/7/reply', { text: 'x' }, { Origin: 'http://evil.example' });
    assert.equal(o.status, 403);
    const c = await a.call('POST', '/api/factory/7/resolve', '{}', { 'Content-Type': 'text/plain' });
    assert.ok(c.status >= 400 && c.status < 500);
    const t = await a.call('POST', '/api/factory/7/reply', '{"text":"x"}', { 'Content-Type': 'text/plain' });
    assert.ok(t.status >= 400 && t.status < 500);
    assert.equal(heph.patches().length, 0);
  } finally { await done(); }
});

test('the token is not in any API response or log for list, reply, resolve', async () => {
  const { heph, a, done } = await setup([factoryTask(7), factoryTask(8)]);
  try {
    const outs = [];
    outs.push((await a.call('GET', '/api/factory')).text);
    outs.push((await a.call('POST', '/api/factory/7/reply', { text: 'x' })).text);
    outs.push((await a.call('POST', '/api/factory/8/resolve', {})).text);
    outs.push((await a.call('GET', '/api/runs')).text);
    outs.push(a.logs.join('\n'));
    for (const o of outs) { assert.ok(!o.includes(heph.token)); assert.ok(!/hep_/.test(o)); }
  } finally { await done(); }
});

test('with the default logger an outage never prints the token', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1)] });
  const seen = [];
  const orig = console.error;
  console.error = (...x) => seen.push(x.join(' '));
  let a;
  try {
    heph.state.down = true;
    a = await boot(heph, { extra: { log: undefined } });
    await sleep(400);
    heph.state.down = false;
  } finally { console.error = orig; await a?.close(); await heph.close(); }
  assert.ok(!seen.join('\n').includes(heph.token));
});
