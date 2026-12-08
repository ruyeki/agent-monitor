// Gate 2 thumbnails: up to three, linking to the Changes tab, plus "See all N in Changes"; nothing without media.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MediaThumbs } from '../src/MediaThumbs.jsx';
import { WaitingCard } from '../src/WaitingCards.jsx';

afterEach(cleanup);

const imgs = (n) => Array.from({ length: n }, (_, i) => ({ id: `id${i}`, caption: `Shot ${i}`, url: `/api/media/id${i}` }));
const run = (media, over = {}) => ({ id: 'r1', title: 'T', stage: 'gate2', stageName: 'Gate 2', round: 1, maxRounds: 5, status: 'waiting', ask: 'Accept?', actions: [{ label: 'Accept' }], updatedAt: new Date().toISOString(), media, ...over });

describe('MediaThumbs', () => {
  it('shows up to three thumbnails linking to the Changes tab and a see-all link', () => {
    render(<MediaThumbs run={run({ count: 5, images: imgs(4) })} />);
    const pics = screen.getAllByRole('img');
    expect(pics).toHaveLength(3);
    expect(pics[0].getAttribute('alt')).toBe('Shot 0');
    expect(pics[0].getAttribute('src')).toBe('/api/media/id0');
    expect(pics[0].getAttribute('loading')).toBe('lazy');
    expect(pics[0].closest('a').getAttribute('href')).toBe('#/runs/r1/changes');
    expect(screen.getByRole('link', { name: 'See all 5 in Changes' }).getAttribute('href')).toBe('#/runs/r1/changes');
  });

  it('shows only the link when there are videos but no images', () => {
    render(<MediaThumbs run={run({ count: 2, images: [] })} />);
    expect(screen.queryAllByRole('img')).toHaveLength(0);
    expect(screen.getByRole('link', { name: 'See all 2 in Changes' })).toBeTruthy();
  });

  it('draws nothing for count 0, an empty media object or a missing field', () => {
    for (const media of [{ count: 0, images: [] }, {}, undefined]) {
      const { container, unmount } = render(<MediaThumbs run={run(media)} />);
      expect(container.innerHTML).toBe('');
      unmount();
    }
  });

  it('a caption with HTML is alt text only', () => {
    const { container } = render(<MediaThumbs run={run({ count: 1, images: [{ id: 'x', caption: '<b>hi</b>' }] })} />);
    expect(container.querySelector('b')).toBeNull();
    expect(screen.getByRole('img').getAttribute('alt')).toBe('<b>hi</b>');
  });

  it('appears on the waiting card, after the question', () => {
    render(<WaitingCard run={run({ count: 1, images: imgs(1) })} />);
    const card = screen.getByRole('article');
    expect(within(card).getByRole('link', { name: 'See all 1 in Changes' })).toBeTruthy();
    expect(within(card).getByRole('img', { name: 'Shot 0' })).toBeTruthy();
  });

  it('a waiting card without media has no thumbnails', () => {
    render(<WaitingCard run={run(undefined)} />);
    expect(screen.queryByRole('link', { name: /See all/ })).toBeNull();
  });
});

describe('Monitor inbox detail', () => {
  it('shows the thumbnails of the open waiting run', async () => {
    const { Monitor } = await import('../src/Monitor.jsx');
    const w = { ...run({ count: 2, images: imgs(2) }), title: 'Run w1', updatedAt: '2026-11-22T10:00:00Z', textField: false };
    globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    render(<Monitor groups={{ waiting: [w], active: [], finished: [] }} query="" view={null} loadError={null} updatedAt={null} tick={0} onDone={() => {}} />);
    const pane = screen.getByRole('complementary', { name: 'Decision inbox' });
    expect(within(pane).getByRole('link', { name: 'See all 2 in Changes' })).toBeTruthy();
    expect(within(pane).getByRole('img', { name: 'Shot 0' })).toBeTruthy();
  });
});
