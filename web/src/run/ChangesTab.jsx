import { useEffect, useRef, useState } from 'react';
import { Ago } from '../Ago.jsx';
import { getMedia, mediaUrl } from '../api.js';
import { useThrottledTick } from '../hooks.js';
import { agentLabels } from '../lib/crew.js';

const KIND = { image: 'Screenshot', video: 'Recording' };

// A full-size view of one screenshot: focus goes to Close, Escape / Close / a click outside the picture close it.
function Viewer({ item, onClose }) {
  const close = useRef(null);
  const caption = item.caption || KIND.image;
  useEffect(() => {
    close.current?.focus();
  }, []);
  return (
    <div
      className="media-viewer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="media-viewer-caption"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        } else if (e.key === 'Tab') {
          e.preventDefault(); // Close is the only control, so focus stays on it
          close.current?.focus();
        }
      }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="card media-viewer-box">
        <img src={item.url || mediaUrl(item.id)} alt={caption} />
        <p id="media-viewer-caption">{caption}</p>
        <button ref={close} type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

// The Changes tab: the screenshots and recordings agents attached to this run (attach_media), newest first.
export function ChangesTab({ detail, tick = 0 }) {
  const id = detail.run.id;
  const t = useThrottledTick(tick, 3000);
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(null);
  const opener = useRef(null);

  useEffect(() => {
    let stale = false;
    getMedia(id).then(
      (d) => !stale && (setItems(Array.isArray(d) ? d : []), setError(null)),
      (e) => !stale && setError(e.message), // keep the last good list on screen
    );
    return () => {
      stale = true;
    };
  }, [id, t]);

  const agents = agentLabels(detail.agents);
  const nodes = Array.isArray(detail.workflow?.nodes) ? detail.workflow.nodes : [];
  const stageName = (s) =>
    String(s || '')
      .split('+')
      .map((p) => nodes.find((n) => n.id === p)?.name || p)
      .join(' + ');
  const closeViewer = () => {
    setOpen(null);
    opener.current?.focus();
  };

  return (
    <div className="run-body changes-body" role="tabpanel" id="panel-changes" aria-labelledby="tab-changes">
      <section className="card changes-main" aria-label="Attached screenshots and recordings">
        <div className="cardhead">
          <h2>Screenshots and recordings</h2>
        </div>
        {error && (
          <p className="error pad" role="alert">
            {items ? `Out of date: ${error}` : `Could not load the changes: ${error}`}
          </p>
        )}
        {!items && !error && <p className="muted pad">Loading…</p>}
        {items &&
          (items.length ? (
            <ul className="media-list">
              {items.map((m) => {
                const caption = m.caption || KIND[m.kind] || 'Attachment';
                return (
                  <li key={m.id} className="media-item" data-kind={m.kind}>
                    {m.kind === 'video' ? (
                      <video controls preload="metadata" src={m.url || mediaUrl(m.id)} aria-label={caption} />
                    ) : (
                      <button
                        type="button"
                        className="media-thumb"
                        onClick={(e) => {
                          opener.current = e.currentTarget;
                          setOpen(m);
                        }}
                      >
                        <img src={m.url || mediaUrl(m.id)} alt={caption} loading="lazy" />
                      </button>
                    )}
                    <p className="media-caption">{caption}</p>
                    <p className="faint small media-meta">
                      <span className="chip">{KIND[m.kind] || 'File'}</span> {stageName(m.stage) || 'No stage'} · {(m.agentId != null && agents.get(m.agentId)) || 'Unknown agent'} · <Ago at={m.at} />
                    </p>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted pad">Nothing attached yet. Agents add screenshots and recordings with the attach_media tool.</p>
          ))}
      </section>
      {open && <Viewer item={open} onClose={closeViewer} />}
    </div>
  );
}
