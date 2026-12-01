import { useState } from 'react';
import { factoryReply } from './api.js';

// The factory's Hephaestus decision cards as inbox decisions. Card text is untrusted: it only ever goes in as React text nodes.
export const factoryDecisionId = (card) => `factory:${card.id}`;
const DAY = 86_400_000;
const SECTIONS = [
  ['found', 'What I found'],
  ['need', 'What I need from you'],
  ['recommendation', 'Recommendation'],
  ['links', 'Links'],
  ['other', 'Notes'],
];
const HINTS = { refused: 'Hephaestus refused the token', 'not configured': 'Hephaestus not configured' };

// "today" / "1 day ago" / "N days ago" from the card's UTC creation date; a future date counts as today.
export function cardAge(created, now = Date.now()) {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(created ?? '') ? Date.parse(created) : NaN;
  if (Number.isNaN(t)) return null;
  const days = Math.max(0, Math.floor((now - t) / DAY));
  return days === 0 ? 'today' : days === 1 ? '1 day ago' : `${days} days ago`;
}

// The hint under the inbox when the last Hephaestus poll failed; nothing when the factory is off or fine.
export const factoryHint = (f) => (f?.enabled && f.ok === false ? (HINTS[f.error] ?? 'Hephaestus unreachable') : null);

export const factoryCards = (f) => (Array.isArray(f) ? f : Array.isArray(f?.cards) ? f.cards : []);

function ReplyBox({ card, disabled, onDone }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setSending(true);
    setError(null);
    try {
      await factoryReply(card.id, t);
      setText('');
      onDone?.();
    } catch (e) {
      setError(e.message);
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="factory-reply">
      <textarea
        aria-label={`Reply for [Factory] ${card.title}`}
        rows={3}
        value={text}
        disabled={disabled || sending}
        onChange={(e) => setText(e.target.value)}
        placeholder="Your reply (saved on the Hephaestus card)"
      />
      <button type="button" className="sm" disabled={disabled || sending || !text.trim()} onClick={send}>
        Reply
      </button>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function CopyForClaude({ card }) {
  const [copied, setCopied] = useState(false);
  // Card text is untrusted (any Hephaestus user can write one), so only the id goes into the prompt Ryan pastes
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`Hephaestus card #${card.id} needs my decision. Read it with get_task ${card.id} and help me answer it.`);
      setCopied(true);
    } catch {
      /* no clipboard access: nothing to do */
    }
  };
  return (
    <button type="button" className="ghost sm" onClick={copy}>
      {copied ? 'Copied' : 'Copy for Claude'}
    </button>
  );
}

// `Resolve` goes through the inbox's onDecide; Reply is its own button in the extra slot.
export function factoryDecision(card, onDone) {
  const age = cardAge(card.created);
  const replies = Array.isArray(card.replies) ? card.replies : [];
  const link = typeof card.url === 'string' && /^https?:\/\//.test(card.url) ? card.url : null;
  return {
    id: factoryDecisionId(card),
    label: `[Factory] ${card.title}`,
    title: (
      <>
        <span className="pill factory-tag">[Factory]</span> {card.title}
      </>
    ),
    detail: (
      <div className="factory-detail">
        <div className="pane-meta">
          <span className="mono">#{card.id}</span>
          {card.cause && <span>{card.cause}</span>}
          {age && <span>{age}</span>}
        </div>
        {SECTIONS.map(([key, label]) => {
          const text = card.sections?.[key] ?? (key === 'other' ? card.other : '');
          return text ? (
            <section key={key} className="factory-section">
              <h4 className="factory-label">{label}</h4>
              <div className="factory-text">{text}</div>
            </section>
          ) : null;
        })}
        {replies.length > 0 && (
          <section className="factory-section">
            <h4 className="factory-label">Replies</h4>
            {replies.map((r, i) => (
              <div key={i} className="factory-text">
                <span className="faint">{r.at}</span>
                {'\n'}
                {r.text}
              </div>
            ))}
          </section>
        )}
      </div>
    ),
    actions: ['Resolve'],
    extra: ({ disabled }) => <ReplyBox card={card} disabled={disabled} onDone={onDone} />,
    footer: (
      <>
        {link && (
          <a className="open-run" href={link} target="_blank" rel="noreferrer">
            Open in Hephaestus →
          </a>
        )}
        <CopyForClaude card={card} />
      </>
    ),
    rowProps: { 'aria-label': `Needs you: [Factory] ${card.title}`, 'data-factory-id': String(card.id) },
  };
}
