// Holdout (am-factory-needs-you): the serve command wires the factory from its environment (criterion 1).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fakeHeph, factoryTask, until } from './holdout-factory-helpers.js';
import { tmp } from './helpers.js';

const BIN = path.join(import.meta.dirname, '..', 'bin', 'agent-monitor.js');

async function serve(env) {
  const home = tmp('am-bin-');
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { hephaestus: { headers: { Authorization: `Bearer ${env.TOKEN}` } } } }));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const { TOKEN, ...rest } = env;
  const { NODE_TEST_CONTEXT, ...base } = process.env; // the real server is not under node --test (its guards would refuse the default vault prefix)
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', BIN, 'serve'], {
    env: { ...base, AGENT_MONITOR_PORT: String(port), AGENT_MONITOR_HOME: home, AGENT_MONITOR_PROJECTS_DIR: home, AGENT_MONITOR_CLAUDE_HOME: home, AGENT_MONITOR_ACCOUNTS: 'off', AGENT_MONITOR_CODEX: 'off', ...rest },
    stdio: 'ignore',
  });
  const get = async () => { try { return await (await fetch(`http://127.0.0.1:${port}/api/factory`)).json(); } catch { return null; } };
  return { child, get };
}

test('poll seconds 0 turns the feature off; the endpoint reports disabled', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1)] });
  const s = await serve({ TOKEN: heph.token, AGENT_MONITOR_FACTORY_POLL_SECONDS: '0', AGENT_MONITOR_HEPHAESTUS_URL: heph.url });
  try {
    const f = await until(() => s.get(), 8000, 100);
    assert.equal(f.enabled, false);
    assert.deepEqual(f.cards, []);
    assert.equal(heph.state.calls.length, 0);
  } finally { s.child.kill(); await heph.close(); }
});

test('with the URL and a short interval the serve command polls the fake Hephaestus and lists the card', async () => {
  const heph = await fakeHeph({ tasks: [factoryTask(1), factoryTask(2, { assignee_ids: [9] })] });
  const s = await serve({ TOKEN: heph.token, AGENT_MONITOR_FACTORY_POLL_SECONDS: '1', AGENT_MONITOR_HEPHAESTUS_URL: heph.url, AGENT_MONITOR_HEPHAESTUS_WEB_URL: 'https://web.test' });
  try {
    const f = await until(async () => { const x = await s.get(); return x?.ok ? x : null; }, 10000, 150);
    assert.ok(f, 'no successful poll');
    assert.equal(f.enabled, true);
    assert.deepEqual(f.cards.map((c) => c.id), [1]);
    assert.equal(f.cards[0].url, 'https://web.test/tasks?highlight=1');
    assert.ok(!JSON.stringify(f).includes(heph.token));
  } finally { s.child.kill(); await heph.close(); }
});

test('an unreachable Hephaestus does not stop the server: it reports unreachable', async () => {
  const s = await serve({ TOKEN: 'x', AGENT_MONITOR_FACTORY_POLL_SECONDS: '1', AGENT_MONITOR_HEPHAESTUS_URL: 'http://127.0.0.1:1' });
  try {
    const f = await until(async () => { const x = await s.get(); return x && x.ok === false ? x : null; }, 8000, 150);
    assert.ok(f);
    assert.equal(f.enabled, true);
    assert.ok(f.error === 'unreachable');
  } finally { s.child.kill(); }
});
