// The Changes tab: gallery of attached screenshots and recordings, full-size view, states, live refresh, plain-text captions.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunView } from '../src/run/RunView.jsx';
import { parseRoute } from '../src/lib/route.js';
import { sample } from './fixtures.js';

const NOW = Date.parse('2026-11-22T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const res = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const tk = (total) => ({ input: total, output: 0, cacheWrite: 0, cacheRead: 0, total, cost: 0 });

const detail = () => ({
  run: { id: 'r1', title: 'My run', stage: 'done', stageName: 'Done', round: 1, maxRounds: 5, status: 'done', active: [], actions: [], createdAt: iso(NOW - 7_200_000), updatedAt: iso(NOW - 60_000), endedAt: iso(NOW - 60_000) },
  workflow: sample(), timeline: [], visits: [], nodes: {}, activity: [],
  agents: [{ id: 'main:s1', type: 'main', description: '' }, { id: 'a1', type: 'sonnet-engineer', description: 'build it' }],
  tokens: { nodes: tk(0), main: tk(0), unattributed: tk(0), total: tk(10) },
});
const m = (id, over) => ({ id, kind: 'image', mime: 'image/png', bytes: 10, caption: `cap ${id}`, agentId: 'a1', stage: 'verify', at: iso(NOW - 3_600_000), url: `/api/media/${id}`, ...over });

let media;
let calls;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  media = [m('aa', { caption: 'Login page' }), m('bb', { kind: 'video', mime: 'video/mp4', caption: 'Demo run', agentId: 'main:s1', stage: 'plan+verify' })];
  calls = [];
  globalThis.fetch = vi.fn((url) => {
    calls.push(url);
    if (!String(url).endsWith('/media')) return res(detail());
    return media instanceof Error ? res({ error: media.message }, false) : res(media);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
});

const loaded = async (n = 2) => {
  render(<RunView id="r1" tab="changes" />);
  await screen.findByRole('tabpanel');
  await waitFor(() => expect(document.querySelectorAll('.media-item')).toHaveLength(n));
};

describe('Changes tab', () => {
  it('is the fourth tab, routes at #/runs/<id>/changes and fetches the media list', async () => {
    expect(parseRoute('#/runs/r1/changes')).toEqual({ name: 'run', id: 'r1', tab: 'changes' });
    render(<RunView id="r1" tab="changes" />);
    const tabs = within(await screen.findByRole('tablist', { name: 'Run views' }));
    expect(tabs.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Crew', 'Stages', 'Ledger', 'Changes']);
    expect(tabs.getByRole('tab', { name: 'Changes' }).getAttribute('href')).toBe('#/runs/r1/changes');
    expect(tabs.getByRole('tab', { name: 'Changes' }).getAttribute('aria-selected')).toBe('true');
    const panel = await screen.findByRole('tabpanel');
    expect(panel.id).toBe('panel-changes');
    expect(panel.getAttribute('aria-labelledby')).toBe('tab-changes');
    expect(calls).toContain('/api/runs/r1/media');
  });

  it('lists items in server order with caption, kind word, stage name, agent and age', async () => {
    await loaded();
    const [first, second] = [...document.querySelectorAll('.media-item')];
    expect(first.textContent).toContain('Login page');
    expect(first.textContent).toContain('Screenshot');
    expect(first.textContent).toContain('VERIFY');
    expect(first.textContent).toContain('sonnet-engineer');
    expect(first.textContent).toMatch(/1h/);
    expect(within(first).getByRole('img', { name: 'Login page' }).getAttribute('src')).toBe('/api/media/aa');
    expect(second.textContent).toContain('Recording');
    expect(second.textContent).toContain('Main session');
    expect(second.textContent).toContain('PLAN + VERIFY');
  });

  it('shows an unknown agent and an unknown stage id as written', async () => {
    media = [m('cc', { agentId: null, stage: 'ghost' })];
    await loaded(1);
    const t = document.querySelector('.media-item').textContent;
    expect(t).toContain('Unknown agent');
    expect(t).toContain('ghost');
  });

  it('a video plays in place with controls, never autoplay, labelled by its caption', async () => {
    await loaded();
    const v = document.querySelector('video');
    expect(v.hasAttribute('controls')).toBe(true);
    expect(v.hasAttribute('autoplay')).toBe(false);
    expect(v.getAttribute('preload')).toBe('metadata');
    expect(v.getAttribute('src')).toBe('/api/media/bb');
    expect(v.getAttribute('aria-label')).toBe('Demo run');
    expect(screen.getByText('Demo run')).toBeTruthy();
  });

  it('a screenshot opens full size from its button; Escape closes and returns focus', async () => {
    await loaded();
    const btn = screen.getByRole('button', { name: 'Login page' });
    btn.focus();
    fireEvent.click(btn);
    const dlg = screen.getByRole('dialog');
    expect(dlg.getAttribute('aria-modal')).toBe('true');
    expect(within(dlg).getByRole('img', { name: 'Login page' })).toBeTruthy();
    expect(dlg.getAttribute('aria-labelledby')).toBeTruthy();
    expect(document.activeElement).toBe(within(dlg).getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(btn);
  });

  it('Tab and Shift+Tab inside the open viewer keep focus on Close', async () => {
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Login page' }));
    const close = screen.getByRole('button', { name: 'Close' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(close);
  });

  it('the Close button and a click on the backdrop also close it and return focus', async () => {
    await loaded();
    const btn = screen.getByRole('button', { name: 'Login page' });
    fireEvent.click(btn);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(btn);
    fireEvent.click(btn);
    fireEvent.click(screen.getByRole('dialog'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(btn);
  });

  it('an empty caption falls back to a plain alt text', async () => {
    media = [m('dd', { caption: '' })];
    await loaded(1);
    expect(screen.getByRole('img', { name: 'Screenshot' })).toBeTruthy();
  });

  it('shows an empty state that names attach_media', async () => {
    media = [];
    render(<RunView id="r1" tab="changes" />);
    expect((await screen.findByText(/Nothing attached yet/)).textContent).toContain('attach_media');
  });

  it('a failed fetch shows an alert', async () => {
    media = new Error('boom');
    render(<RunView id="r1" tab="changes" />);
    const a = await screen.findByRole('alert');
    expect(a.textContent).toContain('boom');
  });

  it('refetches on a live tick', async () => {
    const { rerender } = render(<RunView id="r1" tab="changes" tick={0} />);
    await screen.findByRole('tabpanel');
    await waitFor(() => expect(document.querySelectorAll('.media-item')).toHaveLength(2));
    const before = calls.filter((u) => u.endsWith('/media')).length;
    media = [...media, m('ee', { caption: 'Fresh one' })];
    rerender(<RunView id="r1" tab="changes" tick={1} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 3100));
    });
    await waitFor(() => expect(screen.getByText('Fresh one')).toBeTruthy());
    expect(calls.filter((u) => u.endsWith('/media')).length).toBeGreaterThan(before);
  });

  it('renders a caption containing HTML as plain text', async () => {
    const html = '<img src=x onerror=alert(1)>';
    media = [m('ff', { caption: html })];
    await loaded(1);
    expect(screen.getByText(html)).toBeTruthy();
    expect(document.querySelectorAll('.media-item img')).toHaveLength(1);
    expect(document.querySelector('[onerror]')).toBeNull();
  });
});
