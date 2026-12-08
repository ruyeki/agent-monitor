// Screenshots and recordings an agent attaches to a run. Files are copied to <dataDir>/media/<run>/<id>.<ext>;
// the type comes from the file's first bytes, never from its name. Nothing here is sent anywhere.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';

const MB = 1024 * 1024;
const LIMITS = { image: 10 * MB, video: 50 * MB, run: 300 * MB };
const MAX_FILES_PER_RUN = 200;
const MAX_CAPTION = 500;
const MAX_STAGE = 80;
const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'dash', 'mmp4']);
const BAD_TYPE = 'not a PNG, JPEG, WebP, GIF, MP4 or WebM file (checked by its contents)';

const startsWith = (b, bytes) => bytes.every((x, i) => b[i] === x);
const ascii = (b, from, to) => b.toString('latin1', from, to);

// First bytes -> { kind, mime, ext } or null.
export function sniff(b) {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: 'image', mime: 'image/png', ext: 'png' };
  if (startsWith(b, [0xff, 0xd8, 0xff])) return { kind: 'image', mime: 'image/jpeg', ext: 'jpg' };
  if (['GIF87a', 'GIF89a'].includes(ascii(b, 0, 6))) return { kind: 'image', mime: 'image/gif', ext: 'gif' };
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return { kind: 'image', mime: 'image/webp', ext: 'webp' };
  if (startsWith(b, [0x1a, 0x45, 0xdf, 0xa3]) && b.includes('webm')) return { kind: 'video', mime: 'video/webm', ext: 'webm' };
  if (ascii(b, 4, 8) === 'ftyp' && MP4_BRANDS.has(ascii(b, 8, 12))) return { kind: 'video', mime: 'video/mp4', ext: 'mp4' };
  return null;
}

export function createMedia({ store, dataDir, callerOf = () => null }) {
  const root = path.resolve(dataDir, 'media');
  const inside = (p) => p.startsWith(root + path.sep);
  const dirOf = (runId) => path.join(root, runId);
  const mbOf = (n) => `${Math.round(n / MB)} MB`;
  const fail = (error) => ({ error });

  // Reads the head of an open file; returns { type } or { error }.
  const headOf = (fd) => {
    const head = Buffer.alloc(64);
    const n = fs.readSync(fd, head, 0, 64, 0);
    const type = sniff(head.subarray(0, n));
    return type ? { type } : fail(BAD_TYPE);
  };

  // One attach: { error } in plain words, or { row }. The file is opened once and every later step uses that handle.
  async function attach({ run: runId, path: file, caption, stage } = {}) {
    const run = store.getRun(runId);
    if (!run) return fail(`No run '${runId}'.`);
    const cap = typeof caption === 'string' ? caption.trim() : '';
    if (!cap) return fail('A caption is required: say what the file shows.');
    if (cap.length > MAX_CAPTION) return fail(`The caption is longer than ${MAX_CAPTION} characters.`);
    if (stage != null && (typeof stage !== 'string' || stage.length > MAX_STAGE)) return fail(`The stage is longer than ${MAX_STAGE} characters.`);
    if (typeof file !== 'string' || !file) return fail('A file path is required.');
    if (/^[\\/]{2}/.test(file)) return fail('Network shares and device paths are not accepted; give a local file path.');
    if (!path.isAbsolute(file)) return fail(`The path must be a full path, not '${file}'.`);
    let st;
    try { st = fs.lstatSync(file); } catch (e) { return fail(e.code === 'ENOENT' || e.code === 'ENOTDIR' ? `There is no file at ${file}.` : `Cannot read ${file}.`); }
    if (st.isSymbolicLink()) return fail(`${file} is a link; attach the file itself.`);
    if (!st.isFile()) return fail(`${file} is not a regular file.`);

    let fd;
    let part;
    let dest;
    let stored = false;
    try {
      try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); } catch { return fail(`Cannot read ${file}.`); }
      const fst = fs.fstatSync(fd);
      const { size } = fst;
      if (!fst.isFile()) return fail(`${file} is not a regular file.`);
      if (!size) return fail(`${file} is empty.`);
      const { type, error } = headOf(fd);
      if (error) return fail(error);
      if (size > LIMITS[type.kind]) return fail(`${file} is too big: ${type.kind}s can be at most ${mbOf(LIMITS[type.kind])}.`);
      const full = () => (store.mediaCount(run.id) >= MAX_FILES_PER_RUN
        ? `This run already holds ${MAX_FILES_PER_RUN} files: at most ${MAX_FILES_PER_RUN} per run.`
        : store.mediaBytes(run.id) + size > LIMITS.run && `This run already holds too much media: at most ${mbOf(LIMITS.run)} per run.`);
      if (full()) return fail(full());
      const agentId = callerOf({ run: runId, path: file, caption, ...(stage != null ? { stage } : {}) });
      const active = store.summary(run).active.map((a) => a.id).join('+');

      const id = crypto.randomBytes(16).toString('hex');
      const name = `${id}.${type.ext}`;
      const dir = dirOf(run.id);
      dest = path.join(dir, name);
      if (!inside(path.resolve(dest))) return fail('Cannot store the file for this run.');
      fs.mkdirSync(dir, { recursive: true });
      part = `${dest}.part`;
      await pipeline(fs.createReadStream(null, { fd, start: 0, end: size - 1, autoClose: false }), fs.createWriteStream(part, { flags: 'wx' }));
      if (fs.statSync(part).size !== size) return fail(`${file} changed while it was being copied; try again.`);
      if (full()) return fail(full()); // another attach may have landed meanwhile
      fs.renameSync(part, dest);
      part = null;
      stored = true;
      const row = { id, runId: run.id, kind: type.kind, mime: type.mime, file: name, bytes: size, caption: cap, agentId, stage: stage || active || run.stage };
      store.addMedia(row);
      stored = false; // the row now owns the file
      return { row };
    } catch {
      return fail(`Could not attach ${file}.`);
    } finally {
      if (part) fs.rmSync(part, { force: true });
      if (stored) fs.rmSync(dest, { force: true });
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  // The stored file of a media row, or null when it would fall outside the media folder.
  function filePath(row) {
    const p = path.resolve(dirOf(row.runId), row.file);
    return inside(p) ? p : null;
  }

  return { attach, filePath };
}
