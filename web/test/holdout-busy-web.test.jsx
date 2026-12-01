import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountsPage } from '../src/accounts/AccountsPage.jsx';
import { checkedText, clockTime, inUseOf } from '../src/accounts/accountsLib.js';

const NOW = Date.now();
const MIN = 60_000;
const H = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
const acc = (o = {}) => ({
  name: 'a', email: null, active: false, saved: true, status: 'available', fiveHour: 20, sevenDay: 10, fiveHourResetsAt: NOW + 3 * H,
  sevenDayResetsAt: NOW + 72 * H, left: 80, limitedUntil: null, refreshExpiresAt: iso(NOW + 30 * 24 * H), readingAt: iso(NOW - 5 * MIN), checkedAt: null, inUse: null, ...o,
});
const SINCE = iso(NOW - 40 * MIN);
const LAST = iso(NOW - 10 * MIN);
const other = { by: 'someone-else', up: 3, since: SINCE, lastRiseAt: LAST };
const maybe = { by: 'maybe-you', up: 2, since: SINCE, lastRiseAt: LAST };

describe('inUseOf / checkedText', () => {
  it('null without an inUse verdict', () => {
    expect(inUseOf(acc(), NOW)).toBeNull();
    expect(inUseOf({}, NOW)).toBeNull();
    expect(inUseOf(null, NOW)).toBeNull();
  });
  it('someone else: badge text, wait tone, plain-English detail with the times', () => {
    const r = inUseOf(acc({ inUse: other }), NOW);
    expect(r.text).toBe('In use by someone else');
    expect(r.tone).toBe('wait');
    expect(r.detail).toBe(`Someone else is on it: up 3% since ${clockTime(SINCE, NOW)}, last seen rising at ${clockTime(LAST, NOW)}.`);
  });
  it('maybe you: neutral badge, idle tone, detail says it may be your own chats', () => {
    const r = inUseOf(acc({ inUse: maybe }), NOW);
    expect(r.text).toBe('In use, maybe by your own chats');
    expect(r.tone).toBe('idle');
    expect(r.detail).toBe(`Up 2% since ${clockTime(SINCE, NOW)}, maybe from your own chats.`);
  });
  it('checkedText: "Checked X ago" or null', () => {
    expect(checkedText(acc(), NOW)).toBeNull();
    expect(checkedText(acc({ checkedAt: iso(NOW - 5 * MIN) }), NOW)).toBe('Checked 5m ago');
    expect(checkedText(acc({ checkedAt: iso(NOW - 2 * H) }), NOW)).toBe('Checked 2h ago');
  });
});

let state;
const reply = (status, body) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
beforeEach(() => {
  globalThis.fetch = vi.fn((url, opts = {}) => ((opts.method ?? 'GET') === 'GET' ? reply(200, JSON.parse(JSON.stringify(state))) : reply(404, { error: 'no' })));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const card = (name) => document.querySelector(`article[data-account="${name}"]`);
async function open() {
  render(<AccountsPage tick={0} pollMs={20} />);
  await waitFor(() => expect(card('ryan')).toBeTruthy());
}

describe('Accounts page badge', () => {
  it('shows the badge, the detail line and "Checked X ago" in plain text on the right cards only', async () => {
    state = {
      enabled: true, liveReason: null, liveRuns: 0, refresh: null, signIn: null,
      accounts: [
        acc({ name: 'ryan', active: true, checkedAt: iso(NOW - 2 * MIN) }),
        acc({ name: 'lab', inUse: other, checkedAt: iso(NOW - 5 * MIN) }),
        acc({ name: 'orders', inUse: maybe, checkedAt: iso(NOW - 7 * MIN) }),
        acc({ name: 'plain' }),
      ],
    };
    await open();
    const lab = within(card('lab'));
    expect(lab.getByText('In use by someone else')).toBeTruthy();
    expect(lab.getByText(/Someone else is on it: up 3% since/)).toBeTruthy();
    expect(lab.getByText('Checked 5m ago')).toBeTruthy();
    expect(lab.getByText('Available')).toBeTruthy();
    const orders = within(card('orders'));
    expect(orders.getByText('In use, maybe by your own chats')).toBeTruthy();
    expect(orders.getByText(/maybe from your own chats/)).toBeTruthy();
    expect(orders.queryByText('In use by someone else')).toBeNull();
    const ryan = within(card('ryan'));
    expect(ryan.getByText('Checked 2m ago')).toBeTruthy();
    expect(ryan.queryByText(/In use/)).toBeNull();
    const plain = within(card('plain'));
    expect(plain.queryByText(/In use/)).toBeNull();
    expect(plain.queryByText(/^Checked/)).toBeNull();
  });
  it('the manual switch button stays enabled on a flagged account', async () => {
    state = { enabled: true, liveReason: null, liveRuns: 0, refresh: null, signIn: null, accounts: [acc({ name: 'ryan', active: true }), acc({ name: 'lab', inUse: other })] };
    await open();
    const btn = within(card('lab')).getByRole('button', { name: 'Switch to this account' });
    expect(btn.disabled).toBe(false);
  });
});
