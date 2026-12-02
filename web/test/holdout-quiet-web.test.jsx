// Verifier test for #2589 (am-account-quiet).
import { cleanup, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountsPage } from '../src/accounts/AccountsPage.jsx';
import { clockTime, inUseOf, quietText } from '../src/accounts/accountsLib.js';

const NOW = Date.now();
const MIN = 60_000;
const H = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();
const acc = (o = {}) => ({
  name: 'a', email: null, active: false, saved: true, status: 'available', fiveHour: 20, sevenDay: 10, fiveHourResetsAt: NOW + 3 * H,
  sevenDayResetsAt: NOW + 72 * H, left: 80, limitedUntil: null, refreshExpiresAt: iso(NOW + 30 * 24 * H), readingAt: iso(NOW - 5 * MIN), checkedAt: null, inUse: null, quiet: null, ...o,
});
const SINCE = iso(NOW - 80 * MIN);
const LAST = iso(NOW - 25 * MIN);
const FREE = iso(NOW + 35 * MIN);
const cool = (by) => ({ by, up: 3, since: SINCE, lastRiseAt: LAST, quietMin: 25, freeAfter: FREE });

describe('cooling text', () => {
  it('someone else: "Quiet for N min", wait tone, exact detail', () => {
    const r = inUseOf(acc({ inUse: cool('someone-else') }), NOW);
    expect(r.text).toBe('Quiet for 25 min');
    expect(r.tone).toBe('wait');
    expect(r.detail).toBe(`Was in use by someone else (up 3% since ${clockTime(SINCE, NOW)}). Quiet since ${clockTime(LAST, NOW)}; counts as free after ${clockTime(FREE, NOW)}.`);
  });
  it('maybe you: idle tone, exact detail', () => {
    const r = inUseOf(acc({ inUse: cool('maybe-you') }), NOW);
    expect(r.text).toBe('Quiet for 25 min');
    expect(r.tone).toBe('idle');
    expect(r.detail).toBe(`Was in use, maybe by your own chats (up 3% since ${clockTime(SINCE, NOW)}). Quiet since ${clockTime(LAST, NOW)}; counts as free after ${clockTime(FREE, NOW)}.`);
  });
  it('quietMin 0 still counts as cooling', () => {
    expect(inUseOf(acc({ inUse: { ...cool('someone-else'), quietMin: 0 } }), NOW).text).toBe('Quiet for 0 min');
  });
  it('rising text is unchanged when there is no quietMin', () => {
    const r = inUseOf(acc({ inUse: { by: 'someone-else', up: 3, since: SINCE, lastRiseAt: LAST } }), NOW);
    expect(r.text).toBe('In use by someone else');
    expect(r.detail).toBe(`Someone else is on it: up 3% since ${clockTime(SINCE, NOW)}, last seen rising at ${clockTime(LAST, NOW)}.`);
  });
});

describe('quietText', () => {
  it('null without a quiet value or with junk', () => {
    expect(quietText(acc(), NOW)).toBeNull();
    expect(quietText({}, NOW)).toBeNull();
    expect(quietText(null, NOW)).toBeNull();
  });
  it('quiet but not yet an hour', () => {
    expect(quietText(acc({ quiet: { since: SINCE, free: false } }), NOW)).toBe(`No usage change since ${clockTime(SINCE, NOW)}.`);
  });
  it('free after an hour', () => {
    expect(quietText(acc({ quiet: { since: SINCE, free: true } }), NOW)).toBe(`Looks free: no usage change since ${clockTime(SINCE, NOW)}.`);
  });
});

let state;
const reply = (status, body) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
beforeEach(() => {
  globalThis.fetch = vi.fn((url, opts = {}) => ((opts.method ?? 'GET') === 'GET' ? reply(200, JSON.parse(JSON.stringify(state))) : reply(404, { error: 'no' })));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const card = (name) => document.querySelector(`article[data-account="${name}"]`);

describe('Accounts page', () => {
  it('shows the cooling pill and detail, the quiet line on quiet cards, and nothing on the rest', async () => {
    state = {
      enabled: true, liveReason: null, liveRuns: 0, refresh: null, signIn: null,
      accounts: [
        acc({ name: 'ryan', active: true }),
        acc({ name: 'lab', inUse: cool('someone-else') }),
        acc({ name: 'orders', quiet: { since: SINCE, free: true } }),
        acc({ name: 'plain', quiet: { since: SINCE, free: false } }),
        acc({ name: 'none' }),
      ],
    };
    render(<AccountsPage tick={0} pollMs={20} />);
    await waitFor(() => expect(card('ryan')).toBeTruthy());
    const lab = within(card('lab'));
    expect(lab.getByText('Quiet for 25 min')).toBeTruthy();
    expect(lab.getByText(/Was in use by someone else \(up 3% since/)).toBeTruthy();
    expect(lab.queryByText(/^Looks free/)).toBeNull();
    expect(within(card('orders')).getByText(`Looks free: no usage change since ${clockTime(SINCE, NOW)}.`)).toBeTruthy();
    expect(within(card('plain')).getByText(`No usage change since ${clockTime(SINCE, NOW)}.`)).toBeTruthy();
    expect(card('none').querySelector('.acct-quiet')).toBeNull();
    expect(card('ryan').querySelector('.acct-quiet')).toBeNull();
    expect(card('orders').querySelector('p.acct-facts.acct-quiet')).toBeTruthy();
  });
  it('the manual switch button stays enabled on a cooling account', async () => {
    state = { enabled: true, liveReason: null, liveRuns: 0, refresh: null, signIn: null, accounts: [acc({ name: 'ryan', active: true }), acc({ name: 'lab', inUse: cool('someone-else') })] };
    render(<AccountsPage tick={0} pollMs={20} />);
    await waitFor(() => expect(card('lab')).toBeTruthy());
    expect(within(card('lab')).getByRole('button', { name: 'Switch to this account' }).disabled).toBe(false);
  });
});
