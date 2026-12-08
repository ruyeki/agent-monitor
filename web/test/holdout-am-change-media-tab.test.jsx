// Holdout (AC4, AC9): the Changes tab in the run view.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunView } from '../src/run/RunView.jsx';
import { parseRoute } from '../src/lib/route.js';
import { sample } from './fixtures.js';

const NOW = Date.parse('2026-12-08T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const res = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const tk = (total) => ({ input: total, output: 0, cacheWrite: 0, cacheRead: 0, total, cost: 0 });
const agent = (id, type, over = {}) => ({ id, type, description: '', model: 'claude-sonnet-5-5', status: 'finished', parentId: null, context: null, lastActivityAt: iso(NOW - 3000), startedAt: iso(NOW - 600_000), tokens: tk(1), ...over });

const detail = () => ({
  run: { id: 'r1', title: 'My run', stage: 'plan', stageName: 'PLAN', round: 1, maxRounds: 5, status: 'active', active: [{ id: 'plan', name: 'PLAN' }], actions: [], createdAt: iso(NOW - 7_200_000), updatedAt: iso(NOW - 60_000) },
  workflow: sample(), timeline: [], visits: [], nodes: {}, activity: [],
  agents: [agent('main:s1', 'main'), agent('e1', 'sonnet-engineer'), agent('d1', 'general-purpose', { description: 'Check the thing' })],
  tokens: { nodes: tk(0), main: tk(0), unattributed: tk(0), total: tk(10) },
});
const row = (id, caption, over = {}) => ({ id: id.repeat(32).slice(0, 32), kind: 'image', mime: 'image/png', bytes: 1234, caption, agentId: 'main:s1', stage: 'plan', at: iso(NOW - 3_600_000), url: `/api/media/${id.repeat(32).slice(0, 32)}`, ...over });
const A = 'a'; const B = 'b'; const C = 'c'; const D = 'd'; const E = 'e';

let media; let calls;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  calls = [];
  media = [
    row(A, 'After: the new button', { at: iso(NOW - 60_000) }),
    row(B, 'Demo recording', { kind: 'video', mime: 'video/mp4', agentId: 'e1', stage: 'verify', at: iso(NOW - 120_000) }),
    row(C, 'Before: the old button', { agentId: 'd1', stage: 'made-up-stage', at: iso(NOW - 3_600_000) }),
    row(D, 'Orphan shot', { agentId: 'gone-agent', stage: null, at: iso(NOW - 7_000_000) }),
  ];
  globalThis.fetch = vi.fn((url) => {
    calls.push(String(url));
    if (String(url).endsWith('/media')) return media instanceof Error ? res({ error: media.message }, false) : res(media);
    return res(detail());
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const renderTab = async (props = {}) => {
  const utils = render(<RunView id="r1" tab="changes" {...props} />);
  await screen.findByRole('tabpanel');
  return utils;
};
const panel = () => screen.getByRole('tabpanel');
const items = () => within(panel()).getAllByRole('listitem');

describe('route and tabs', () => {
  it('#/runs/<id>/changes is a run tab', () => {
    expect(parseRoute('#/runs/r1/changes')).toEqual({ name: 'run', id: 'r1', tab: 'changes' });
    expect(parseRoute('#/runs/r1/ledger').tab).toBe('ledger');
    expect(parseRoute('#/runs/r1/nonsense').tab).toBe('stages');
  });

  it('Changes is the fourth and last tab, selected on /changes, linked to #/runs/r1/changes, and owns an accessible panel', async () => {
    await renderTab();
    const tabs = within(screen.getByRole('tablist', { name: 'Run views' }));
    expect(tabs.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Crew', 'Stages', 'Ledger', 'Changes']);
    const t = tabs.getByRole('tab', { name: 'Changes' });
    expect(t.getAttribute('href')).toBe('#/runs/r1/changes');
    expect(t.getAttribute('aria-selected')).toBe('true');
    expect(t.id).toBe('tab-changes');
    const p = screen.getByRole('tabpanel');
    expect(p.id).toBe('panel-changes');
    expect(p.getAttribute('aria-labelledby')).toBe('tab-changes');
  });

  it('fetches /api/runs/<id>/media', async () => {
    await renderTab();
    await waitFor(() => expect(calls).toContain('/api/runs/r1/media'));
  });
});

describe('the gallery', () => {
  it('lists items in the order given (newest first), each with caption, kind in words, stage name, agent label and age', async () => {
    await renderTab();
    await waitFor(() => expect(items()).toHaveLength(4));
    const [a, b, c, d] = items();
    expect(a.textContent).toContain('After: the new button');
    expect(a.textContent).toContain('Screenshot');
    expect(a.textContent).toContain('PLAN'); // stage name from the workflow
    expect(a.textContent).toContain('Main session');
    expect(a.textContent).toMatch(/1 ?m|minute|1 min/i);
    expect(b.textContent).toContain('Demo recording');
    expect(b.textContent).toContain('Recording');
    expect(b.textContent).toContain('VERIFY');
    expect(b.textContent).toContain('sonnet-engineer');
    expect(c.textContent).toContain('made-up-stage'); // unknown stage id shown as is
    expect(c.textContent).toContain('general-purpose'); expect(c.textContent).not.toContain('Check the thing');
    expect(d.textContent).toContain('Unknown agent');
  });

  it('a picture is a button holding an img with the caption as alt text and the media url as src', async () => {
    await renderTab();
    await waitFor(() => expect(items()).toHaveLength(4));
    const img = within(items()[0]).getByAltText('After: the new button');
    expect(img.getAttribute('src')).toBe(`/api/media/${A.repeat(32)}`);
    expect(img.closest('button')).toBeTruthy();
    expect(within(items()[0]).getByRole('button')).toBeTruthy();
  });

  it('a video plays in place: video element with controls, metadata preload, caption as label and visible caption; no dialog', async () => {
    await renderTab();
    await waitFor(() => expect(items()).toHaveLength(4));
    const v = items()[1].querySelector('video');
    expect(v).toBeTruthy();
    expect(v.hasAttribute('controls')).toBe(true);
    expect(v.getAttribute('preload')).toBe('metadata');
    expect(v.getAttribute('aria-label')).toBe('Demo recording');
    expect(v.getAttribute('src') || v.querySelector('source')?.getAttribute('src')).toBe(`/api/media/${B.repeat(32)}`);
    expect(items()[1].textContent).toContain('Demo recording');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the empty state says nothing is attached yet and how to attach', async () => {
    media = [];
    await renderTab();
    await waitFor(() => expect(panel().textContent).toMatch(/nothing (is )?attached yet/i));
    expect(panel().textContent).toContain('attach_media');
    expect(within(panel()).queryAllByRole('listitem')).toHaveLength(0);
  });

  it('a load error is announced with role alert', async () => {
    media = new Error('boom');
    await renderTab();
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('captions are inert text: markup is not parsed, nothing leaks into src or href', async () => {
    const evil = '<img src=x onerror="window.__pwn=1"><script>window.__pwn=2</script>"><b>bold</b>';
    media = [row(A, evil)];
    await renderTab();
    await waitFor(() => expect(items()).toHaveLength(1));
    expect(items()[0].textContent).toContain(evil);
    expect(panel().querySelector('script, b, [onerror]')).toBeNull();
    for (const el of panel().querySelectorAll('[src]')) expect(el.getAttribute('src')).not.toContain('onerror');
    for (const el of panel().querySelectorAll('[href]')) expect(el.getAttribute('href')).not.toContain(evil);
    expect(window.__pwn).toBeUndefined();
  });

  it('refetches on the live tick, at most once per 3 s', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { rerender } = render(<RunView id="r1" tab="changes" tick={0} />);
    const n = () => calls.filter((u) => u.endsWith('/media')).length;
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(n()).toBe(1);
    for (let t = 1; t <= 5; t++) {
      rerender(<RunView id="r1" tab="changes" tick={t} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    }
    expect(n()).toBeLessThanOrEqual(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
    expect(n()).toBe(2);
  });
});

describe('the full size view', () => {
  const open = async () => {
    await renderTab();
    await waitFor(() => expect(items()).toHaveLength(4));
    const thumb = within(items()[0]).getByRole('button');
    thumb.focus();
    fireEvent.click(thumb);
    return thumb;
  };

  it('opens a modal dialog labelled by the caption with the full image, and moves focus to its Close button', async () => {
    await open();
    const dlg = await screen.findByRole('dialog', { name: 'After: the new button' });
    expect(dlg.getAttribute('aria-modal')).toBe('true');
    expect(within(dlg).getByAltText('After: the new button').getAttribute('src')).toBe(`/api/media/${A.repeat(32)}`);
    const close = within(dlg).getByRole('button', { name: /close/i });
    await waitFor(() => expect(document.activeElement).toBe(close));
  });

  it('Escape closes it and puts focus back on the thumbnail', async () => {
    const thumb = await open();
    await screen.findByRole('dialog');
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(thumb);
  });

  it('the Close button closes it and returns focus to the thumbnail', async () => {
    const thumb = await open();
    const dlg = await screen.findByRole('dialog');
    fireEvent.click(within(dlg).getByRole('button', { name: /close/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(thumb);
  });

  it('a click on the backdrop closes it', async () => {
    await open();
    const dlg = await screen.findByRole('dialog');
    fireEvent.click(dlg);
    if (screen.queryByRole('dialog')) fireEvent.click(dlg.parentElement);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a click on the picture itself does not close it', async () => {
    await open();
    const dlg = await screen.findByRole('dialog');
    fireEvent.click(within(dlg).getByAltText('After: the new button'));
    expect(screen.queryByRole('dialog')).toBeTruthy();
  });
});
