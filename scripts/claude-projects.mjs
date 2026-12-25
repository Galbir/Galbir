// Token usage of Claude Code Projects (cloud threads), the numbers shown in Project settings > Usage.
// Reads GET https://api.anthropic.com/v1/code/channels/<chan_id>/usage with the OAuth token from
// ~/.claude/.credentials.json. The token is only read and never written anywhere.
// Run: node scripts/claude-projects.mjs  -> patches `projectsUsage` into docs/claude.json.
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

// run directly: patch projectsUsage into docs/claude.json, keeping the last good value per project
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const OUT = 'docs/claude.json';
  try {
    const fresh = await fetchProjectsUsage();
    const cur = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {};
    cur.projectsUsage = { ...(cur.projectsUsage || {}), ...fresh };
    writeFileSync(OUT, JSON.stringify(cur));
    console.log(cur.projectsUsage);
  } catch (e) { console.log(`projects: ${e.message}; nothing written`); }
}
