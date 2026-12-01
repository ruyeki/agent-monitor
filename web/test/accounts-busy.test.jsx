import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountsPage } from '../src/accounts/AccountsPage.jsx';
import { checkedText, clockTime, inUseOf } from '../src/accounts/accountsLib.js';

const NOW = Date.now();
const MIN = 60_000;
const H = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
const acc = (o = {}) => ({
  name: 'a', email: null, active: false, saved: true, status: 'available', fiveHour: 20, sevenDay: 10, fiveHourResetsAt: NOW + 3 * H,
  sevenDayResetsAt: NOW + 72 * H, left: 80, limitedUntil: null, refreshExpiresAt: iso(NOW + 30 * 24 * H), readingAt: iso(NOW - 10 * MIN),
  checkedAt: null, inUse: null, ...o,
});
const since = iso(NOW - 2 * H);
const rising = iso(NOW - 5 * MIN);
const ryan = () => acc({ name: 'ryan', active: true });
const other = () => acc({ name: 'other', checkedAt: iso(NOW - 4 * MIN), inUse: { by: 'someone-else', up: 3, since, lastRiseAt: rising } });
const mine = () => acc({ name: 'mine', inUse: { by: 'maybe-you', up: 2, since, lastRiseAt: rising } });
const plain = () => acc({ name: 'plain' });

beforeEach(() => {
  const state = { enabled: true, accounts: [ryan(), other(), mine(), plain()], liveReason: null, liveRuns: 0, refresh: null, signIn: null };
  globalThis.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(JSON.stringify(state))) }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const card = (name) => document.querySelector(`article[data-account="${name}"]`);
async function open() {
  render(<AccountsPage tick={0} pollMs={20} />);
  await waitFor(() => expect(card('ryan')).toBeTruthy());
}

describe('Accounts page: in-use badge and "checked" time', () => {
  it('someone-else: badge plus the detail line', async () => {
    await open();
    const c = within(card('other'));
    expect(c.getByText('In use by someone else')).toBeTruthy();
    expect(c.getByText(`Someone else is on it: up 3% since ${clockTime(since)}, last seen rising at ${clockTime(rising)}.`)).toBeTruthy();
  });

  it('maybe-you: its own badge and detail', async () => {
    await open();
    const c = within(card('mine'));
    expect(c.getByText('In use, maybe by your own chats')).toBeTruthy();
    expect(c.getByText(`Up 2% since ${clockTime(since)}, maybe from your own chats.`)).toBeTruthy();
    expect(c.queryByText('In use by someone else')).toBeNull();
  });

  it('no badge, detail or checked line when inUse and checkedAt are null', async () => {
    await open();
    const el = card('plain');
    expect(el.textContent).not.toMatch(/In use|Someone else|Checked/);
    expect(card('ryan').textContent).not.toMatch(/In use|Checked/);
  });

  it('shows "Checked X ago"', async () => {
    await open();
    expect(within(card('other')).getByText('Checked 4m ago')).toBeTruthy();
  });

  it('the switch button stays enabled on a flagged available account', async () => {
    await open();
    for (const n of ['other', 'mine']) {
      expect(within(card(n)).getByRole('button', { name: /Switch to this account/ }).disabled).toBe(false);
    }
  });
});

describe('inUseOf / checkedText', () => {
  it('tones, and null for no flag', () => {
    expect(inUseOf(other(), NOW).tone).toBe('wait');
    expect(inUseOf(mine(), NOW).tone).toBe('idle');
    expect(inUseOf(plain(), NOW)).toBeNull();
    expect(checkedText(plain(), NOW)).toBeNull();
    expect(checkedText(other(), NOW)).toBe('Checked 4m ago');
  });
});
