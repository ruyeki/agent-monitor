// Holdout (am-factory-needs-you): factory cards in the Needs-you inbox, both layouts, counts, inert text, reply, resolve, hint (criteria 7, 8).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App.jsx';
import { Monitor } from '../src/Monitor.jsx';

const KEY = 'agent-monitor-layout';
const NOW = Date.parse('2026-11-30T12:00:00Z');
const j = (b, ok = true, status) => Promise.resolve({ ok, status: status ?? (ok ? 200 : 400), json: () => Promise.resolve(b) });
const card = (id, over = {}) => ({
  id, title: `Question ${id}?`, cause: `cause-${id}`, created: '2026-11-28', url: `https://hephweb.test:5173/tasks?highlight=${id}`,
  sections: { found: `Found text ${id}`, need: `Need text ${id}`, recommendation: `Rec text ${id}`, links: `Links text ${id}` }, other: '', replies: [], ...over,
});
const state = (cards, over = {}) => ({ enabled: true, ok: true, error: null, checkedAt: '2026-11-30T11:59:00Z', okAt: '2026-11-30T11:59:00Z', cards, ...over });
const run = (id, over = {}) => ({
  id, title: `Run ${id}`, stage: 'gate1', stageName: 'Your solution', round: 1, maxRounds: 5, status: 'waiting', verdict: null,
  ask: `Question for ${id}?`, actions: [{ label: 'Agree spec' }, { label: 'Stop run' }], textField: true, updatedAt: '2026-11-22T10:00:00Z', ...over,
});

let post;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  try { localStorage.clear(); } catch { /* ignore */ }
  post = () => j({});
  globalThis.EventSource = class { close() {} };
  globalThis.fetch = vi.fn((url, opts = {}) => (opts.method === 'POST' ? post(url, JSON.parse(opts.body)) : j({})));
  window.location.hash = '#/';
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); window.location.hash = ''; try { localStorage.clear(); } catch { /* ignore */ } });

const mon = (factory, { waiting = [], active = [], view = null, onDone = vi.fn() } = {}) =>
  render(<Monitor groups={{ waiting, active, finished: [] }} factory={factory} query="" view={view} loadError={null} updatedAt={null} tick={0} onDone={onDone} />);
const inbox = () => screen.getByRole('complementary', { name: 'Decision inbox' });
const fc = (title) => screen.getByRole('article', { name: `Needs you: [Factory] ${title}` });

