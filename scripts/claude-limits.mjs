// Reads the Claude plan limits (5-hour session window and weekly window) the same way Claude Code's /usage does.
// Runs on YOUR machine: it uses the Claude Code sign-in from ~/.claude/.credentials.json. The token is only sent to
// api.anthropic.com and is never written anywhere. Only percentages and reset times are kept.
// Imported by claude-usage.mjs; run directly (node scripts/claude-limits.mjs) to refresh only the limits in docs/claude.json.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const CRED = join(homedir(), '.claude', '.credentials.json');

function ccVersion() {
  try { return execSync('claude --version', { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/)[0] || '2.1.0'; }
  catch { return '2.1.0'; }
}

// The OAuth access token lasts a few hours. When Claude Code is not used on this PC it is not renewed,
// so the API calls below fail with 401. Let Claude Code renew it itself: one tiny non-interactive call
// (Haiku, no tools, no saved session; about 4k tokens, under $0.001), only when the token has expired.
// Never reads the refresh token and never writes the credentials file itself.
const expiresAt = () => { try { return Number(JSON.parse(readFileSync(CRED, 'utf8'))?.claudeAiOauth?.expiresAt) || 0; } catch { return 0; } };
export function ensureFreshToken(force = false) {
  if (!existsSync(CRED)) return false;
  if (!force && expiresAt() > Date.now() + 5 * 60 * 1000) return true;
  try {
    execSync('claude -p ok --model haiku --max-turns 1 --tools "" --strict-mcp-config --no-session-persistence --system-prompt "Reply ok."',
      { timeout: 180000, stdio: 'ignore', windowsHide: true });
  } catch { /* checked below */ }
  const ok = expiresAt() > Date.now();
  if (!ok) console.log('claude token: expired and could not be renewed; open Claude Code once on this PC');
  else console.log('claude token: renewed by Claude Code');
  return ok;
}

const win = (w) => (w && typeof w === 'object' ? { pct: Math.round((Number(w.utilization) || 0) * 10) / 10, resetsAt: w.resets_at || null } : null);

export async function fetchLimits(retried = false) {
  if (!existsSync(CRED)) return null;
  ensureFreshToken();
  let token;
  try { token = JSON.parse(readFileSync(CRED, 'utf8'))?.claudeAiOauth?.accessToken; } catch { return null; }
  if (!token) return null;
  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': `claude-code/${ccVersion()}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 401 && !retried && ensureFreshToken(true)) return fetchLimits(true);
    if (!res.ok) { console.log(`limits: HTTP ${res.status}`); return null; }
    const d = await res.json();
    const out = { at: new Date().toISOString(), fiveHour: win(d.five_hour), sevenDay: win(d.seven_day) };
    // Date the Claude Code sign-in ends (refresh token expiry; fixed, not moved by renewals). After it, sign in once again.
    try { const r = Number(JSON.parse(readFileSync(CRED, 'utf8'))?.claudeAiOauth?.refreshTokenExpiresAt); if (r) out.loginExpiresAt = new Date(r).toISOString(); } catch { /* optional */ }
    if (d.seven_day_opus) out.sevenDayOpus = win(d.seven_day_opus);
    if (d.seven_day_sonnet) out.sevenDaySonnet = win(d.seven_day_sonnet);
    return out.fiveHour || out.sevenDay ? out : null;
  } catch (e) { console.log(`limits: ${e.message}`); return null; }
}


// API-equivalent spend (what Claude Code would have cost at API prices), from the optimaizr CLI on this PC.
// Returns null when optimaizr is missing or fails, so the caller keeps the last good reading.
export function fetchApi() {
  try {
    const raw = execSync('optimaizr --json', { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024, shell: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const i = raw.indexOf('{');
    if (i < 0) return null;
    const d = JSON.parse(raw.slice(i));
    const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.round(Number(v) * 100) / 100 : null);
    const spend = num(d.spendUsd ?? d.summary?.totalCost);
    if (spend === null) return null;
    const p = d.plan || {};
    const out = { at: new Date().toISOString(), spendUsd: spend, windowDays: Math.round(Number(d.window?.days ?? d.windowDays) || 30) };
    const pm = num(d.perMonthUsd ?? p.valueMonthlyUsd);
    if (pm !== null) out.perMonthUsd = pm;
    if (p.label || p.multiple) out.plan = { label: p.label || null, priceUsd: num(p.priceUsd), monthlyUsd: num(p.valueMonthlyUsd), multiple: num(p.multiple) };
    if (p.current && num(p.current.usd) !== null) out.session = { usd: num(p.current.usd), end: p.current.end || null };
    return out;
  } catch (e) { console.log(`api-equivalent: ${String(e.message).split('\n')[0]}`); return null; }
}

// run directly: patch only the limits into docs/claude.json
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const OUT = 'docs/claude.json';
  const limits = await fetchLimits();
  if (limits && existsSync(OUT)) {
    const cur = JSON.parse(readFileSync(OUT, 'utf8'));
    cur.limits = limits;
    const api = fetchApi();
    if (api) cur.api = api;
    writeFileSync(OUT, JSON.stringify(cur));
    console.log({ limits });
  } else console.log('limits: nothing written');
}
