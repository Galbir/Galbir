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

const win = (w) => (w && typeof w === 'object' ? { pct: Math.round((Number(w.utilization) || 0) * 10) / 10, resetsAt: w.resets_at || null } : null);

export async function fetchLimits() {
  if (!existsSync(CRED)) return null;
  let token;
  try { token = JSON.parse(readFileSync(CRED, 'utf8'))?.claudeAiOauth?.accessToken; } catch { return null; }
  if (!token) return null;
  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': `claude-code/${ccVersion()}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) { console.log(`limits: HTTP ${res.status}`); return null; }
    const d = await res.json();
    const out = { at: new Date().toISOString(), fiveHour: win(d.five_hour), sevenDay: win(d.seven_day) };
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
