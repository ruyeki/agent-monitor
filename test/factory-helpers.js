import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { tmp } from './helpers.js';

export const TOKEN = `hep_TESTTOKEN_${crypto.randomBytes(8).toString('hex')}`;

// A temp .claude.json with a hephaestus entry under a project (never the real file).
export function claudeJson(token = TOKEN) {
  const f = path.join(tmp('am-factory'), '.claude.json');
  fs.writeFileSync(f, JSON.stringify({ projects: { x: { mcpServers: { hephaestus: { headers: { Authorization: `Bearer ${token}` } } } } } }));
  return f;
}

export const card = (id, over = {}) => ({
  id, task_name: `[Factory] Question ${id}?`, status: 'On Hold', assignee_ids: [1], date_created: `2026-11-2${id % 10}`,
  description: `Factory-Decision: cause-${id}\nWhat I found: found ${id}\nmore found\nWhat I need from you: need\nRecommendation: do it\nLinks: http://x`,
  ...over,
});

// A fake Hephaestus on 127.0.0.1:0. tasks is mutable; patches records every PATCH body; mode forces an error status;
// onList (async) runs after the list snapshot is taken and before it is sent, to stage a slow poll.
export async function fakeHephaestus(tasks) {
  const f = { tasks, patches: [], mode: null, onList: null };
  const server = http.createServer((req, res) => {
    const out = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (f.mode) return out(f.mode, { error: `secret-body-${TOKEN}` });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return out(401, { error: 'no' });
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const m = /^\/api\/(?:mcp\/)?tasks?\/(\d+)$/.exec(req.url);
      const t = m && f.tasks.find((x) => x.id === Number(m[1]));
      if (req.method === 'GET' && req.url === '/api/tasks') {
        const snapshot = JSON.parse(JSON.stringify(f.tasks));
        if (f.onList) await f.onList();
        return out(200, { tasks: snapshot, epics: [], teams: [], users: [] });
      }
      if (req.method === 'GET' && t) return out(200, { task: t });
      if (req.method === 'PATCH' && t) {
        const b = JSON.parse(raw);
        f.patches.push(b);
        Object.assign(t, b);
        return out(200, { changed: Object.keys(b), task: t });
      }
      return out(404, {});
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  f.url = `http://127.0.0.1:${server.address().port}`;
  f.close = () => new Promise((r) => { server.close(r); server.closeAllConnections(); });
  return f;
}
