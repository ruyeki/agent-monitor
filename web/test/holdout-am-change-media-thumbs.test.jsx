// Holdout (AC5, AC9): thumbnails on the Gate 2 / waiting card and in the Monitor inbox.
import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WaitingCard } from '../src/WaitingCards.jsx';
import { Monitor } from '../src/Monitor.jsx';
import { MediaThumbs } from '../src/MediaThumbs.jsx';

const id = (c) => c.repeat(32);
const mk = (over = {}) => ({
  id: 'r1', title: 'Run r1', stage: 'gate2', stageName: 'Accept?', round: 1, maxRounds: 5, status: 'waiting', verdict: null,
  ask: 'Accept the change?', actions: [{ label: 'Accept' }, { label: 'Stop run' }], textField: true, updatedAt: '2026-12-08T10:00:00Z', ...over,
});
const media = (n = 5) => ({ count: n, images: ['c', 'b', 'a'].slice(0, Math.min(3, n)).map((c) => ({ id: id(c), caption: `shot ${c}` })) });

beforeEach(() => { globalThis.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) })); });
afterEach(() => vi.restoreAllMocks());

describe('MediaThumbs', () => {
  it('renders nothing without media (missing, zero)', () => {
    for (const run of [mk(), mk({ media: { count: 0, images: [] } }), mk({ media: null })]) {
      const { container, unmount } = render(<MediaThumbs run={run} />);
      expect(container.textContent).toBe('');
      expect(container.querySelector('img, a')).toBeNull();
      unmount();
    }
  });

  it('shows up to three lazy thumbnails (alt = caption, src = media url), each linking to the Changes tab, plus a text link with the total', () => {
    const { container } = render(<MediaThumbs run={mk({ media: media(5) })} />);
    const imgs = [...container.querySelectorAll('img')];
    expect(imgs.map((i) => i.getAttribute('alt'))).toEqual(['shot c', 'shot b', 'shot a']);
    expect(imgs.map((i) => i.getAttribute('src'))).toEqual([`/api/media/${id('c')}`, `/api/media/${id('b')}`, `/api/media/${id('a')}`]);
    for (const i of imgs) {
      expect(i.getAttribute('loading')).toBe('lazy');
      expect(i.closest('a').getAttribute('href')).toBe('#/runs/r1/changes');
    }
    const all = screen.getByRole('link', { name: /See all 5 in Changes/ });
    expect(all.getAttribute('href')).toBe('#/runs/r1/changes');
  });

  it('with one picture it shows one thumbnail and "See all 1 in Changes"', () => {
    const { container } = render(<MediaThumbs run={mk({ media: media(1) })} />);
    expect(container.querySelectorAll('img')).toHaveLength(1);
    expect(screen.getByRole('link', { name: /See all 1 in Changes/ })).toBeTruthy();
  });

  it('a run with only videos still offers the link to the Changes tab (count > 0, no thumbnails)', () => {
    const { container } = render(<MediaThumbs run={mk({ media: { count: 2, images: [] } })} />);
    expect(container.querySelectorAll('img')).toHaveLength(0);
    expect(screen.getByRole('link', { name: /See all 2 in Changes/ })).toBeTruthy();
  });

  it('captions are inert text and the run id is encoded in the link', () => {
    const evil = '<img src=x onerror="window.__pwn=1">';
    const { container } = render(<MediaThumbs run={mk({ id: 'a b', media: { count: 1, images: [{ id: id('a'), caption: evil }] } })} />);
    expect(container.querySelectorAll('img')).toHaveLength(1);
    expect(container.querySelector('img').getAttribute('alt')).toBe(evil);
    expect(container.querySelector('[onerror]')).toBeNull();
    expect(container.querySelector('a').getAttribute('href')).toBe('#/runs/a%20b/changes');
  });
});

describe('where the thumbnails appear', () => {
  it('WaitingCard shows them after the question; a card without media is unchanged', () => {
    const { container, rerender } = render(<WaitingCard run={mk({ media: media(5) })} />);
    const ask = container.querySelector('.ask');
    const img = container.querySelector('img');
    expect(ask && img).toBeTruthy();
    expect(ask.compareDocumentPosition(img) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('link', { name: /See all 5 in Changes/ })).toBeTruthy();
    rerender(<WaitingCard run={mk()} />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.queryByRole('link', { name: /in Changes/ })).toBeNull();
  });

  it('the Monitor decision inbox item shows them after the question', () => {
    render(<Monitor groups={{ waiting: [mk({ media: media(3) })], active: [], finished: [] }} query="" view={null} loadError={null} updatedAt={null} tick={0} onDone={vi.fn()} />);
    const inbox = screen.getByRole('complementary', { name: 'Decision inbox' });
    const item = within(inbox).getByRole('article', { name: 'Waiting on you: Run r1' });
    expect(item.querySelectorAll('img')).toHaveLength(3);
    expect(within(item).getByRole('link', { name: /See all 3 in Changes/ }).getAttribute('href')).toBe('#/runs/r1/changes');
  });

  it('a Monitor item without media shows no pictures', () => {
    render(<Monitor groups={{ waiting: [mk()], active: [], finished: [] }} query="" view={null} loadError={null} updatedAt={null} tick={0} onDone={vi.fn()} />);
    expect(screen.getByRole('complementary', { name: 'Decision inbox' }).querySelector('img')).toBeNull();
  });
});

