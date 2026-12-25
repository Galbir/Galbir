// Token usage of Claude Code Projects (cloud threads), the numbers shown in Project settings > Usage.
// Reads GET https://api.anthropic.com/v1/code/channels/<chan_id>/usage with the OAuth token from
// ~/.claude/.credentials.json. The token is only read and never written anywhere.
// Run: node scripts/claude-projects.mjs  -> patches `projectsUsage` and `projectsPrompts` into docs/claude.json.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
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
  for (const p of list) {
    try {
      const u = (await get(`${API}/${encodeURIComponent(p.id)}/usage`, h)).totals || {};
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

// Returns { 'YYYY-MM-DD': count } for today and yesterday; throws on failure.
export async function fetchProjectsPrompts() {
  ensureFreshToken();
  const h = timelineHeaders();
  const today = day(Date.now()), yesterday = day(Date.now() - 864e5);
  const counts = { [yesterday]: 0, [today]: 0 };
  const human = (m) => !!m.author_account_id;
  const bump = (m) => { const d = day(m.created_at); if (d in counts && human(m)) counts[d]++; };
  const chans = (await get(`${API}?scope=joined&include_archived=true&limit=200`, h)).data || [];
  for (const c of chans) {
    const last = c.last_activity_at || c.last_message_at || c.updated_at;
    if (last && day(last) < yesterday) continue; // nothing new since before yesterday
    const base = `${API}/${encodeURIComponent(c.id)}`;
    const msgs = [];
    let cursor = '';
    for (let page = 0; page < 5; page++) {
      const j = await get(`${base}/timeline?limit=200&newest_first=true&omit_display_fields=true${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`, h);
      const data = j.data || [];
      msgs.push(...data);
      if (!j.next_cursor || !data.length || day(data.at(-1).created_at) < yesterday) break;
      cursor = j.next_cursor;
    }
    msgs.forEach(bump);
    // thread replies are not in the timeline; read threads with replies started in the last 7 days
    for (const r of msgs.filter((m) => Number(m.reply_count) > 0 && Date.now() - Date.parse(m.created_at) < 7 * 864e5)) {
      const t = await get(`${base}/threads/${encodeURIComponent(r.id)}?limit=200`, h);
      (t.data || []).filter((m) => m.id !== r.id).forEach(bump);
    }
  }
  return counts;
}

// Merge fresh counts into the stored ones: keep 30 days, never lower a stored value.
export function mergeProjectsPrompts(prev = {}, fresh = {}) {
  const out = { ...prev };
  for (const [d, v] of Object.entries(fresh)) out[d] = Math.max(Number(out[d]) || 0, Number(v) || 0);
  const oldest = day(Date.now() - 29 * 864e5);
  return Object.fromEntries(Object.entries(out).filter(([d]) => d >= oldest).sort(([a], [b]) => a.localeCompare(b)));
}

// run directly: patch projectsUsage into docs/claude.json, keeping the last good value per project
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const OUT = 'docs/claude.json';
  try {
    const fresh = await fetchProjectsUsage();
    const cur = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {};
    cur.projectsUsage = { ...(cur.projectsUsage || {}), ...fresh };
    try {
      cur.projectsPrompts = mergeProjectsPrompts(cur.projectsPrompts, await fetchProjectsPrompts());
      cur.projectsPromptsAt = new Date().toISOString();
    } catch (e) { console.log(`projects prompts: ${e.message}; kept previous counts`); }
    writeFileSync(OUT, JSON.stringify(cur));
    console.log({ projects: Object.keys(cur.projectsUsage).length, projectsPrompts: cur.projectsPrompts, projectsPromptsAt: cur.projectsPromptsAt });
  } catch (e) { console.log(`projects: ${e.message}; nothing written`); }
}
