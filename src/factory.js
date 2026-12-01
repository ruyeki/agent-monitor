// "Needs you" cards from the software factory: polls Hephaestus for decision cards assigned to Ryan, and lets him reply or resolve.
// The token is read from Claude's own MCP config on each call and never leaves this file: no log line or result carries it or a Hephaestus body.
import fs from 'node:fs';

const MARKER = 'Factory-Decision:';
const TITLE_TAG = '[Factory] ';
const LABELS = { 'What I found:': 'found', 'What I need from you:': 'need', 'Recommendation:': 'recommendation', 'Links:': 'links' };
const REPLY_RE = /^Reply from Ryan \(Agent Monitor, ([^)]+)\):\s*$/;
const MAX_CARDS = 100;
const MAX_REPLY = 4000;
const MAX_DESC = 20000; // longer card text is cut for parsing and display; a reply still appends to the full text from Hephaestus
const CUT_NOTE = '(cut: open the card in Hephaestus for the rest)';
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const day = (t) => (typeof t?.date_created === 'string' && DAY_RE.test(t.date_created) ? t.date_created : null);
const cutDesc = (d) => {
  const s = String(d ?? '');
  return s.length > MAX_DESC ? `${s.slice(0, MAX_DESC)}
${CUT_NOTE}` : s;
};

// The headers of the hephaestus MCP entry: top-level first, else the first project that has one. null when there is none.
export function readHeaders(claudeJson) {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(claudeJson, 'utf8')); } catch { return null; }
  const own = (s) => s?.hephaestus?.headers;
  const h = own(cfg?.mcpServers) ?? Object.values(cfg?.projects ?? {}).map((p) => own(p?.mcpServers)).find(Boolean);
  return h && typeof h === 'object' ? h : null;
}

const firstLine = (desc) => String(desc ?? '').split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';

// Open, assigned to the user, and marked by the first line of the description.
export const isFactoryCard = (task, userId) =>
  Boolean(task) && Array.isArray(task.assignee_ids) && task.assignee_ids.includes(userId)
  && task.status !== 'Done' && firstLine(task.description).startsWith(MARKER);

export function parseCard(task, webUrl) {
  const lines = cutDesc(task.description).split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim());
  const sections = { found: '', need: '', recommendation: '', links: '' };
  const replies = [];
  let other = '';
  let target = 'other'; // the text being collected: a section key, 'other', or a reply
  const add = (t, line) => {
    if (t === 'other') other += `${line}\n`;
    else if (typeof t === 'string') sections[t] += `${line}\n`;
    else t.text += `${line}\n`;
  };
  for (const line of lines.slice(start + 1)) {
    const reply = REPLY_RE.exec(line);
    const label = Object.keys(LABELS).find((l) => line.startsWith(l));
    if (reply) { target = { at: reply[1], text: '' }; replies.push(target); continue; }
    if (label && typeof target === 'string') { target = LABELS[label]; add(target, line.slice(label.length).trim()); continue; }
    add(target, line);
  }
  for (const k of Object.keys(sections)) sections[k] = sections[k].trim();
  for (const r of replies) r.text = r.text.trim();
  const name = String(task.task_name ?? '');
  return {
    id: task.id,
    title: name.startsWith(TITLE_TAG) ? name.slice(TITLE_TAG.length) : name,
    cause: lines[start].trim().slice(MARKER.length).trim(),
    created: day(task),
    url: `${webUrl}/tasks?highlight=${task.id}`,
    sections, other: other.trim(), replies,
  };
}

const utc = (d) => d.toISOString().slice(0, 16).replace('T', ' ');