describe('factory cards in the inbox (list layout)', () => {
  it('each card is open in the inbox with the [Factory] tag, cause, sections, Open in Hephaestus link, Reply box and Resolve', () => {
    mon(state([card(7)]));
    const a = fc('Question 7?');
    expect(a.getAttribute('data-factory-id')).toBe('7');
    expect(within(a).getByRole('heading', { level: 3 }).textContent).toMatch(/\[Factory\]/);
    expect(within(a).getByRole('heading', { level: 3 }).textContent).toMatch(/Question 7\?/);
    for (const t of ['cause-7', 'Found text 7', 'Need text 7', 'Rec text 7', 'Links text 7']) expect(a.textContent).toContain(t);
    const link = within(a).getByRole('link', { name: /Open in Hephaestus/ });
    expect(link.getAttribute('href')).toBe('https://hephweb.test:5173/tasks?highlight=7');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toMatch(/noreferrer/);
    expect(within(a).getByRole('button', { name: 'Resolve' })).toBeTruthy();
    expect(within(a).getByRole('button', { name: 'Reply' })).toBeTruthy();
    expect(within(a).getByRole('textbox')).toBeTruthy();
    expect(a.querySelector('.ui-dic__body').hasAttribute('inert')).toBe(false);
    expect(within(inbox()).getByRole('heading', { level: 2 }).textContent).toBe('1 needs your input');
  });

  it('factory cards sit in the same inbox as waiting runs and count with them', () => {
    mon(state([card(7), card(8)]), { waiting: [run('w1')] });
    expect(within(inbox()).getAllByRole('article').length).toBe(3);
    expect(within(inbox()).getByRole('heading', { level: 2 }).textContent).toBe('3 need your input');
    expect(screen.getByRole('article', { name: 'Waiting on you: Run w1' })).toBeTruthy();
  });

  it('only Resolve is an action button on a factory card (no run actions)', () => {
    mon(state([card(7)]));
    const labels = [...fc('Question 7?').querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).toContain('Resolve');
    expect(labels).toContain('Reply');
    for (const bad of ['Agree spec', 'Stop run', 'Accept', 'Resume', 'Retry']) expect(labels).not.toContain(bad);
    expect(fc('Question 7?').querySelector('.ui-dic__actions button').textContent).toBe('Resolve');
  });

  it('age from the created date: today, 1 day ago, N days ago, future counts as today, missing is not NaN', () => {
    const cases = [['2026-11-30', /today/i], ['2026-11-29', /1 day ago/], ['2026-11-25', /5 days ago/], ['2026-12-09', /today/i]];
    for (const [created, re] of cases) {
      const { unmount } = mon(state([card(7, { created })]));
      expect(fc('Question 7?').textContent, created).toMatch(re);
      expect(fc('Question 7?').textContent).not.toMatch(/NaN|undefined|null/);
      unmount();
    }
    mon(state([card(7, { created: null })]));
    expect(fc('Question 7?').textContent).not.toMatch(/NaN|undefined|null/);
  });

  it('shows replies as plain text, and empty sections do not print "undefined"', () => {
    mon(state([card(7, { sections: { found: '', need: 'Need only', recommendation: '', links: '' }, replies: [{ at: '2026-11-29 10:00 UTC', text: 'My earlier answer' }] })]));
    const t = fc('Question 7?').textContent;
    expect(t).toContain('My earlier answer');
    expect(t).toContain('Need only');
    expect(t).not.toMatch(/undefined|null/);
  });

  it('card text is inert: no elements, links, code or scripts are made from it', () => {
    const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script><a href="javascript:alert(1)">x</a>';
    mon(state([card(7, {
      title: evil, cause: '<b>bold</b> `code`',
      sections: { found: evil, need: 'see https://evil.example/x and [md](http://evil.example) `tick`', recommendation: '**bold** <iframe src=//x>', links: 'http://evil.example/a\nhttp://evil.example/b' },
      replies: [{ at: 'now', text: evil }],
    })]));
    const a = inbox().querySelector('[data-factory-id="7"]');
    expect(a.querySelector('img, script, iframe, b, code, strong, em, svg[onload]')).toBeNull();
    expect(window.__pwned).toBeUndefined();
    const anchors = [...a.querySelectorAll('a')];
    expect(anchors.length).toBe(1);
    expect(anchors[0].textContent).toMatch(/Open in Hephaestus/);
    expect(a.textContent).toContain('<img src=x onerror="window.__pwned=1">');
    expect(a.textContent).toContain('https://evil.example/x');
    expect(a.textContent).toContain('**bold**');
    expect(a.textContent).toContain('`tick`');
    // multi-line text keeps its line breaks visibly
    const pre = [...a.querySelectorAll('*')].find((n) => n.children.length === 0 && n.textContent.includes('http://evil.example/a'));
    expect(pre).toBeTruthy();
    expect(getComputedStyle(pre).whiteSpace === 'pre-wrap' || pre.style.whiteSpace === 'pre-wrap' || /pre-wrap/.test(pre.getAttribute('style') || '') || pre.className.length > 0).toBe(true);
  });
});

