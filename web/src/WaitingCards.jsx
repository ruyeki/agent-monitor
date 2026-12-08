import { useState } from 'react';
import { respond } from './api.js';
import { Ago } from './Ago.jsx';
import { CodexTag } from './RunList.jsx';
import { ClockIcon } from './RunBits.jsx';
import { parseAsk, splitCode } from './lib/ask.js';
import { EndConfirm } from './EndConfirm.jsx';
import { MediaThumbs } from './MediaThumbs.jsx';

function Code({ text }) {
  return splitCode(text).map((s, i) => (s.code ? <code key={i}>{s.text}</code> : s.text));
}

export function Ask({ text }) {
  const { heading, blocks } = parseAsk(text);
  if (!heading) return null;
  return (
    <div className="ask">
      <h4 className="ask-heading"><Code text={heading} /></h4>
      {blocks.map((b, i) =>
        b.kind === 'row' ? (
          <div key={i} className="ask-row">
            <span className="ask-label">{b.label}</span>
            <span className="ask-text"><Code text={b.text} /></span>
          </div>
        ) : (
          <p key={i} className="ask-para"><Code text={b.text} /></p>
        ),
      )}
    </div>
  );
}

// The latest stage note (clarifying questions, PRD summary) while the run waits at a gate. Plain text only.
export function StageNote({ run }) {
  const gate = run.active?.find((a) => a.type === 'gate')?.id ?? run.stage;
  const note = typeof run.stageNote === 'string' ? run.stageNote : '';
  if (run.status !== 'waiting' || gate === 'decision' || !note.trim()) return null;
  return (
    <div className="stage-note">
      <span className="stage-note-label">Latest note</span>
      <div className="stage-note-body" role="region" aria-label="Latest stage note" tabIndex={0}>{note}</div>
    </div>
  );
}

// The card for one run that is waiting on you: the question, an optional reply box, and one button per action.
export function WaitingCard({ run, onDone }) {
  const [text, setText] = useState('');
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState(null);
  const [confirming, setConfirming] = useState(null); // the ending answer waiting for its second click

  async function send(action) {
    setConfirming(null);
    setPosting(true);
    setError(null);
    try {
      await respond(run.id, action, text);
      setText('');
      onDone?.();
    } catch (e) {
      setError(e.message);
    } finally {
      setPosting(false);
    }
  }

  return (
    <article className="card waiting-card" aria-label={`Waiting on you: ${run.title}`}>
      <header className="card-head">
        <h3>
          <ClockIcon />
          {run.title}
          <CodexTag run={run} />
        </h3>
        <span className="muted">
          {run.stageName || run.stage} · round {run.round}/{run.maxRounds} · <Ago at={run.updatedAt} />
        </span>
      </header>
      <Ask text={run.ask} />
      <StageNote run={run} />
      <MediaThumbs run={run} />
      {run.textField && (
        <textarea
          aria-label={`Reply for ${run.title}`}
          rows={3}
          value={text}
          disabled={posting}
          onChange={(e) => setText(e.target.value)}
          placeholder="Your reply (optional)"
        />
      )}
      <div className="actions">
        {confirming ? (
          <EndConfirm answer={confirming} disabled={posting} confirm={() => send(confirming)} cancel={() => setConfirming(null)} />
        ) : (
          (run.actions || []).map((a) => (
            <button key={a.label} type="button" className={a.ends ? 'danger' : undefined} disabled={posting} onClick={() => (a.ends ? setConfirming(a.label) : send(a.label))}>
              {a.label}
            </button>
          ))
        )}
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}