export function createFactory({
  apiUrl = 'http://192.168.1.174:4226', webUrl = 'https://192.168.1.174:5173', claudeJson, intervalMs = 180000, userId = 1,
  fetch = globalThis.fetch, log = console.error, onChange = () => {}, timeoutMs = 15000,
} = {}) {
  let state = { ok: null, error: null, checkedAt: null, okAt: null };
  let tasks = []; // the open factory tasks, oldest first
  let seen = '';
  let down = false;
  let running = null;
  let timer = null;
  let closed = false;
  let gen = 0; // bumped by every write (reply and resolve), so a poll that started before it is dropped: it cannot put back old text or a resolved card
  let chain = Promise.resolve();

  const cards = () => tasks.map((t) => parseCard(t, webUrl));
  const publish = () => {
    const key = JSON.stringify([state.ok, state.error, tasks]);
    if (key !== seen) { seen = key; onChange(); }
  };

  // One request to Hephaestus. Throws { kind: 'not configured' | 'unreachable' | 'refused' | 'status', status? }; never the body.
  async function call(method, p, payload) {
    const headers = readHeaders(claudeJson);
    if (!headers) throw { kind: 'not configured' };
    let res;
    try {
      res = await fetch(`${apiUrl}${p}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: payload ? { ...headers, 'Content-Type': 'application/json' } : headers,
        body: payload ? JSON.stringify(payload) : undefined,
      });
    } catch { throw { kind: 'unreachable' }; }
    if (res.status === 401 || res.status === 403) throw { kind: 'refused', status: res.status };
    if (!res.ok) throw { kind: 'status', status: res.status };
    try { return await res.json(); } catch { throw { kind: 'bad response' }; }
  }

  function poll() {
    running ??= (async () => {
      const startGen = gen;
      let error = null;
      let list = null;
      try {
        const d = await call('GET', '/api/tasks');
        if (!Array.isArray(d?.tasks)) throw { kind: 'bad response' };
        // Nothing Hephaestus sends may throw out of here: filter, cut and sort all stay inside this try
        list = d.tasks.filter((t) => isFactoryCard(t, userId)).map((t) => ({ ...t, description: cutDesc(t.description) }))
          .sort((a, b) => (day(a) ?? '9').localeCompare(day(b) ?? '9') || (Number(a.id) || 0) - (Number(b.id) || 0)).slice(0, MAX_CARDS);
      } catch (e) {
        list = null;
        error = e?.kind === 'status' ? 'bad response' : (e?.kind ?? 'unreachable');
      }
      if (closed) return;
      if (list && gen === startGen) {
        tasks = list;
      }
      const now = new Date().toISOString();
      if (list && gen !== startGen) return; // a write landed mid-poll: its own update stands, the next poll fixes the rest
      state = { ok: !error, error, checkedAt: now, okAt: error ? state.okAt : now };
      // 'not configured' is shown through /api/factory only, never logged
      const outage = Boolean(error) && error !== 'not configured';
      if (outage && !down) log(`Factory cards: Hephaestus ${error}`);
      else if (!error && down) log('Factory cards: Hephaestus is back');
      down = outage;
      publish();
    })().finally(() => { running = null; });
    return running;
  }

  const loop = () => {
    if (closed) return;
    poll().catch(() => {}).finally(() => { // a bug in a poll must never become an unhandled rejection
      if (closed || !(intervalMs > 0)) return;
      timer = setTimeout(loop, intervalMs);
      timer.unref?.();
    });
  };
  loop(); // one poll now, then one every intervalMs (none when it is 0)

  const fail = (e) => ({
    status: 502,
    error: e?.kind === 'unreachable' ? 'Hephaestus is unreachable.'
      : e?.kind === 'not configured' ? 'Hephaestus is not configured.'
      : e?.kind === 'bad response' ? 'Hephaestus sent a bad response.' : `Hephaestus answered ${e?.status ?? 'with an error'}.`,
  });
  const serial = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  const find = (id) => tasks.find((t) => t.id === id);
  const drop = (id) => { tasks = tasks.filter((t) => t.id !== id); publish(); };

  return {
    status: () => ({ enabled: true, ...state, cards: cards() }),
    poll,

    reply: (id, text) => serial(async () => {
      const t = typeof text === 'string' ? text.trim() : '';
      if (!t || t.length > MAX_REPLY) return { status: 400, error: `Reply text is required, up to ${MAX_REPLY} characters.` };
      if (!find(id)) return { status: 404, error: 'No such card.' };
      try {
        const fresh = (await call('GET', `/api/task/${id}`))?.task;
        if (!isFactoryCard(fresh, userId)) { drop(id); return { status: 409, error: 'This card is no longer open for you.' }; }
        const description = `${String(fresh.description).trimEnd()}\n\nReply from Ryan (Agent Monitor, ${utc(new Date())} UTC):\n${t}`;
        const out = (await call('PATCH', `/api/mcp/tasks/${id}`, { description }))?.task;
        // Only the description changes: the fresh GET has no date_created, so the card in the list keeps its own fields
        const next = { ...(find(id) ?? fresh), description: typeof out?.description === 'string' ? out.description : description };
        gen++;
        tasks = tasks.map((x) => (x.id === id ? next : x));
        publish();
        return { card: parseCard(next, webUrl) };
      } catch (e) { return fail(e); }
    }),

    resolve: (id) => serial(async () => {
      if (!find(id)) return { status: 404, error: 'No such card.' };
      try { await call('PATCH', `/api/mcp/tasks/${id}`, { status: 'Done' }); } catch (e) { return fail(e); }
      gen++;
      drop(id);
      return { ok: true };
    }),

    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