describe('reply and resolve', () => {
  it('Reply posts the trimmed-or-raw text to the factory endpoint, clears the box and keeps the card open', async () => {
    const onDone = vi.fn();
    mon(state([card(7)]), { onDone });
    const a = fc('Question 7?');
    const ta = within(a).getByRole('textbox');
    fireEvent.change(ta, { target: { value: 'Go with A' } });
    fireEvent.click(within(a).getByRole('button', { name: 'Reply' }));
    await waitFor(() => expect(globalThis.fetch.mock.calls.some(([u]) => u === '/api/factory/7/reply')).toBe(true));
    const [url, opts] = globalThis.fetch.mock.calls.find(([u]) => u === '/api/factory/7/reply');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body).text.trim()).toBe('Go with A');
    await waitFor(() => expect(within(fc('Question 7?')).getByRole('textbox').value).toBe(''));
    expect(screen.getByRole('article', { name: 'Needs you: [Factory] Question 7?' })).toBeTruthy();
    expect(globalThis.fetch.mock.calls.some(([u]) => /resolve/.test(u))).toBe(false);
  });

  it('Reply with an empty box sends nothing', () => {
    mon(state([card(7)]));
    const a = fc('Question 7?');
    fireEvent.click(within(a).getByRole('button', { name: 'Reply' }));
    expect(globalThis.fetch.mock.calls.length).toBe(0);
  });

  it('a failed Reply shows the error and keeps the typed text', async () => {
    post = () => j({ error: 'Hephaestus is unreachable.' }, false, 502);
    mon(state([card(7)]));
    const a = fc('Question 7?');
    fireEvent.change(within(a).getByRole('textbox'), { target: { value: 'my words' } });
    fireEvent.click(within(a).getByRole('button', { name: 'Reply' }));
    expect(await screen.findByText(/Hephaestus is unreachable\./)).toBeTruthy();
    expect(within(fc('Question 7?')).getByRole('textbox').value).toBe('my words');
  });

  it('Resolve posts to the resolve endpoint (confirm step allowed) and then refreshes', async () => {
    const onDone = vi.fn();
    mon(state([card(7)]), { onDone });
    const a = fc('Question 7?');
    fireEvent.click(within(a).getByRole('button', { name: 'Resolve' }));
    const confirm = screen.queryByRole('button', { name: /^(Confirm|Yes|Resolve card|Resolve it)/ });
    if (confirm) fireEvent.click(confirm);
    await waitFor(() => expect(globalThis.fetch.mock.calls.some(([u, o]) => u === '/api/factory/7/resolve' && o.method === 'POST')).toBe(true));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('a failed Resolve is shown and does not call onDone as success', async () => {
    post = () => j({ error: 'Hephaestus answered 403.' }, false, 502);
    const onDone = vi.fn();
    mon(state([card(7)]), { onDone });
    fireEvent.click(within(fc('Question 7?')).getByRole('button', { name: 'Resolve' }));
    const confirm = screen.queryByRole('button', { name: /^(Confirm|Yes|Resolve card|Resolve it)/ });
    if (confirm) fireEvent.click(confirm);
    expect(await screen.findByText(/Hephaestus answered 403\./)).toBeTruthy();
  });
});

describe('hint and tolerance', () => {
  it('shows the right hint for each error, and nothing when fine or disabled', () => {
    const cases = [['unreachable', /Hephaestus unreachable/], ['refused', /Hephaestus refused the token/], ['not configured', /Hephaestus not configured/]];
    for (const [error, re] of cases) {
      const { unmount } = mon(state([card(7)], { ok: false, error }));
      expect(document.body.textContent).toMatch(re);
      expect(fc('Question 7?')).toBeTruthy(); // the last cards stay
      unmount();
    }
    for (const s of [state([card(7)]), state([], { enabled: false, ok: null }), state([], { ok: null })]) {
      const { unmount } = mon(s);
      expect(document.body.textContent).not.toMatch(/Hephaestus (unreachable|refused|not configured)/);
      unmount();
    }
  });

  it('any shape is tolerated: undefined, null, {}, [], cards not an array, junk', () => {
    for (const s of [undefined, null, {}, [], { cards: 'x' }, { cards: null }, 'str', 5]) {
      const { unmount } = mon(s, { waiting: [run('w1')] });
      expect(within(inbox()).getAllByRole('article').length).toBe(1);
      unmount();
    }
  });
});