describe('criterion 11: the latest stage note under the question', () => {
  const NOTE = 'Questions before the PRD:\n\n1. Which tab?\n   A. Changes\n   B. Crew\n2. How big?\n   A. small\n   B. large';
  const mon = (run) => render(<Monitor groups={{ waiting: [run], active: [], finished: [] }} query="" view={null} loadError={null} updatedAt={null} tick={0} onDone={vi.fn()} />);
  const noteBox = (root) => root.querySelector('[aria-label="Latest stage note"]');

  it('WaitingCard shows the multi-line note after the question as plain text, keeping line breaks, in a scrollable focusable region', () => {
    const { container } = render(<WaitingCard run={mk({ stage: 'clarify', note: NOTE, media: media(2) })} />);
    const box = noteBox(container);
    expect(box).toBeTruthy();
    expect(box.textContent).toBe(NOTE);
    expect(box.textContent).toContain('\n   A. Changes');
    expect(box.getAttribute('role')).toBe('region');
    expect(box.getAttribute('tabindex')).toBe('0');
    expect(container.textContent).toContain('Latest note');
    expect(box.closest('.card, article, section, div')).toBeTruthy();
    const ask = container.querySelector('.ask');
    expect(ask.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // before the thumbnails
    expect(box.compareDocumentPosition(container.querySelector('img')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('the Monitor inbox detail shows it too', () => {
    mon(mk({ stage: 'clarify', note: NOTE }));
    const inbox = screen.getByRole('complementary', { name: 'Decision inbox' });
    const box = noteBox(inbox);
    expect(box).toBeTruthy();
    expect(box.textContent).toBe(NOTE);
  });

  it('it scrolls inside the card: the css limits its height and sets overflow-y and pre-wrap', async () => {
    const fs = await import('node:fs'); const require_path = await import('node:path');
    const css = fs.readFileSync(require_path.resolve(import.meta.dirname, '../src/styles.css'), 'utf8');
    const block = /\.stage-note[\w-]*\s*\{[^}]*\}/g;
    const all = (css.match(block) || []).join('\n');
    expect(all).toMatch(/max-height\s*:/);
    expect(all).toMatch(/overflow-y\s*:\s*(auto|scroll)/);
    expect(all).toMatch(/white-space\s*:\s*pre-wrap/);
  });

  it('markup in the note is inert text', () => {
    const evil = '<img src=x onerror="window.__pwn=1"><b>bold</b>';
    const { container } = render(<WaitingCard run={mk({ stage: 'clarify', note: evil })} />);
    expect(noteBox(container).textContent).toBe(evil);
    expect(container.querySelector('[onerror], img, b')).toBeNull();
  });

  it('nothing at the decision gate (by stage or by an active gate node)', () => {
    let r = render(<WaitingCard run={mk({ stage: 'decision', note: NOTE })} />);
    expect(noteBox(r.container)).toBeNull();
    r.unmount();
    r = render(<WaitingCard run={mk({ stage: 'clarify', active: [{ id: 'decision', type: 'gate' }], note: NOTE })} />);
    expect(noteBox(r.container)).toBeNull();
    r.unmount();
    mon(mk({ stage: 'decision', note: NOTE }));
    expect(noteBox(screen.getByRole('complementary', { name: 'Decision inbox' }))).toBeNull();
  });

  it('nothing for empty, blank or missing notes', () => {
    for (const note of ['', '   \n  ', null, undefined]) {
      const { container, unmount } = render(<WaitingCard run={mk({ stage: 'clarify', note })} />);
      expect(noteBox(container)).toBeNull();
      expect(container.textContent).not.toContain('Latest note');
      unmount();
    }
  });

  it('nothing for a run that is not waiting', () => {
    for (const status of ['running', 'done', 'stopped']) {
      const { container, unmount } = render(<WaitingCard run={mk({ stage: 'clarify', status, note: NOTE })} />);
      expect(noteBox(container)).toBeNull();
      unmount();
    }
  });
});
