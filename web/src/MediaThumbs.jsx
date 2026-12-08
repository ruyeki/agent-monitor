import { mediaUrl } from './api.js';
import { runHref } from './lib/route.js';

// Up to three screenshot thumbnails of what a waiting run attached, each linking to the run's Changes tab. Nothing when none.
export function MediaThumbs({ run }) {
  const count = run?.media?.count || 0;
  if (!count) return null;
  const images = Array.isArray(run.media.images) ? run.media.images.slice(0, 3) : [];
  const href = runHref(run.id, 'changes');
  return (
    <div className="media-thumbs">
      {images.length > 0 && (
        <ul className="media-thumb-row" aria-label="Attached screenshots">
          {images.map((m) => (
            <li key={m.id}>
              <a href={href}>
                <img src={mediaUrl(m.id)} alt={m.caption || 'Screenshot'} loading="lazy" />
              </a>
            </li>
          ))}
        </ul>
      )}
      <a className="small" href={href}>
        See all {count} in Changes
      </a>
    </div>
  );
}
