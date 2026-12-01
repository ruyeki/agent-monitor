// Verifier stub for `claude` (busy-accounts holdouts). Never talks to Anthropic. Config: env BZ_STUB JSON
// {delayMs, per: {<accountUuid>: {pct, reset, rotate, delete, exit}}}; log: env BZ_LOG, one JSON line per start and end.
import fs from 'node:fs';
import path from 'node:path';

const cfg = JSON.parse(process.env.BZ_STUB || '{}');
const dir = process.env.CLAUDE_CONFIG_DIR;
const file = dir ? path.join(dir, '.credentials.json') : null;
let seen = null;
try { seen = JSON.parse(fs.readFileSync(file, 'utf8')).claudeAiOauth ?? null; } catch { /* none */ }
let stdin = '';
process.stdin.setEncoding('utf8');
for await (const c of process.stdin) stdin += c;
const mine = cfg.per?.[seen?.accountUuid] ?? {};
const start = Date.now();
const log = (type) => process.env.BZ_LOG && fs.appendFileSync(process.env.BZ_LOG, `${JSON.stringify({ type, uuid: seen?.accountUuid ?? null, configDir: dir ?? null, seen, argv: process.argv.slice(2), start, end: Date.now() })}\n`);
log('start');
if (cfg.delayMs) await new Promise((r) => setTimeout(r, cfg.delayMs));
if (mine.pct != null) {
  const reset = mine.reset;
  const info = { status: 'allowed', rateLimitType: 'five_hour', resetsAt: reset, unifiedWindows: { ...(mine.only7 ? {} : { five_hour: { utilization: mine.pct / 100, resetsAt: reset } }), seven_day: { utilization: 0.1, resetsAt: reset + 200000 } } };
  process.stdout.write(`${JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info, session_id: 's' })}\n`);
}
if (mine.delete && file) fs.rmSync(file, { force: true });
if (mine.rotate && file && seen) {
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { ...seen, accessToken: `${seen.accessToken}-rot`, refreshToken: `${seen.refreshToken}-rot`, expiresAt: Date.now() + 8 * 3600_000 } }));
}
process.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK' })}\n`);
log('end');
process.exitCode = mine.exit ?? 0;
