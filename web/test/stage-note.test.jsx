// Criterion 11: the waiting card shows the run's latest stage note (plain text) at a non-decision gate.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Monitor } from '../src/Monitor.jsx';
import { WaitingCard } from '../src/WaitingCards.jsx';

const NOTE = 'Clarifying questions\n1. Which users?\n   A. Admins\n   B. Everyone\n2. Keep the old page?';
const mk = (over = {}) => ({
  id: 'r1', title: 'Run r1', stage: 'gate1', stageName: 'Your solution', round: 1, maxRounds: 5, status: 'waiting', verdict: null,
  ask: 'Agree the spec?', actions: [{ label: 'Agree spec' }], textField: true, updatedAt: '2026-11-22T10:00:00Z', stageNote: NOTE, ...over,
});
const inMonitor = (run) =>
  render(<Monitor groups={{ waiting: [run], active: [], finished: [] }} query="" view={null} loadError={null} updatedAt={null} tick={0} onDone={vi.fn()} />);
const noteIn = (root) => within(root).queryByRole('region', { name: 'Latest stage note' });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('stage note on the waiting card', () => {
  it('WaitingCard shows the multi-line note under the question, line breaks kept', () => {
    render(<WaitingCard run={mk()} />);
    const n = noteIn(document.body);
    expect(n.textContent).toBe(NOTE);
    expect(n.textContent).toContain('   A. Admins\n   B. Everyone');
    expect(n.getAttribute('tabindex')).toBe('0');
    expect(screen.getByText('Latest note')).toBeTruthy();
    const ask = screen.getByText('Agree the spec?');
    expect(ask.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('the Monitor inbox detail shows it too', () => {
    inMonitor(mk());
    const n = noteIn(screen.getByRole('complementary', { name: 'Decision inbox' }));
    expect(n.textContent).toBe(NOTE);
    expect(n.textContent).toContain('A. Admins');
    expect(n.textContent).toContain('B. Everyone');
  });

  it('shows no note at the decision gate', () => {
    render(<WaitingCard run={mk({ stage: 'decision' })} />);
    expect(noteIn(document.body)).toBeNull();
    cleanup();
    render(<WaitingCard run={mk({ active: [{ type: 'gate', id: 'decision' }] })} />);
    expect(noteIn(document.body)).toBeNull();
  });

  it('shows no note when the run is not waiting', () => {
    render(<WaitingCard run={mk({ status: 'active' })} />);
    expect(noteIn(document.body)).toBeNull();
  });

  it('shows the stage note, not a later log line or escalation in run.note', () => {
    render(<WaitingCard run={mk({ note: 'waiting on Ryan' })} />);
    expect(noteIn(document.body).textContent).toBe(NOTE);
    expect(screen.queryByText('waiting on Ryan')).toBeNull();
  });

  it('shows no note when it is empty or only whitespace', () => {
    for (const note of ['', '  \n\t ', null, undefined]) {
      render(<WaitingCard run={mk({ stageNote: note })} />);
      expect(noteIn(document.body)).toBeNull();
      cleanup();
    }
  });

  it('renders markup as plain text', () => {
    const { container } = render(<WaitingCard run={mk({ stageNote: '<img src=x onerror=alert(1)>' })} />);
    expect(noteIn(container).textContent).toBe('<img src=x onerror=alert(1)>');
    expect(container.querySelector('img')).toBeNull();
  });
});
