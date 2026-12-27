// Token usage of Claude Code Projects (cloud threads), the numbers shown in Project settings > Usage.
// Reads GET https://api.anthropic.com/v1/code/channels/<chan_id>/usage with the OAuth token from
// ~/.claude/.credentials.json. The token is only read and never written anywhere.
// Run: node scripts/claude-projects.mjs  -> patches `projectsUsage`, `projectsTokens` and `projectsPrompts` into docs/claude.json.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { ensureFreshToken } from './claude-limits.mjs';

// Leave empty to include every project you have joined; or list ids to pin the set.
const projects = [
  // { id: 'chan_014JWW2FHzXrYp5G579aryQs', name: 'Phone widget' },
];

const CRED = join(homedir(), '.claude', '.credentials.json');
const API = 'https://api.anthropic.com/v1/code/channels';
const n = (v) => Number(v) || 0;

function headers() {
  const token = JSON.parse(readFileSync(CRED, 'utf8'))?.claudeAiOauth?.accessToken;
  if (!token) throw new Error('no OAuth token');
  return { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'anthropic-version': '2023-06-01', Accept: 'application/json' };
}

async function get(url, h) {
  const res = await fetch(url, { headers: h, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Per-session totals seen by the last fetchProjectsUsage() call, for accrueProjectsTokens().
let sessionTotals = {};

export async function fetchProjectsUsage(retried = false) {
  ensureFreshToken();
  const h = headers();
  let list = projects;
  if (!list.length) {
    let j;
    try { j = await get(`${API}?scope=joined&include_archived=true&limit=200`, h); }
    catch (e) { if (!retried && /HTTP 401/.test(e.message) && ensureFreshToken(true)) return fetchProjectsUsage(true); throw e; }
    list = (j.data || []).map((c) => ({ id: c.id, name: c.name, icon: c.icon || null, color: c.color || null, lastActive: c.last_activity_at || c.last_message_at || c.updated_at || null }));
  }
  const at = new Date().toISOString();
  const out = {};
  sessionTotals = {};
  for (const p of list) {
    try {
      const j = await get(`${API}/${encodeURIComponent(p.id)}/usage?top_limit=50`, h);
      const u = j.totals || {};
      const sess = j.breakdown?.sessions?.length ? j.breakdown.sessions : [...(j.top_sessions || []), ...(j.channel_session ? [j.channel_session] : [])];
      for (const x of sess) if (x?.session_id) sessionTotals[`${p.id}:${x.session_id}`] = n(x.usage?.total_tokens);
      out[p.id] = {
        name: p.name, icon: p.icon || null, color: p.color || null, lastActive: p.lastActive || null, at,
        input: n(u.input_tokens), output: n(u.output_tokens),
        cacheWrite: n(u.cache_write_tokens), cacheRead: n(u.cache_read_tokens),
        total: n(u.total_tokens), costUsd: Math.round(n(u.cost_usd) * 100) / 100,
      };
    } catch (e) { console.log(`projects: ${p.name || p.id}: ${e.message}`); }
  }
  return out;
}

// ---- Prompts per day: how many messages you (a person, not Claude) wrote in Projects each day ----
// Reads the same timeline the desktop app shows (GET .../channels/<id>/timeline) and, for threads with
// replies, GET .../channels/<id>/threads/<root_id>. Only integer counts are kept: no text, ids or names,
// because docs/claude.json is public. Days are Europe/Bucharest days.
const day = (ts) => new Date(ts).toLocaleDateString('sv-SE', { timeZone: 'Europe/Bucharest' });

function timelineHeaders() {
  const o = JSON.parse(readFileSync(CRED, 'utf8'))?.claudeAiOauth || {};
  if (!o.accessToken) throw new Error('no OAuth token');
  return {
    Authorization: `Bearer ${o.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20,ccr-byoc-2025-07-29',
    'anthropic-version': '2023-06-01', 'anthropic-client-feature': 'ccr', 'x-organization-uuid': o.organizationUuid || '', Accept: 'application/json',
  };
}

// Returns { 'YYYY-MM-DD': count } for the last `days` days (the sync uses 2: today and yesterday);
// throws on failure. After the call, promptsReachedSince is the earliest day counted completely.
export let promptsReachedSince = null;
export async function fetchProjectsPrompts(days = 2) {
  ensureFreshToken();
  const h = timelineHeaders();
  const yesterday = day(Date.now() - (days - 1) * 864e5); // earliest day counted
  const counts = {};
  for (let i = days - 1; i >= 0; i--) counts[day(Date.now() - i * 864e5)] = 0;
  let reached = yesterday;
  const maxPages = days > 2 ? 50 : 5;
  const human = (m) => !!m.author_account_id;
  const bump = (m) => { const d = day(m.created_at); if (d in counts && human(m)) counts[d]++; };
  const chans = (await get(`${API}?scope=joined&include_archived=true&limit=200`, h)).data || [];
  for (const c of chans) {
    const last = c.last_activity_at || c.last_message_at || c.updated_at;
    if (last && day(last) < yesterday) continue; // nothing new in the window
    const base = `${API}/${encodeURIComponent(c.id)}`;
    const msgs = [];
    let cursor = '';
    for (let page = 0; page < maxPages; page++) {
      const j = await get(`${base}/timeline?limit=200&newest_first=true&omit_display_fields=true${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`, h);
      const data = j.data || [];
      msgs.push(...data);
      if (!j.next_cursor || !data.length || day(data.at(-1).created_at) < yesterday) break;
      if (page === maxPages - 1) { const d = day(Date.parse(data.at(-1).created_at) + 864e5); if (d > reached) reached = d; } // ran out of pages
      cursor = j.next_cursor;
    }
    msgs.forEach(bump);
    // thread replies are not in the timeline; read threads with replies started in the last 7 days
    for (const r of msgs.filter((m) => Number(m.reply_count) > 0 && Date.now() - Date.parse(m.created_at) < (days + 7) * 864e5)) {
      const t = await get(`${base}/threads/${encodeURIComponent(r.id)}?limit=200`, h);
      (t.data || []).filter((m) => m.id !== r.id).forEach(bump);
    }
  }
  promptsReachedSince = reached;
  return counts;
}

// Earliest day a 30-day series covers completely: the stored value, but never before the oldest kept day.
export function sinceOf(series = {}, stored = null) {
  const first = Object.keys(series).sort()[0] || null;
  if (!stored) return first;
  return first && first > stored ? first : stored;
}

// Merge fresh counts into the stored ones: keep 30 days, never lower a stored value.
export function mergeProjectsPrompts(prev = {}, fresh = {}) {
  const out = { ...prev };
  for (const [d, v] of Object.entries(fresh)) out[d] = Math.max(Number(out[d]) || 0, Number(v) || 0);
  const oldest = day(Date.now() - 29 * 864e5);
  return Object.fromEntries(Object.entries(out).filter(([d]) => d >= oldest).sort(([a], [b]) => a.localeCompare(b)));
}

// ---- Tokens per day in Projects ----
// A project's total is the sum over the sessions it still has; when a thread's session goes away its
// tokens drop out of the total, so "total now - total this morning" undercounts (even goes negative).
// Instead each sync adds, per session, how much it grew since the last sync (a new session counts in
// full). Session ids stay in a local state file (.cache/, not committed); docs/claude.json gets only
// integers per day: projectsTokens { 'YYYY-MM-DD': tokens }, Europe/Bucharest days, 30 days kept.
const STATE = '.cache/projects-sessions.json';
export function accrueProjectsTokens(prev = {}) {
  const now = sessionTotals;
  if (!Object.keys(now).length) throw new Error('no session totals (usage fetch failed)');
  let state = null;
  try { state = JSON.parse(readFileSync(STATE, 'utf8')); } catch { /* first run */ }
  const seen = state?.seen || {};
  let delta = 0;
  if (state) for (const [k, t] of Object.entries(now)) delta += Math.max(0, t - (seen[k]?.t ?? 0));
  const at = Date.now();
  for (const [k, t] of Object.entries(now)) seen[k] = { t: Math.max(t, seen[k]?.t ?? 0), at };
  for (const [k, v] of Object.entries(seen)) if (at - v.at > 30 * 864e5) delete seen[k];
  mkdirSync('.cache', { recursive: true });
  writeFileSync(STATE, JSON.stringify({ seen }));
  const today = day(at);
  const out = { ...prev, [today]: (Number(prev[today]) || 0) + delta };
  const oldest = day(at - 29 * 864e5);
  return Object.fromEntries(Object.entries(out).filter(([d]) => d >= oldest).sort(([a], [b]) => a.localeCompare(b)));
}

// run directly: patch projectsUsage into docs/claude.json, keeping the last good value per project
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const OUT = 'docs/claude.json';
  try {
    const fresh = await fetchProjectsUsage();
    const cur = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {};
    cur.projectsUsage = { ...(cur.projectsUsage || {}), ...fresh };
    try { cur.projectsTokens = accrueProjectsTokens(cur.projectsTokens); cur.projectsTokensAt = new Date().toISOString(); cur.projectsTokensSince = sinceOf(cur.projectsTokens, cur.projectsTokensSince); }
    catch (e) { console.log(`projects tokens: ${e.message}; kept previous counts`); }
    try {
      cur.projectsPrompts = mergeProjectsPrompts(cur.projectsPrompts, await fetchProjectsPrompts());
      cur.projectsPromptsAt = new Date().toISOString();
      cur.projectsPromptsSince = sinceOf(cur.projectsPrompts, cur.projectsPromptsSince);
    } catch (e) { console.log(`projects prompts: ${e.message}; kept previous counts`); }
    writeFileSync(OUT, JSON.stringify(cur));
    console.log({ projects: Object.keys(cur.projectsUsage).length, projectsTokens: cur.projectsTokens, projectsPrompts: cur.projectsPrompts, projectsPromptsAt: cur.projectsPromptsAt });
  } catch (e) { console.log(`projects: ${e.message}; nothing written`); }
}