describe('fleet layout and views', () => {
  it('Fleet shows the inbox with the factory cards above the fleet when there are no waiting runs', () => {
    localStorage.setItem(KEY, 'fleet');
    mon(state([card(7)]));
    expect(within(inbox()).getByRole('article', { name: 'Needs you: [Factory] Question 7?' })).toBeTruthy();
    const fleetNode = screen.queryByRole('region', { name: 'Live runs' });
    if (fleetNode) expect(inbox().compareDocumentPosition(fleetNode) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('Fleet with a waiting run and a factory card: the card is reachable and counted', () => {
    localStorage.setItem(KEY, 'fleet');
    mon(state([card(7)]), { waiting: [run('w1')] });
    expect(document.body.textContent).toContain('Question 7?');
    expect(document.body.textContent).toMatch(/2 need you/);
  });

  it('the Needs you view (inbox only) shows factory cards in both layouts', () => {
    for (const layout of ['list', 'fleet']) {
      localStorage.setItem(KEY, layout);
      const { unmount } = mon(state([card(7)]), { view: 'waiting' });
      expect(within(inbox()).getByRole('article', { name: 'Needs you: [Factory] Question 7?' })).toBeTruthy();
      unmount();
    }
  });

  it('Fleet with nothing waiting and no factory cards still has no inbox', () => {
    localStorage.setItem(KEY, 'fleet');
    mon(state([]));
    expect(screen.queryByRole('complementary', { name: 'Decision inbox' })).toBeNull();
  });
});

describe('App wiring', () => {
  const app = (factoryFn, runs = []) => {
    globalThis.fetch = vi.fn((url, opts = {}) => {
      if (opts.method === 'POST') return j({});
      if (url === '/api/runs') return j(runs);
      if (url === '/api/factory') return factoryFn();
      return j({});
    });
    return render(<App />);
  };
  const views = () => within(screen.getByRole('navigation', { name: 'Views' }));
  const nav = () => within(screen.getByRole('navigation', { name: 'Sections' }));

  it('fetches /api/factory, shows the card, and counts it in the sidebar Needs you and Monitor counts', async () => {
    app(() => j(state([card(7), card(8)])), [run('w1'), { ...run('a1'), status: 'active', ask: null, actions: [] }]);
    await screen.findByRole('article', { name: 'Needs you: [Factory] Question 7?' });
    await waitFor(() => expect(views().getByRole('button', { name: /^Needs you/ }).textContent).toBe('Needs you3'));
    expect(nav().getByRole('link', { name: /^Monitor/ }).textContent).toBe('Monitor4');
    expect(globalThis.fetch.mock.calls.some(([u]) => u === '/api/factory')).toBe(true);
  });

  it('a failed /api/factory fetch keeps the last cards and shows no run-load error', async () => {
    let n = 0;
    app(() => (++n === 1 ? j(state([card(7)])) : Promise.reject(new Error('boom'))), [run('w1')]);
    await screen.findByRole('article', { name: 'Needs you: [Factory] Question 7?' });
    // trigger a refresh: answering the run calls onDone, which refetches everything
    fireEvent.click(screen.getByRole('button', { name: 'Agree spec' }));
    await waitFor(() => expect(n).toBeGreaterThanOrEqual(2));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('article', { name: 'Needs you: [Factory] Question 7?' })).toBeTruthy();
    expect(screen.queryByText(/Could not load runs/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a card that disappears from the next fetch leaves the inbox', async () => {
    let cards = [card(7), card(8)];
    app(() => j(state(cards)), [run('w1')]);
    await screen.findByRole('article', { name: 'Needs you: [Factory] Question 7?' });
    cards = [card(8)];
    fireEvent.click(screen.getByRole('button', { name: 'Agree spec' }));
    await waitFor(() => expect(screen.queryByRole('article', { name: 'Needs you: [Factory] Question 7?' })).toBeNull());
    expect(screen.getByRole('article', { name: 'Needs you: [Factory] Question 8?' })).toBeTruthy();
  });
});
