import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountsPage } from '../src/accounts/AccountsPage.jsx';
import { checkedText, clockTime, inUseOf, quietText } from '../src/accounts/accountsLib.js';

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
const quietSince = iso(NOW - 40 * MIN);
const freeAfter = iso(NOW + 20 * MIN);
const coolEl = () => acc({ name: 'cool', inUse: { by: 'someone-else', up: 3, since, lastRiseAt: quietSince, quietMin: 40, freeAfter } });
const coolMine = () => acc({ name: 'coolmine', inUse: { by: 'maybe-you', up: 2, since, lastRiseAt: quietSince, quietMin: 40, freeAfter } });
const free = () => acc({ name: 'free', quiet: { since: iso(NOW - 90 * MIN), free: true } });
const still = () => acc({ name: 'still', quiet: { since: iso(NOW - 30 * MIN), free: false } });

beforeEach(() => {
  const state = { enabled: true, accounts: [ryan(), other(), mine(), plain(), coolEl(), coolMine(), free(), still()], liveReason: null, liveRuns: 0, refresh: null, signIn: null };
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

  it('cooling: "Quiet for N min" pill and the detail with both times', async () => {
    await open();
    const c = within(card('cool'));
    expect(c.getByText('Quiet for 40 min')).toBeTruthy();
    expect(c.getByText(`Was in use by someone else (up 3% since ${clockTime(since)}). Quiet since ${clockTime(quietSince)}; counts as free after ${clockTime(freeAfter)}.`)).toBeTruthy();
    expect(c.queryByText('In use by someone else')).toBeNull();
    const m = within(card('coolmine'));
    expect(m.getByText('Quiet for 40 min')).toBeTruthy();
    expect(m.getByText(`Was in use, maybe by your own chats (up 2% since ${clockTime(since)}). Quiet since ${clockTime(quietSince)}; counts as free after ${clockTime(freeAfter)}.`)).toBeTruthy();
  });

  it('quiet lines: "Looks free" after 60 min, "No usage change since" before; a rising account keeps its texts', async () => {
    await open();
    expect(within(card('free')).getByText(`Looks free: no usage change since ${clockTime(iso(NOW - 90 * MIN))}.`)).toBeTruthy();
    expect(within(card('still')).getByText(`No usage change since ${clockTime(iso(NOW - 30 * MIN))}.`)).toBeTruthy();
    expect(card('other').textContent).not.toMatch(/Quiet|usage change/);
    expect(card('plain').textContent).not.toMatch(/usage change/);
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

  it('cooling tones follow who it was; quietText is null without a quiet field', () => {
    expect(inUseOf(coolEl(), NOW)).toMatchObject({ text: 'Quiet for 40 min', tone: 'wait' });
    expect(inUseOf(coolMine(), NOW)).toMatchObject({ text: 'Quiet for 40 min', tone: 'idle' });
    expect(quietText(plain(), NOW)).toBeNull();
    expect(quietText(free(), NOW)).toMatch(/^Looks free: no usage change since /);
  });
});
