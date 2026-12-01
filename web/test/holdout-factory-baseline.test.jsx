// Baseline (am-factory-needs-you): the Monitor and App as they behave today with no factory data, in any shape.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App.jsx';
import { Monitor } from '../src/Monitor.jsx';

const KEY = 'agent-monitor-layout';
const mk = (id, over = {}) => ({
  id, title: `Run ${id}`, stage: 'gate1', stageName: 'Your solution', round: 1, maxRounds: 5, status: 'waiting', verdict: null,
  ask: `Question for ${id}?`, actions: [{ label: 'Agree spec' }, { label: 'Stop run' }], textField: true, updatedAt: '2026-11-22T10:00:00Z', ...over,
});
const j = (b, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(b) });

beforeEach(() => {
  try { localStorage.clear(); } catch { /* ignore */ }
  globalThis.EventSource = class { close() {} };
  window.location.hash = '#/';
});
afterEach(() => { vi.restoreAllMocks(); window.location.hash = ''; try { localStorage.clear(); } catch { /* ignore */ } });

const monitor = (waiting, extra = {}) => render(<Monitor groups={{ waiting, active: [], finished: [] }} query="" view={null} loadError={null} updatedAt={null} tick={0} onDone={() => {}} {...extra} />);

describe('Monitor with no factory prop', () => {
  it('shows the waiting runs in the inbox with the run count', () => {
    globalThis.fetch = vi.fn(() => j({}));
    monitor([mk('w1'), mk('w2')]);
    const inbox = screen.getByRole('complementary', { name: 'Decision inbox' });
    expect(within(inbox).getByRole('heading', { level: 2 }).textContent).toBe('2 need your input');
    expect(within(inbox).getAllByRole('article').length).toBe(2);
  });
  it('no runs: the strip shows Needs you 0 and the inbox has its empty state', () => {
    globalThis.fetch = vi.fn(() => j({}));
    monitor([]);
    expect(screen.getByRole('region', { name: 'Today' }).textContent).toMatch(/Needs you/);
    expect(screen.queryByText(/Hephaestus/)).toBeNull();
  });
  it('the fleet layout shows no inbox when nothing waits', () => {
    localStorage.setItem(KEY, 'fleet');
    globalThis.fetch = vi.fn(() => j({}));
    monitor([]);
    expect(screen.queryByRole('complementary', { name: 'Decision inbox' })).toBeNull();
  });
});

describe('App with no usable factory endpoint', () => {
  for (const [name, factoryRes] of [['every GET is {}', () => j({})], ['404', () => j({ error: 'Not found.' }, false)], ['rejects', () => Promise.reject(new Error('down'))]]) {
    it(`counts only runs and shows no error when /api/factory ${name}`, async () => {
      globalThis.fetch = vi.fn((url) => {
        if (url === '/api/runs') return j([mk('w1'), { ...mk('a1'), status: 'active', ask: null, actions: [] }]);
        if (url === '/api/factory') return factoryRes();
        return j({});
      });
      render(<App />);
      await screen.findByRole('article', { name: 'Waiting on you: Run w1' });
      const views = within(screen.getByRole('navigation', { name: 'Views' }));
      await waitFor(() => expect(views.getByRole('button', { name: /^Needs you/ }).textContent).toBe('Needs you1'));
      expect(screen.queryByText(/Could not load runs/)).toBeNull();
      expect(screen.queryByText(/Hephaestus/)).toBeNull();
    });
  }
});
