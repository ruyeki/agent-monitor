// Shared helpers for the am-change-media holdouts. Not a test file.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export * from './holdout-helpers.js';

export const MiB = 1024 * 1024;
const pad = (head, total = 120) => Buffer.concat([head, Buffer.alloc(Math.max(0, total - head.length), 0x41)]);
const ascii = (s) => Buffer.from(s, 'latin1');
export const HEAD = {
  png: pad(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpeg: pad(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])),
  gif87: pad(ascii('GIF87a')),
  gif89: pad(ascii('GIF89a')),
  webp: pad(Buffer.concat([ascii('RIFF'), Buffer.from([0x70, 0, 0, 0]), ascii('WEBPVP8 ')])),
  webm: pad(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]), ascii('B÷\u0081\u0001Bò\u0081\u0004Bó\u0081\u0008B\u0082\u0084webm')])),
  mp4: (brand = 'isom') => pad(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), ascii('ftyp'), ascii(brand), Buffer.from([0, 0, 2, 0]), ascii('isomiso2')])),
};
export const EXT = { png: 'png', jpeg: 'jpg', gif87: 'gif', gif89: 'gif', webp: 'webp', webm: 'webm', mp4: 'mp4' };
export const KIND = { png: 'image', jpeg: 'image', gif87: 'image', gif89: 'image', webp: 'image', webm: 'video', mp4: 'video' };
export const MIME = { png: 'image/png', jpeg: 'image/jpeg', gif87: 'image/gif', gif89: 'image/gif', webp: 'image/webp', webm: 'video/webm', mp4: 'video/mp4' };

export const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'am-media-src-'));
export function put(dir, name, content) { const p = path.join(dir, name); fs.writeFileSync(p, content); return p; }
// A file with a real header and zero fill up to `size` bytes (sparse on most file systems).
export function big(dir, name, head, size) { const p = put(dir, name, head); fs.truncateSync(p, size); return p; }

// A GET that keeps the body as bytes.
export function getRaw(port, p, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });
}
export const mediaFiles = (home, run) => {
  const d = path.join(home, 'media', run);
  return fs.existsSync(d) ? fs.readdirSync(d) : [];
};
export const idFromText = (text) => /\b([a-f0-9]{32})\b/.exec(text)?.[1];
