// nova-hub worker — single-file fetch router, no framework.
// Public API (frontend) + internal API (CI runner) + OAuth callback.

import { pushDeliveryToUser } from './fcm.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function now() {
  return Date.now();
}

function detectPlatform(url = '') {
  const u = url.toLowerCase();
  if (u.includes('youtube.com') || u.includes('youtu.be')) return 'youtube';
  if (u.includes('facebook.com') || u.includes('fb.watch') || u.includes('fb.com')) return 'facebook';
  if (u.includes('tiktok.com')) return 'tiktok';
  if (u.includes('instagram.com')) return 'instagram';
  if (u.includes('bilibili.com') || u.includes('b23.tv')) return 'bilibili';
  if (u.includes('douyin.com')) return 'douyin';
  if (u.includes('twitter.com') || u.includes('x.com')) return 'twitter';
  return 'unknown';
}

function parseCookies(header = '') {
  const out = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  });
  return out;
}

function corsHeaders(origin, env) {
  const allowed = env.ALLOWED_ORIGIN || '';
  const ok = origin && (allowed === '*' || origin === allowed || origin.endsWith('.pages.dev'));
  return {
    'access-control-allow-origin': ok ? origin : (allowed && allowed !== '*' ? allowed : '*'),
    'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization,x-token',
    'access-control-max-age': '86400',
  };
}

async function readBody(req) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

// --- DB helpers -------------------------------------------------------------

async function listTasks(db, user) {
  const res = user
    ? await db
        .prepare('SELECT * FROM tasks WHERE (? = 1 OR user_id = ?) ORDER BY id DESC')
        .bind(user.is_admin ? 1 : 0, user.id)
        .all()
    : await db.prepare('SELECT * FROM tasks ORDER BY id DESC').all();
  const tasks = res.results || [];
  // Per-task counters (total / uploaded / failed / live) for monitor cards.
  try {
    const scope = user ? ' AND (? = 1 OR user_id = ?)' : '';
    const vals = user ? [user.is_admin ? 1 : 0, user.id] : [];
    const sres = await db
      .prepare(
        `SELECT task_id, COUNT(*) AS total,
                SUM(CASE WHEN status = 'uploaded' THEN 1 ELSE 0 END) AS uploaded,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
                SUM(CASE WHEN status IN ('detected','downloading','analyzing','voiceover','editing','metadata','uploading') THEN 1 ELSE 0 END) AS live,
                SUM(CASE WHEN status = 'failed' AND retry_count < 3 THEN 1 ELSE 0 END) AS retryable,
                MAX(updated_at) AS last_activity
         FROM videos WHERE 1=1${scope} GROUP BY task_id`
      )
      .bind(...vals)
      .all();
    const map = {};
    (sres.results || []).forEach((r) => { map[r.task_id] = r; });
    tasks.forEach((t) => {
      const s = map[t.id];
      t.stats = s
        ? { total: +s.total || 0, uploaded: +s.uploaded || 0, failed: +s.failed || 0, cancelled: +s.cancelled || 0, live: +s.live || 0, retryable: +s.retryable || 0, last_activity: s.last_activity || null }
        : { total: 0, uploaded: 0, failed: 0, cancelled: 0, live: 0, retryable: 0, last_activity: null };
    });
  } catch { /* stats are best-effort */ }
  return tasks;
}

async function getTask(db, id) {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first();
}

// Dest entries ("youtube:4", "tiktok", ...) must reference the caller's own
// login/account — otherwise any user could upload via another user's connected
// channel/cookies. Admin (owner) may target anything. Returns error string or null.
const DEST_PLATFORMS = new Set(['youtube', 'tiktok', 'instagram', 'facebook']);

async function assertDestOwned(db, user, destRaw) {
  if (!destRaw || (user && user.is_admin)) return null;
  const list = Array.isArray(destRaw) ? destRaw : String(destRaw).split(',');
  for (const raw of list) {
    const entry = String(raw).trim();
    if (!entry) continue;
    const [platRaw, idRaw] = entry.includes(':') ? entry.split(':', 2) : [entry, null];
    const plat = (platRaw || '').toLowerCase().trim();
    if (!DEST_PLATFORMS.has(plat)) return `unknown destination "${plat}"`;
    if (!idRaw) continue;
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) return `invalid destination id in "${entry}"`;
    if (!user) return 'unauthorized';
    if (plat === 'youtube') {
      const l = await db.prepare('SELECT id, user_id FROM logins WHERE id = ? AND provider = ?').bind(id, 'youtube').first();
      if (!l) return `YouTube login ${id} not found`;
      if (l.user_id !== user.id) return `YouTube login ${id} does not belong to you`;
    } else {
      const a = await db.prepare('SELECT id, platform, user_id FROM accounts WHERE id = ?').bind(id).first();
      if (!a) return `account ${id} not found`;
      if (a.platform !== plat) return `account ${id} is not a ${plat} account`;
      if (a.user_id !== user.id) return `account ${id} does not belong to you`;
    }
  }
  return null;
}

async function assertLoginOwned(db, user, loginId) {
  if (!loginId || (user && user.is_admin)) return null;
  const id = Number(loginId);
  if (!Number.isInteger(id) || id <= 0) return 'invalid login_id';
  if (!user) return 'unauthorized';
  const l = await db.prepare('SELECT id, user_id FROM logins WHERE id = ?').bind(id).first();
  if (!l) return `login ${id} not found`;
  if (l.user_id !== user.id) return `login ${id} does not belong to you`;
  return null;
}

let voiceColReady = false;
async function ensureVoiceColumn(db) {
  if (voiceColReady) return;
  try {
    await db.prepare('ALTER TABLE tasks ADD COLUMN voice TEXT').run();
  } catch (e) {
    if (!/duplicate column|already exists/i.test(String(e?.message || e))) return;
  }
  voiceColReady = true;
}

function normalizeSourceUrl(url) {
  const u = (url || '').trim();
  const low = u.toLowerCase();
  if (!low || (!low.includes('youtube.com') && !low.includes('youtu.be'))) return u;
  if (low.includes('youtu.be') || low.includes('/watch') || low.includes('list=') || low.includes('/playlist')) return u;
  if (/\/(videos|shorts|streams|playlists|featured)\/?(?:[?#]|$)/i.test(low)) return u;
  return u.split('?')[0].split('#')[0].replace(/\/+$/, '') + '/videos';
}

const API_SERVICES = {
  fastsaver:  { label: 'FastSaver download',    kind: 'key',     env: 'FASTSAVER_API_KEY',  list: 'FASTSAVER_API_KEYS',  prefix: /^fs_sk_/ },
  ytapi:      { label: 'ytapi download server', kind: 'key',     env: 'YT_API_KEY',         list: 'YT_API_KEYS',         prefix: /^\S{8,}$/ },
  nvidia:     { label: 'NVIDIA NIM',            kind: 'key',     env: 'NVIDIA_API_KEY',     list: 'NVIDIA_API_KEYS',     prefix: /^nvapi-/ },
  gemini:     { label: 'Google Gemini',         kind: 'key',     env: 'GEMINI_API_KEY',     list: 'GEMINI_API_KEYS',     prefix: /^\S{16,}$/ },
  openrouter: { label: 'OpenRouter',            kind: 'key',     env: 'OPENROUTER_API_KEY', list: 'OPENROUTER_API_KEYS', prefix: /^sk-or-/ },
  cloudflare: { label: 'Cloudflare API token',  kind: 'key',     prefix: /^[A-Za-z0-9_-]{30,}$/ },
  github:     { label: 'GitHub token',          kind: 'key',     prefix: /^(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})$/ },
  render:     { label: 'Render API key',        kind: 'key',     prefix: /^rnd_[A-Za-z0-9]+$/ },
  youtube:    { label: 'YouTube cookies',       kind: 'cookies' },
};

const PROBES = {
  github: { url: 'https://api.github.com/user', auth: 'bearer' },
  cloudflare: { url: 'https://api.cloudflare.com/client/v4/user/tokens/verify', auth: 'bearer' },
  render: { url: 'https://api.render.com/v1/owners?limit=1', auth: 'bearer' },
  nvidia: { url: 'https://integrate.api.nvidia.com/v1/models', auth: 'bearer' },
  openrouter: { url: 'https://openrouter.ai/api/v1/key', auth: 'bearer' },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/models', auth: 'query' },
};

const SETTING_SPECS = {
  download_provider: { type: 'enum', values: ['fastsaver', 'ytdlp'] },
  analyze_provider:  { type: 'enum', values: ['auto', 'nvidia', 'gemini', 'openrouter'] },
  video_quality:     { type: 'int', min: 360, max: 2160 },
  poll_min:          { type: 'int', min: 5, max: 300 },
  poll_max:          { type: 'int', min: 5, max: 600 },
  max_secs:          { type: 'int', min: 10, max: 600 },
  yt_cookies:        { type: 'text', max: 200000, secret: true },
};

const PUBLIC_SETTINGS = ['download_provider', 'analyze_provider', 'video_quality', 'poll_min', 'poll_max', 'max_secs'];

let appTablesReady = false;
async function ensureAppTables(db) {
  if (appTablesReady) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS api_keys (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         user_id INTEGER NOT NULL,
         service TEXT NOT NULL,
         label TEXT,
         value TEXT NOT NULL,
         priority INTEGER NOT NULL DEFAULT 0,
         enabled INTEGER NOT NULL DEFAULT 1,
         status TEXT,
         last_error TEXT,
         last_used INTEGER,
         used_count INTEGER NOT NULL DEFAULT 0,
         checked_at INTEGER,
         meta TEXT,
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       )`
    )
    .run();
  for (const ddl of ['ALTER TABLE api_keys ADD COLUMN checked_at INTEGER', 'ALTER TABLE api_keys ADD COLUMN meta TEXT']) {
    try {
      await db.prepare(ddl).run();
    } catch (e) {
      if (!/duplicate column|already exists/i.test(String(e?.message || e))) throw e;
    }
  }
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS settings (
         user_id INTEGER NOT NULL,
         key TEXT NOT NULL,
         value TEXT,
         updated_at INTEGER NOT NULL,
         PRIMARY KEY (user_id, key)
       )`
    )
    .run();
  await db
    .prepare('CREATE INDEX IF NOT EXISTS idx_api_keys_scope ON api_keys(user_id, service, priority)')
    .run();

  // Per-task delivery rules: app ko bhejna hai ya nahi, raw/edited/both,
  // aur social upload karna hai ya sirf download karke app ko dena hai.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS task_delivery_rules (
         task_id INTEGER PRIMARY KEY,
         user_id INTEGER NOT NULL DEFAULT 0,
         send_to_app INTEGER NOT NULL DEFAULT 1,
         app_file TEXT NOT NULL DEFAULT 'edited',
         upload_social INTEGER NOT NULL DEFAULT 1,
         updated_at INTEGER NOT NULL
       )`
    )
    .run();
  appTablesReady = true;
}

function maskKey(v) {
  const s = String(v || '');
  if (s.length <= 10) return '••••';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function cleanKeyValue(v, kind = 'key') {
  const s = String(v || '').trim();
  if (kind === 'cookies') return s;
  return s.replace(/^Bearer\s+/i, '').replace(/\s+/g, '');
}

function validateKey(service, value) {
  const spec = API_SERVICES[service];
  if (!spec) return `unknown service '${service}'`;
  if (!value) return 'value required';
  if (spec.kind === 'cookies') {
    if (value.length < 20) return 'cookies look too short';
    if (!cookieStats(value).count) return 'not a recognised cookies file (Netscape or JSON)';
    return null;
  }
  if (value.length < 8) return 'value too short';
  if (!spec.prefix || !spec.prefix.test(value)) return `value does not look like a ${spec.label} key`;
  return null;
}

function cookieStats(raw) {
  const text = String(raw || '');
  const empty = { count: 0, expires_at: null, expired: false, session: false };
  if (!text) return empty;

  let items = null;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) items = parsed;
    else if (parsed && Array.isArray(parsed.cookies)) items = parsed.cookies;
  } catch {
    items = null;
  }

  let count = 0;
  let exp = null;
  const bump = (v) => {
    if (typeof v === 'string') v = Date.parse(v) / 1000;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      exp = exp === null ? v : Math.min(exp, v);
    }
  };

  if (items) {
    for (const c of items) {
      if (!c || typeof c !== 'object') continue;
      count++;
      bump(c.expirationDate ?? c.expires ?? c.expiry);
    }
  } else {
    for (const line of text.split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const parts = line.split('\t');
      if (parts.length < 7) continue;
      count++;
      bump(Number(parts[4]));
    }
  }

  const nowSec = Math.floor(Date.now() / 1000);
  return {
    count,
    expires_at: exp ? exp * 1000 : null,
    expired: !!(exp && exp < nowSec),
    session: !exp && count > 0,
  };
}

async function probeKey(service, value) {
  const cfg = PROBES[service];
  if (!cfg) return null;
  const headers = { 'user-agent': 'nova-hub', accept: 'application/json' };
  let url = cfg.url;
  if (cfg.auth === 'bearer') headers.authorization = `Bearer ${value}`;
  else url += `?key=${encodeURIComponent(value)}`;
  try {
    const res = await fetch(url, { headers });
    const text = await res.text().catch(() => '');
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    const meta = {};
    if (service === 'github') {
      meta.rate_limit = res.headers.get('x-ratelimit-limit');
      meta.rate_remaining = res.headers.get('x-ratelimit-remaining');
      meta.rate_reset = res.headers.get('x-ratelimit-reset');
      if (data?.login) meta.account = data.login;
    }
    if (service === 'openrouter' && data?.data) {
      meta.limit = data.data.limit ?? null;
      meta.usage = data.data.usage ?? null;
      meta.limit_remaining = data.data.limit_remaining ?? null;
      meta.label = data.data.label || null;
    }
    if (service === 'nvidia' && Array.isArray(data?.data)) meta.models = data.data.length;
    if (service === 'gemini' && Array.isArray(data?.models)) meta.models = data.models.length;
    if (service === 'cloudflare' && data) meta.verified = !!data.success;
    if (service === 'render' && Array.isArray(data)) meta.owners = data.length;

    const ok = res.ok && (!data || data.success !== false);
    let error = null;
    if (!ok) {
      error = data?.error?.message || data?.errors?.[0]?.message || data?.message || `HTTP ${res.status}`;
    }
    return { ok, status: res.status, error: String(error || ''), meta };
  } catch (e) {
    return { ok: false, status: 0, error: String(e.message || e), meta: {} };
  }
}

async function listApiKeys(db, user) {
  await ensureAppTables(db);
  const res = await db
    .prepare(
      `SELECT id, service, label, priority, enabled, status, last_error,
              last_used, used_count, checked_at, meta, created_at, updated_at, value
         FROM api_keys WHERE user_id = ? ORDER BY service, priority, id`
    )
    .bind(user.id)
    .all();
  return (res.results || []).map((r) => {
    const spec = API_SERVICES[r.service] || {};
    const isCookies = spec.kind === 'cookies';
    let meta = null;
    try {
      meta = r.meta ? JSON.parse(r.meta) : null;
    } catch {
      meta = null;
    }
    return {
      id: r.id,
      service: r.service,
      label: r.label || '',
      kind: spec.kind || 'key',
      priority: r.priority,
      enabled: !!r.enabled,
      status: r.status || '',
      last_error: r.last_error || '',
      last_used: r.last_used || null,
      used_count: r.used_count || 0,
      checked_at: r.checked_at || null,
      meta,
      created_at: r.created_at,
      updated_at: r.updated_at,
      hint: isCookies ? '' : maskKey(r.value),
      value_len: String(r.value || '').length,
      cookie_stats: isCookies ? cookieStats(r.value) : null,
    };
  });
}

async function createApiKey(db, user, body) {
  await ensureAppTables(db);
  const service = String(body.service || '').trim().toLowerCase();
  const value = cleanKeyValue(body.value, API_SERVICES[service]?.kind);
  const err = validateKey(service, value);
  if (err) return { error: err, status: 400 };
  const ts = now();
  let status = 'active';
  let lastError = null;
  let meta = null;
  if (API_SERVICES[service].kind === 'cookies') {
    const st = cookieStats(value);
    meta = JSON.stringify(st);
    if (st.expired) {
      status = 'expired';
      lastError = `cookies expired on ${new Date(st.expires_at).toISOString().slice(0, 10)}`;
    }
  }
  const res = await db
    .prepare(
      `INSERT INTO api_keys (user_id, service, label, value, priority, enabled,
                             status, last_error, meta, checked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      user.id,
      service,
      String(body.label || '').trim() || API_SERVICES[service].label,
      value,
      Number.isFinite(Number(body.priority)) ? Number(body.priority) : 0,
      body.enabled === false ? 0 : 1,
      status,
      lastError,
      meta,
      meta ? ts : null,
      ts,
      ts
    )
    .run();
  return { id: res.meta?.last_row_id };
}

async function patchApiKey(db, user, id, body) {
  await ensureAppTables(db);
  const row = await db
    .prepare('SELECT id, service FROM api_keys WHERE id = ? AND user_id = ?')
    .bind(id, user.id)
    .first();
  if (!row) return { error: 'not found', status: 404 };
  const fields = [];
  const vals = [];
  if ('label' in body) {
    fields.push('label = ?');
    vals.push(String(body.label || '').trim());
  }
  if ('priority' in body) {
    const p = Number(body.priority);
    fields.push('priority = ?');
    vals.push(Number.isFinite(p) ? p : 0);
  }
  if ('enabled' in body) {
    fields.push('enabled = ?');
    vals.push(body.enabled ? 1 : 0);
  }
  if ('value' in body && body.value !== null && String(body.value).trim() !== '') {
    const value = cleanKeyValue(body.value, API_SERVICES[row.service]?.kind);
    const err = validateKey(row.service, value);
    if (err) return { error: err, status: 400 };
    fields.push('value = ?');
    vals.push(value);
    if (API_SERVICES[row.service]?.kind === 'cookies') {
      const st = cookieStats(value);
      fields.push('status = ?', 'last_error = ?', 'meta = ?', 'checked_at = ?');
      vals.push(
        st.expired ? 'expired' : 'active',
        st.expired ? `cookies expired on ${new Date(st.expires_at).toISOString().slice(0, 10)}` : null,
        JSON.stringify(st),
        now()
      );
    } else {
      fields.push("status = 'active'", 'last_error = NULL');
    }
  }
  if ('test' in body) {
    fields.push('status = ?', 'last_error = ?');
    vals.push(body.test ? 'active' : 'invalid', body.test ? null : 'format check failed');
  }
  if (!fields.length) return { id };
  fields.push('updated_at = ?');
  vals.push(now(), id, user.id);
  await db
    .prepare(`UPDATE api_keys SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`)
    .bind(...vals)
    .run();
  return { id };
}

async function deleteApiKey(db, user, id) {
  await ensureAppTables(db);
  const res = await db.prepare('DELETE FROM api_keys WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  return res.meta?.changes > 0;
}

async function readSettings(db, user, { revealSecrets = false } = {}) {
  await ensureAppTables(db);
  const res = await db.prepare('SELECT key, value FROM settings WHERE user_id = ?').bind(user.id).all();
  const out = {};
  for (const r of res.results || []) {
    const spec = SETTING_SPECS[r.key];
    if (!spec) continue;
    if (spec.secret && !revealSecrets) {
      out[`${r.key}_set`] = !!r.value;
      out[`${r.key}_len`] = String(r.value || '').length;
    } else if (spec.type === 'int') {
      const n = Number(r.value);
      if (Number.isFinite(n)) out[r.key] = n;
    } else if (spec.type === 'enum') {
      if (spec.values.includes(r.value)) out[r.key] = r.value;
    } else {
      out[r.key] = r.value;
    }
  }
  return out;
}

async function writeSettings(db, user, body) {
  await ensureAppTables(db);
  const saved = [];
  for (const [key, raw] of Object.entries(body || {})) {
    const spec = SETTING_SPECS[key];
    if (!spec) return { error: `unknown setting '${key}'`, status: 400 };
    if (raw === null) {
      await db.prepare('DELETE FROM settings WHERE user_id = ? AND key = ?').bind(user.id, key).run();
      saved.push(key);
      continue;
    }
    let value = String(raw);
    if (spec.type === 'int') {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < spec.min || n > spec.max) {
        return { error: `${key} must be a whole number ${spec.min}-${spec.max}`, status: 400 };
      }
      value = String(n);
    } else if (spec.type === 'enum') {
      if (!spec.values.includes(value)) {
        return { error: `${key} must be one of: ${spec.values.join(', ')}`, status: 400 };
      }
    } else {
      if (value.length > spec.max) return { error: `${key} is too long`, status: 400 };
      if (spec.secret && !value.trim()) continue;
    }
    await db
      .prepare(
        `INSERT INTO settings (user_id, key, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .bind(user.id, key, value, now())
      .run();
    saved.push(key);
  }
  return { saved };
}

async function keysEnvFor(db, user) {
  await ensureAppTables(db);
  const res = await db
    .prepare(
      'SELECT service, value FROM api_keys WHERE user_id = ? AND enabled = 1 ORDER BY service, priority, id'
    )
    .bind(user.id)
    .all();
  const byService = {};
  for (const r of res.results || []) {
    const spec = API_SERVICES[r.service];
    if (!spec || !spec.env || !r.value) continue;
    (byService[r.service] = byService[r.service] || []).push(r.value);
  }
  const env = {};
  for (const [service, values] of Object.entries(byService)) {
    const spec = API_SERVICES[service];
    env[spec.env] = values[0];
    env[spec.list] = values.join(',');
  }
  const all = await readSettings(db, user, { revealSecrets: true });
  const settings = {};
  for (const k of PUBLIC_SETTINGS) if (k in all) settings[k] = all[k];
  return { env, settings };
}

async function adminOwner(db) {
  const adm = await db.prepare('SELECT id FROM users WHERE is_admin = 1 ORDER BY id LIMIT 1').first();
  return adm ? { id: adm.id } : null;
}

async function createTask(db, body) {
  const url = normalizeSourceUrl(body.source_url);
  if (!url) throw new Error('source_url required');
  const platform = body.platform || detectPlatform(url);
  const dest = body.dest_provider || 'youtube';
  const destPlatforms = body.dest_platforms ? (Array.isArray(body.dest_platforms) ? body.dest_platforms.join(',') : String(body.dest_platforms)) : null;
  const loginId = body.login_id || null;
  const userId = body.user_id || 0;
  const voice = body.voice || null;
  await ensureVoiceColumn(db);
  const res = await db
    .prepare(
      `INSERT INTO tasks (name, source_url, platform, dest_provider, dest_platforms, login_id, voice, user_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`
    )
    .bind(body.name || platform, url, platform, dest, destPlatforms, loginId, voice, userId, now())
    .run();
  return getTask(db, res.meta?.last_row_id);
}

async function patchTask(db, id, body) {
  const task = await getTask(db, id);
  if (!task) return null;
  if ('voice' in body) await ensureVoiceColumn(db);
  const fields = [];
  const vals = [];
  for (const k of ['name', 'status', 'dest_provider', 'login_id', 'baseline_key', 'last_seen_key', 'voice']) {
    if (k in body) {
      fields.push(`${k} = ?`);
      vals.push(body[k]);
    }
  }
  if ('source_url' in body) {
    const src = normalizeSourceUrl(body.source_url);
    fields.push('source_url = ?');
    vals.push(src);
    fields.push('platform = ?');
    vals.push(body.platform || detectPlatform(src));
    if (src !== task.source_url) {
      fields.push('baseline_key = ?', 'last_seen_key = ?', 'last_poll_at = ?');
      vals.push(null, null, null);
    }
  }
  if ('dest_platforms' in body) {
    fields.push('dest_platforms = ?');
    const dp = body.dest_platforms;
    vals.push(dp == null ? null : (Array.isArray(dp) ? dp.join(',') : String(dp)));
  }
  if (!fields.length) return task;
  vals.push(id);
  await db.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
  return getTask(db, id);
}

async function deleteTask(db, id) {
  await db.prepare('DELETE FROM videos WHERE task_id = ?').bind(id).run();
  const res = await db.prepare('DELETE FROM tasks WHERE id = ?').bind(id).run();
  return res.meta?.changes > 0;
}

async function listVideos(db, { status, limit = 100, user } = {}) {
  const scope = user ? ` AND (? = 1 OR v.user_id = ?)` : '';
  const scopeVals = user ? [user.is_admin ? 1 : 0, user.id] : [];
  if (status) {
    const res = await db
      .prepare(
        `SELECT v.*, t.name AS source_name, t.source_url AS source
         FROM videos v LEFT JOIN tasks t ON v.task_id = t.id
         WHERE v.status = ?${scope} ORDER BY v.id DESC LIMIT ?`
      )
      .bind(status, ...scopeVals, limit)
      .all();
    return res.results || [];
  }
  const res = await db
    .prepare(
      `SELECT v.*, t.name AS source_name, t.source_url AS source
       FROM videos v LEFT JOIN tasks t ON v.task_id = t.id
       WHERE 1=1${scope} ORDER BY v.id DESC LIMIT ?`
    )
    .bind(...scopeVals, limit)
    .all();
  return res.results || [];
}

async function getVideo(db, id) {
  return db.prepare('SELECT * FROM videos WHERE id = ?').bind(id).first();
}

async function addVideo(db, body) {
  const taskId = body.task_id;
  const key = body.video_key;
  const url = body.url;
  if (!taskId || !key || !url) throw new Error('task_id, video_key, url required');
  const existing = await db
    .prepare('SELECT * FROM videos WHERE task_id = ? AND video_key = ?')
    .bind(taskId, key)
    .first();
  if (existing) return { video: existing, created: false };
  // Inherit ownership from the task so video lists are per-user.
  let userId = body.user_id;
  if (userId == null) {
    const trow = await db.prepare('SELECT user_id FROM tasks WHERE id = ?').bind(taskId).first();
    userId = trow?.user_id || 0;
  }
  const t = now();
  const res = await db
    .prepare(
      `INSERT INTO videos (task_id, video_key, url, title, status, user_id, detected_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'detected', ?, ?, ?, ?)`
    )
    .bind(taskId, key, url, body.title || null, userId, t, t, t)
    .run();
  return { video: await getVideo(db, res.meta?.last_row_id), created: true };
}

const VIDEO_FIELDS = [
  'status', 'error', 'meta', 'upload_ref', 'file_path', 'processed_path', 'attempts', 'duration', 'title',
  'retry_count', 'detected_at', 'downloaded_at', 'edited_at', 'uploaded_at', 'failed_at', 'cancelled_at',
];

// Statuses that mean the video is still being worked on.
const LIVE_STATUSES = ['detected', 'downloading', 'analyzing', 'voiceover', 'editing', 'metadata', 'uploading'];
const TERMINAL_STATUSES = ['uploaded', 'failed', 'cancelled'];
// Which stage-timestamp column each settled status implies.
const STATUS_STAMP = {
  uploaded: 'uploaded_at',
  failed: 'failed_at',
  cancelled: 'cancelled_at',
};
// Statuses that imply the download has finished (download completed before these).
const DOWNLOADED_BY = ['editing', 'analyzing', 'voiceover', 'metadata', 'uploading', 'uploaded'];
// Statuses that imply the edit/apply has finished. ('failed' excluded: it can
// happen at any stage — prior transitions already stamped these.)
const EDITED_BY = ['metadata', 'uploading', 'uploaded'];

async function patchVideo(db, id, body) {
  const video = await getVideo(db, id);
  if (!video) throw new Error('video not found');
  // Cancelled is sticky: a still-running pipeline can't un-cancel it.
  if (video.status === 'cancelled' && body.status && body.status !== 'cancelled') {
    delete body.status;
  }
  const fields = [];
  const vals = [];
  for (const k of VIDEO_FIELDS) {
    if (k in body) {
      fields.push(`${k} = ?`);
      vals.push(typeof body[k] === 'object' ? JSON.stringify(body[k]) : body[k]);
    }
  }
  // Auto stage timestamps on status transitions.
  const st = 'status' in body ? body.status : null;
  if (st) {
    const t = now();
    const stamp = (col) => {
      if (col in body || video[col]) return;
      fields.push(`${col} = ?`);
      vals.push(t);
    };
    if (DOWNLOADED_BY.includes(st)) stamp('downloaded_at');
    if (EDITED_BY.includes(st)) stamp('edited_at');
    if (STATUS_STAMP[st]) stamp(STATUS_STAMP[st]);
  }
  if (!fields.length) return video;
  fields.push('updated_at = ?');
  vals.push(now());
  vals.push(id);
  await db.prepare(`UPDATE videos SET ${fields.join(', ')} WHERE id = ?`).bind(...vals).run();
  return getVideo(db, id);
}

async function nextPendingVideo(db) {
  // Skip videos that already exhausted retries (dead/unavailable sources),
  // otherwise one broken video blocks the whole queue forever.
  const res = await db
    .prepare(
      `SELECT * FROM videos
       WHERE status = 'detected' AND COALESCE(retry_count, 0) < 3
       ORDER BY id ASC LIMIT 1`
    )
    .first();
  if (res) return res;
  // Nothing retryable: fall back to oldest detected (so a manual force still sees it).
  return db.prepare(`SELECT * FROM videos WHERE status = 'detected' ORDER BY id ASC LIMIT 1`).first();
}

// --- Analytics ---------------------------------------------------------------

const DAY_MS = 86400000;

function analyticsWindow(range, fromParam, toParam) {
  const nowMs = now();
  switch (range) {
    case 'day':   return { from: nowMs - DAY_MS, to: nowMs, bucket: 'hour' };
    case 'week':  return { from: nowMs - 7 * DAY_MS, to: nowMs, bucket: 'day' };
    case 'month': return { from: nowMs - 30 * DAY_MS, to: nowMs, bucket: 'day' };
    case 'year':  return { from: nowMs - 365 * DAY_MS, to: nowMs, bucket: 'month' };
    case 'custom': {
      const f = Number(fromParam) || nowMs - 7 * DAY_MS;
      const t = Number(toParam) || nowMs;
      const span = Math.max(t - f, 3600000);
      return { from: f, to: Math.max(t, f + 3600000), bucket: span <= 2 * DAY_MS ? 'hour' : span <= 90 * DAY_MS ? 'day' : 'month' };
    }
    default: return { from: nowMs - 7 * DAY_MS, to: nowMs, bucket: 'day' };
  }
}

function bucketStart(ts, bucket) {
  const d = new Date(ts);
  if (bucket === 'hour') return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours()).getTime();
  if (bucket === 'month') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

const EVENT_FIELDS = [
  ['detected', 'detected_at'],
  ['downloaded', 'downloaded_at'],
  ['edited', 'edited_at'],
  ['uploaded', 'uploaded_at'],
  ['failed', 'failed_at'],
  ['cancelled', 'cancelled_at'],
];

async function taskAnalytics(db, { taskId, user, range = 'week', from, to }) {
  const win = analyticsWindow(range, from, to);

  const task = await getTask(db, taskId);
  if (!task) return null;
  if (user && !user.is_admin && task.user_id !== user.id) return { forbidden: true };

  // Rows having ANY event inside the window (video may be older than window).
  const bind = [taskId];
  let evWhere = '';
  EVENT_FIELDS.forEach(([, col], i) => {
    if (i) evWhere += ' OR ';
    if (col === 'detected_at') {
      evWhere += '(COALESCE(detected_at, created_at) >= ? AND COALESCE(detected_at, created_at) < ?)';
    } else {
      evWhere += `(${col} >= ? AND ${col} < ?)`;
    }
    bind.push(win.from, win.to);
  });
  const rows = await db
    .prepare(
      `SELECT id, video_key, url, title, status, retry_count, attempts, error, duration, upload_ref,
              detected_at, downloaded_at, edited_at, uploaded_at, failed_at, cancelled_at,
              created_at, updated_at
       FROM videos WHERE task_id = ? AND (${evWhere})
       ORDER BY id DESC LIMIT 5000`
    )
    .bind(...bind)
    .all();
  const vids = rows.results || [];

  // Bucketed time series.
  const series = [];
  const index = {};
  const pushBucket = (t) => {
    if (index[t] != null) return index[t];
    index[t] = series.length;
    series.push({ t, detected: 0, downloaded: 0, edited: 0, uploaded: 0, failed: 0, cancelled: 0 });
    return series.length - 1;
  };
  const inWin = (ts) => ts != null && ts >= win.from && ts < win.to;
  const detTs = (v) => v.detected_at || v.created_at;
  const totals = { detected: 0, downloaded: 0, edited: 0, uploaded: 0, failed: 0, cancelled: 0 };
  const bump = (field, ts) => {
    if (!inWin(ts)) return;
    totals[field]++;
    series[pushBucket(bucketStart(ts, win.bucket))][field]++;
  };
  vids.forEach((v) => {
    bump('detected', detTs(v));
    bump('downloaded', v.downloaded_at);
    bump('edited', v.edited_at);
    bump('uploaded', v.uploaded_at);
    bump('failed', v.failed_at);
    bump('cancelled', v.cancelled_at);
  });

  // Fill empty buckets across the window so charts have continuous x-axis.
  const stepMs = win.bucket === 'hour' ? 3600000 : win.bucket === 'month' ? null : DAY_MS;
  if (stepMs) {
    const first = bucketStart(win.from, win.bucket);
    for (let t = first; t < win.to; t += stepMs) pushBucket(t);
  } else {
    const d0 = new Date(win.from);
    let y = d0.getUTCFullYear(), m = d0.getUTCMonth();
    const end = new Date(win.to);
    while (y < end.getUTCFullYear() || (y === end.getUTCFullYear() && m <= end.getUTCMonth())) {
      pushBucket(Date.UTC(y, m, 1));
      m++; if (m > 11) { m = 0; y++; }
    }
  }
  series.sort((a, b) => a.t - b.t);

  // Average detect -> upload time for videos uploaded in window.
  let sumMs = 0, nMs = 0;
  vids.forEach((v) => {
    if (v.uploaded_at && inWin(v.uploaded_at)) {
      const start = detTs(v);
      if (start && v.uploaded_at >= start) { sumMs += v.uploaded_at - start; nMs++; }
    }
  });

  // Live now + current status breakdown + retries (whole task, not just window).
  const all = await db
    .prepare(
      `SELECT id, video_key, url, title, status, retry_count, attempts, error, upload_ref, duration,
              detected_at, downloaded_at, edited_at, uploaded_at, failed_at, cancelled_at, created_at, updated_at
       FROM videos WHERE task_id = ? ORDER BY updated_at DESC LIMIT 500`
    )
    .bind(taskId)
    .all();
  const allVids = all.results || [];
  const statusCounts = {};
  allVids.forEach((v) => { statusCounts[v.status] = (statusCounts[v.status] || 0) + 1; });
  const live = allVids.filter((v) => LIVE_STATUSES.includes(v.status)).slice(0, 30);
  const recent = allVids.slice(0, 12);

  return {
    task: { id: task.id, name: task.name, source_url: task.source_url, platform: task.platform, dest_platforms: task.dest_platforms, status: task.status },
    range,
    from: win.from,
    to: win.to,
    bucket: win.bucket,
    totals,
    series,
    status_counts: statusCounts,
    in_progress: live.length,
    retries_total: allVids.reduce((s, v) => s + (v.retry_count || 0), 0),
    avg_minutes: nMs ? Math.round((sumMs / nMs) / 60000 * 10) / 10 : null,
    live,
    recent,
    all_time: {
      total: allVids.length,
      uploaded: statusCounts.uploaded || 0,
      failed: statusCounts.failed || 0,
      cancelled: statusCounts.cancelled || 0,
    },
  };
}


async function listLogins(db, { withTokens = false, user = null } = {}) {
  const res = user
    ? await db
        .prepare('SELECT * FROM logins WHERE (? = 1 OR user_id = ?) ORDER BY id DESC')
        .bind(user.is_admin ? 1 : 0, user.id)
        .all()
    : await db.prepare('SELECT * FROM logins ORDER BY id DESC').all();
  const rows = res.results || [];
  return rows.map((r) => {
    const o = { id: r.id, provider: r.provider, label: r.label, channel_title: r.channel_title, user_id: r.user_id, created_at: r.created_at };
    if (withTokens) {
      try {
        o.token = JSON.parse(r.token_json);
      } catch {
        o.token = null;
      }
    }
    return o;
  });
}

async function getLogin(db, id, { withTokens = false } = {}) {
  const r = await db.prepare('SELECT * FROM logins WHERE id = ?').bind(id).first();
  if (!r) return null;
  const o = { id: r.id, provider: r.provider, label: r.label, channel_title: r.channel_title, user_id: r.user_id, created_at: r.created_at };
  if (withTokens) {
    try {
      o.token = JSON.parse(r.token_json);
    } catch {
      o.token = null;
    }
  }
  return o;
}

async function saveLogin(db, body) {
  const tokenJson = JSON.stringify(body.token || {});
  const res = await db
    .prepare(
      `INSERT INTO logins (provider, label, channel_title, token_json, user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(body.provider || 'youtube', body.label || null, body.channel_title || null, tokenJson, body.user_id || 0, now())
    .run();
  return getLogin(db, res.meta?.last_row_id, { withTokens: true });
}

async function deleteLogin(db, id) {
  const res = await db.prepare('DELETE FROM logins WHERE id = ?').bind(id).run();
  return res.meta?.changes > 0;
}

// --- Accounts (social media cookies) -----------------------------------------

const COOKIE_DOMAINS = {
  tiktok: ['tiktok.com'],
  facebook: ['facebook.com', 'fb.com'],
  instagram: ['instagram.com'],
  bilibili: ['bilibili.com', 'b23.tv'],
  douyin: ['douyin.com'],
  youtube: ['youtube.com', 'google.com'],
  twitter: ['twitter.com', 'x.com'],
  x: ['twitter.com', 'x.com'],
};

function validateCookieDomains(platform, cookiesStr) {
  const need = COOKIE_DOMAINS[platform];
  if (!need || !cookiesStr) return;
  const s = String(cookiesStr).toLowerCase();
  if (need.some((d) => s.includes(d))) return;          // correct platform present
  const others = Object.values(COOKIE_DOMAINS)
    .flat()
    .filter((d) => !need.includes(d));
  const foreign = others.find((d) => s.includes(d));
  if (foreign) {
    throw new Error(
      `cookies are for ${foreign}, not ${platform} — export them while logged in on ${need[0]}`
    );
  }
  if (s.includes('pages.dev') || s.includes('workers.dev') || s.includes('novaautomation')) {
    throw new Error(
      `these are not ${platform} login cookies (foreign site data) — re-export them from ${need[0]} while logged in`
    );
  }
  // No recognizable domains (minimal name/value export) — accept.
}

async function listAccounts(db, user) {
  const res = user
    ? await db
        .prepare(
          'SELECT id, platform, username, proxy, country, status, user_id, created_at, updated_at FROM accounts WHERE (? = 1 OR user_id = ?) ORDER BY id DESC'
        )
        .bind(user.is_admin ? 1 : 0, user.id)
        .all()
    : await db
        .prepare('SELECT id, platform, username, proxy, country, status, user_id, created_at, updated_at FROM accounts ORDER BY id DESC')
        .all();
  return res.results || [];
}

async function getAccount(db, id) {
  const r = await db.prepare('SELECT id, platform, username, proxy, country, status, user_id, created_at, updated_at FROM accounts WHERE id = ?').bind(id).first();
  return r;
}

async function saveAccount(db, body) {
  const platform = (body.platform || '').toLowerCase().trim();
  if (!platform) throw new Error('platform required');
  const cookies = body.cookies;
  if (!cookies) throw new Error('cookies required');
  const cookiesStr = typeof cookies === 'string' ? cookies : JSON.stringify(cookies);
  validateCookieDomains(platform, cookiesStr);
  const username = body.username || null;
  const proxy = (body.proxy || '').trim();
  const country = (body.country || '').trim();
  const userId = body.user_id || 0;
  const t = now();
  // Upsert: per user + platform + username (multiple accounts per platform, isolated per user)
  const existing = username
    ? await db.prepare('SELECT id FROM accounts WHERE platform = ? AND username = ? AND user_id = ?').bind(platform, username, userId).first()
    : await db.prepare('SELECT id FROM accounts WHERE platform = ? AND (username IS NULL OR username = ?) AND user_id = ?').bind(platform, '', userId).first();
  if (existing) {
    await db.prepare('UPDATE accounts SET username = ?, cookies = ?, proxy = ?, country = ?, updated_at = ? WHERE id = ?')
      .bind(username, cookiesStr, proxy, country, t, existing.id).run();
    return getAccount(db, existing.id);
  }
  const res = await db.prepare('INSERT INTO accounts (platform, username, cookies, proxy, country, status, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(platform, username, cookiesStr, proxy, country, 'active', userId, t, t).run();
  return getAccount(db, res.meta?.last_row_id);
}

async function deleteAccount(db, id) {
  const res = await db.prepare('DELETE FROM accounts WHERE id = ?').bind(id).run();
  return res.meta?.changes > 0;
}

async function getAccountCookies(db, platform) {
  const r = await db.prepare('SELECT cookies FROM accounts WHERE platform = ? AND status = ?')
    .bind((platform || '').toLowerCase(), 'active').first();
  if (!r) return null;
  try { return JSON.parse(r.cookies); } catch { return r.cookies; }
}

// --- OAuth ------------------------------------------------------------------

function googleAuthUrl(env, state, clientId) {
  const cid = clientId || env.YT_CLIENT_ID;
  const redirect = `${env.PUBLIC_BASE_URL}/api/youtube/callback`;
  const params = new URLSearchParams({
    client_id: cid,
    redirect_uri: redirect,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function exchangeCode(env, code, clientId, clientSecret) {
  const cid = clientId || env.YT_CLIENT_ID;
  const sec = clientSecret || env.YT_CLIENT_SECRET;
  const redirect = `${env.PUBLIC_BASE_URL}/api/youtube/callback`;
  const body = new URLSearchParams({
    code,
    client_id: cid,
    client_secret: sec,
    redirect_uri: redirect,
    grant_type: 'authorization_code',
  });
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error_description || data.error || 'token exchange failed');
  return data;
}

async function fetchChannelTitle(accessToken) {
  try {
    const res = await fetch(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
      { headers: { authorization: `Bearer ${accessToken}` } }
    );
    const data = await res.json();
    return data.items?.[0]?.snippet?.title || null;
  } catch {
    return null;
  }
}

// --- Internal auth ----------------------------------------------------------

function checkInternal(req, env) {
  const token = req.headers.get('x-token') || '';
  return token && token === env.INTERNAL_TOKEN;
}

// --- User auth (PBKDF2 passwords + DB sessions) -----------------------------

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function derivePassword(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: hexToBytes(saltHex), iterations, hash: 'SHA-256' },
    key,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

async function hashPassword(password) {
  // Cloudflare Workers Web Crypto caps PBKDF2 iterations at 100000.
  const iterations = 100000;
  const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await derivePassword(password, salt, iterations);
  return `pbkdf2$${iterations}$${salt}$${hash}`;
}

async function verifyPassword(password, stored) {
  try {
    const [algo, iterStr, salt, hash] = String(stored).split('$');
    if (algo !== 'pbkdf2') return false;
    const calc = await derivePassword(password, salt, parseInt(iterStr, 10));
    if (calc.length !== hash.length) return false;
    let diff = 0;
    for (let i = 0; i < calc.length; i++) diff |= calc.charCodeAt(i) ^ hash.charCodeAt(i);
    return diff === 0;
  } catch {
    return false;
  }
}

async function findUserByIdentity(db, identity) {
  const id = String(identity || '').trim().toLowerCase();
  if (!id) return null;
  return db
    .prepare('SELECT * FROM users WHERE lower(email) = ? OR lower(username) = ?')
    .bind(id, id)
    .first();
}

async function createSession(db, userId) {
  const token = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const t = now();
  await db
    .prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(token, userId, t, t + 30 * 24 * 60 * 60 * 1000)
    .run();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(t).run().catch(() => {});
  return token;
}

async function userFromRequest(req, env) {
  const h = req.headers.get('authorization') || '';
  if (!h.toLowerCase().startsWith('bearer ')) return null;
  const token = h.slice(7).trim();
  if (!token) return null;
  const row = await env.DB
    .prepare(
      'SELECT u.id, u.username, u.email, u.is_admin, u.created_at, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?'
    )
    .bind(token)
    .first();
  if (!row || row.expires_at < now()) return null;
  return { id: row.id, username: row.username, email: row.email, is_admin: !!row.is_admin, created_at: row.created_at };
}

// Fire a GitHub workflow dispatch. Primary trigger for both new videos and
// manual jobs (fastpoll only detects; it fires only as a fallback).
async function dispatchWorkflow(env, file, inputs) {
  const token = env.GH_TOKEN;
  const repo = env.GH_REPO || 'asifali-git/novaautomation';
  if (!token) throw new Error('GH_TOKEN not set on worker');
  const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${file}/dispatches`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'novaautomation-worker', // GitHub API rejects requests without it
    },
    body: JSON.stringify({ ref: 'master', inputs }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`gh ${r.status}: ${t.slice(0, 200)}`);
  }
  return true;
}

function dispatchProcess(env, inputs) {
  return dispatchWorkflow(env, 'process.yml', inputs);
}

async function processRunActive(env) {
  const token = env.GH_TOKEN;
  const repo = env.GH_REPO || 'asifali-git/novaautomation';
  if (!token) return true; // don't reap when we can't verify a runner isn't live
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/process.yml/runs?per_page=5`, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'novaautomation-worker',
      },
    });
    if (!r.ok) return true;
    const runs = (await r.json()).workflow_runs || [];
    return runs.some((x) => x.status === 'queued' || x.status === 'in_progress');
  } catch {
    return true;
  }
}

// --- Router -----------------------------------------------------------------

// ==== File Receiver (Transfer Worker package, injected) =====================
// Videos/files/photos + direct links -> R2 (binding: FILES).
//
// Endpoints:
//   GET  /health               no auth
//   POST /upload, /api/upload  NO auth (by design): multipart file OR url/link
//   POST /v1/files             OpenAI Files API compatible (Bearer API_KEY)
//   GET  /v1/files             list   -> {object:"list", data:[...]}
//   GET  /v1/files/:id         metadata (OpenAI file object)
//   GET  /v1/files/:id/content file bytes
//   DELETE /v1/files/:id       delete -> {id, object:"file", deleted:true}
//   GET  /files, /file/:id, POST /ack/:id   legacy, X-API-Key
const RECEIVER_VERSION = '2.1-worker';

const MEDIA_EXT_RE = /\.(mp4|mov|webm|mkv|m4v|avi|mp3|wav|m4a|aac|jpg|jpeg|png|gif|webp|avif|pdf|zip|srt|vtt)(\?|$)/i;

function receiverKey(req) {
  const hdr = (req.headers.get('x-api-key') || '').trim();
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  return hdr || bearer;
}

function receiverAuthed(req, env) {
  return Boolean(env.API_KEY) && receiverKey(req) === env.API_KEY;
}

function openaiError(message, type, code, status) {
  return json({ error: { message, type, param: null, code } }, status);
}

async function sha256Hex(arrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', arrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readRegistry(env) {
  const obj = await env.FILES.get('registry.json');
  if (!obj) return [];
  try { return JSON.parse(await obj.text()); } catch { return []; }
}

async function writeRegistry(env, entries) {
  await env.FILES.put('registry.json', JSON.stringify(entries, null, 2), {
    httpMetadata: { contentType: 'application/json' },
  });
}

function maxUploadBytes(env) {
  const mb = Number(env.MAX_UPLOAD_MB || 100);
  return (Number.isFinite(mb) && mb > 0 ? mb : 100) * 1024 * 1024;
}

// Store a buffer (or a link reference) + sidecar + registry entry.
async function storeUpload(env, o) {
  // o: { buffer|null, filename, contentType, metadata, purpose, id?, sourceUrl? }
  const meta = o.metadata || {};
  const platform = String(meta.platform || 'misc').replace(/[^\w-]/g, '') || 'misc';
  const isLink = !o.buffer;
  const safeName = String(o.filename || (isLink ? 'link' : 'file.bin')).replace(/[^\w.\- ]/g, '_');
  const vid = String(meta.video_id || meta.id || Date.now()).replace(/[^\w-]/g, '');
  const id = o.id || `${platform}-${vid}`;
  let key = null;
  let sha256 = null;
  if (!isLink) {
    key = `${platform}/${vid}_${safeName}`;
    sha256 = await sha256Hex(o.buffer);
    await env.FILES.put(key, o.buffer, {
      httpMetadata: { contentType: o.contentType || 'application/octet-stream' },
      customMetadata: { id, sha256 },
    });
  }
  const sidecar = {
    id,
    key,
    kind: isLink ? 'link' : 'file',
    filename: safeName,
    size: o.buffer ? o.buffer.byteLength : 0,
    sha256,
    source_url: o.sourceUrl || null,
    purpose: o.purpose || 'assistants',
    received_at: new Date().toISOString(),
    metadata: meta,
  };
  if (key) {
    await env.FILES.put(`${key}.meta.json`, JSON.stringify(sidecar, null, 2), {
      httpMetadata: { contentType: 'application/json' },
    });
  }
  const entries = await readRegistry(env);
  const existing = entries.findIndex((e) => e.id === id);
  const entry = { ...sidecar, status: 'new' };
  if (existing >= 0) entries[existing] = entry;
  else entries.push(entry);
  await writeRegistry(env, entries);
  return entry;
}

// Fetch a link: media -> download to R2; page (text/html) -> store reference only.
async function fetchIntoStore(env, src, metadata, purpose) {
  let u;
  try { u = new URL(src); } catch { return json({ ok: false, error: 'invalid url' }, 400); }
  if (!/^https?:$/.test(u.protocol)) return json({ ok: false, error: 'only http(s) links supported' }, 400);
  let resp;
  try {
    resp = await fetch(src, { redirect: 'follow' });
  } catch (e) {
    return json({ ok: false, error: `fetch failed: ${String((e && e.message) || e)}` }, 502);
  }
  if (!resp.ok) return json({ ok: false, error: `source returned HTTP ${resp.status}` }, 502);
  const rct = (resp.headers.get('content-type') || '').toLowerCase();
  const maxB = maxUploadBytes(env);

  if (rct.includes('text/html') || rct.startsWith('text/')) {
    // Page link (e.g. YouTube watch page) — keep the reference; runner/yt-dlp resolves it.
    const entry = await storeUpload(env, {
      buffer: null,
      filename: u.hostname + u.pathname,
      metadata: { ...meta(metadata), source_url: src },
      purpose,
      sourceUrl: src,
    });
    return json({ ok: true, id: entry.id, kind: 'link', source_url: src, status: entry.status });
  }

  const buf = await resp.arrayBuffer();
  if (buf.byteLength > maxB) {
    return json({ ok: false, error: `file too large (max ${Math.round(maxB / 1048576)}MB)` }, 413);
  }
  const name = decodeURIComponent((u.pathname.split('/').pop() || 'file.bin').split('?')[0]);
  const entry = await storeUpload(env, {
    buffer: buf,
    filename: name,
    contentType: rct.split(';')[0] || 'application/octet-stream',
    metadata: { ...meta(metadata), source_url: src },
    purpose,
    sourceUrl: src,
  });
  return json({ ok: true, id: entry.id, key: entry.key, size: entry.size, sha256: entry.sha256, source_url: src });
}

function meta(m) {
  return m && typeof m === 'object' ? m : {};
}

// Link ingest: sender ka temp link (2 din valid) + metadata -> manual job ->
// GH runner usi link se video download karke upload karta hai.
// R2 KI ZARURAT NAHI. Agar report_url diya hai to job khatam hone pe
// yahi API pe report wapas jata hai.
async function ingestLink(env, body) {
  const src = String(body.url || body.link || '').trim();
  if (!src) return json({ ok: false, error: 'url/link required' }, 400);
  if (!/^https?:\/\//i.test(src)) return json({ ok: false, error: 'only http(s) links supported' }, 400);
  const md = meta(body.metadata);
  const title = String(body.title || md.title || '').slice(0, 200) || null;
  const mode = ['raw', 'edited', 'both'].includes(body.mode || md.mode)
    ? (body.mode || md.mode) : 'edited';
  const plats = Array.isArray(md.platforms) ? md.platforms
    : (Array.isArray(body.platforms) ? body.platforms : null);
  const dest = (plats && plats.length) ? plats.join(',')
    : String(body.dest_platforms || md.dest_platforms || 'youtube');
  const reportUrl = String(body.report_url || md.report_url || '').trim();
  const reportToken = String(body.report_token || md.report_token || '').trim();

  const res = await env.DB.prepare(
    'INSERT INTO manual_jobs (url, title, dest_platforms, mode, status, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(src, title, dest.slice(0, 500), mode, 'queued', 0, now(), now()).run();
  const jobId = res.meta?.last_row_id;
  if (!jobId) return json({ ok: false, error: 'job insert failed' }, 500);

  if (reportUrl) {
    await env.DB.prepare(
      'INSERT OR REPLACE INTO ingest_reports (job_id, report_url, report_token, metadata, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(jobId, reportUrl, reportToken || null, JSON.stringify(md), now()).run();
  }

  let dispatched = false;
  let dispatchError = null;
  try {
    dispatched = await dispatchProcess(env, { manual_job_id: String(jobId) });
    if (!dispatched) dispatchError = 'dispatch request failed';
  } catch (e) {
    dispatchError = (e && e.message) || String(e);
  }
  if (dispatched) {
    await env.DB.prepare('UPDATE manual_jobs SET dispatched_at = ? WHERE id = ?')
      .bind(now(), jobId).run().catch(() => {});
  }
  console.log('ingest link job', jobId, dispatched ? 'dispatched' : 'dispatch-failed', dispatchError || '');
  return json({
    ok: true,
    job_id: jobId,
    status: 'queued',
    url: src,
    dispatched,
    dispatch_error: dispatchError,
    report: reportUrl ? 'registered' : 'none',
  }, 202);
}

// Report back to the sender's API when a link-ingest job finishes.
async function reportIngest(env, jobId) {
  try {
    const rep = await env.DB.prepare('SELECT * FROM ingest_reports WHERE job_id = ?')
      .bind(jobId).first();
    if (!rep || rep.reported_at) return;
    const job = await env.DB.prepare('SELECT * FROM manual_jobs WHERE id = ?')
      .bind(jobId).first();
    if (!job || !['done', 'failed'].includes(job.status)) return;
    let result = null;
    try { result = job.result ? JSON.parse(job.result) : null; } catch { result = job.result || null; }
    const payload = {
      job_id: job.id,
      status: job.status,
      title: job.title,
      url: job.url,
      mode: job.mode,
      dest_platforms: job.dest_platforms,
      result,
      error: job.error || null,
      reported_at: new Date().toISOString(),
    };
    const headers = { 'content-type': 'application/json' };
    if (rep.report_token) {
      headers['authorization'] = `Bearer ${rep.report_token}`;
      headers['x-token'] = rep.report_token;
    }
    const r = await fetch(rep.report_url, {
      method: 'POST', headers, body: JSON.stringify(payload),
    });
    await env.DB.prepare(
      'UPDATE ingest_reports SET attempts = attempts + 1, last_status = ?, reported_at = ? WHERE job_id = ?'
    ).bind(r.status, r.ok ? now() : null, jobId).run();
    console.log('ingest report', jobId, '->', r.status, r.ok ? 'ok' : 'retry-later');
  } catch (e) {
    console.log('ingest report fail', jobId, (e && e.message) || e);
  }
}

function toOpenAI(e) {
  const created = Math.floor(new Date(e.received_at || Date.now()).getTime() / 1000);
  return {
    id: e.id,
    object: 'file',
    bytes: e.size || 0,
    created_at: created,
    filename: e.filename || 'file',
    purpose: e.purpose || 'assistants',
    status: 'processed',
    metadata: e.metadata || {},
  };
}

// Returns a Response for receiver routes, or null if path is not ours.
async function handleFileReceiver(req, env, path, url) {
  if (req.method === 'GET' && path === '/health') {
    return json({ ok: true, service: 'file-receiver', version: RECEIVER_VERSION });
  }

  const openUpload = req.method === 'POST' && (path === '/upload' || path === '/api/upload');
  const v1 = path.startsWith('/v1/files');
  const legacyList = req.method === 'GET' && path === '/files';
  const legacyFile = req.method === 'GET' && /^\/file\/.+/.test(path);
  const legacyAck = req.method === 'POST' && /^\/ack\/.+/.test(path);
  if (!openUpload && !v1 && !legacyList && !legacyFile && !legacyAck) return null;

  // --- auth (pehle auth, phir R2 check — taake 401 500 se pehle aaye) ---
  if (!openUpload) {
    if (v1) {
      if (!env.API_KEY) {
        return openaiError('API_KEY is not configured on this worker.', 'server_error', 'api_key_missing', 500);
      }
      if (!receiverAuthed(req, env)) {
        return openaiError('Incorrect API key provided.', 'invalid_request_error', 'invalid_api_key', 401);
      }
    } else if (!receiverAuthed(req, env)) {
      return json({ ok: false, error: 'unauthorized' }, 401);
    }
    // R2 optional: sirf file/v1/legacy routes ko FILES binding chahiye.
    if (!env.FILES) return json({ ok: false, error: 'R2 binding FILES is not configured' }, 500);
  }

  // --- POST /upload and /api/upload: NO auth by design (user request) ---
  if (openUpload) {
    const maxB = maxUploadBytes(env);
    const cl = Number(req.headers.get('content-length') || 0);
    if (cl > maxB) return json({ ok: false, error: `file too large (max ${Math.round(maxB / 1048576)}MB)` }, 413);
    const ctHdr = (req.headers.get('content-type') || '').toLowerCase();

    if (ctHdr.includes('application/json')) {
      const body = await req.json().catch(() => ({}));
      const src = String(body.url || body.link || '').trim();
      if (!src) return json({ ok: false, error: 'provide url/link, or upload a file via multipart' }, 400);
      // Link flow (R2 optional): temp link + metadata -> job -> report back.
      return ingestLink(env, body);
    }

    let form;
    try { form = await req.formData(); } catch {
      return json({ ok: false, error: 'expected multipart form-data or JSON {url}' }, 400);
    }
    let metadata = {};
    const rawMeta = form.get('metadata');
    if (rawMeta) {
      try { metadata = JSON.parse(String(rawMeta)); } catch {
        return json({ ok: false, error: 'metadata is not valid JSON' }, 400);
      }
    }
    const src = String(form.get('url') || form.get('link') || '').trim();
    const file = form.get('file');
    const purpose = String(form.get('purpose') || metadata.purpose || 'assistants');

    if (!file || typeof file === 'string') {
      if (!src) return json({ ok: false, error: 'missing file field (or url/link)' }, 400);
      // Multipart link (fields url + metadata + report_url) -> same link flow.
      return ingestLink(env, {
        url: src,
        metadata,
        report_url: form.get('report_url'),
        report_token: form.get('report_token'),
        mode: form.get('mode'),
        title: form.get('title'),
        dest_platforms: form.get('dest_platforms'),
      });
    }
    if (!env.FILES) {
      return json({
        ok: false,
        error: 'R2 not configured — file upload unavailable; send a link instead (JSON {url, metadata, report_url})',
      }, 503);
    }
    const buf = await file.arrayBuffer();
    if (buf.byteLength > maxB) return json({ ok: false, error: `file too large (max ${Math.round(maxB / 1048576)}MB)` }, 413);
    const entry = await storeUpload(env, {
      buffer: buf,
      filename: String(file.name || 'file.bin'),
      contentType: file.type || 'application/octet-stream',
      metadata,
      purpose,
    });
    return json({ ok: true, id: entry.id, key: entry.key, size: entry.size, sha256: entry.sha256 });
  }

  // --- OpenAI-compatible Files API ---
  if (v1) {
    if (req.method === 'POST' && path === '/v1/files') {
      let form;
      try { form = await req.formData(); } catch {
        return openaiError('Expected multipart/form-data.', 'invalid_request_error', 'invalid_file', 400);
      }
      const file = form.get('file');
      if (!file || typeof file === 'string') {
        return openaiError("Missing required parameter: 'file'.", 'invalid_request_error', 'invalid_file', 400);
      }
      const purpose = String(form.get('purpose') || 'assistants');
      let metadata = {};
      const rawMeta = form.get('metadata');
      if (rawMeta) { try { metadata = JSON.parse(String(rawMeta)); } catch { metadata = {}; } }
      const buf = await file.arrayBuffer();
      const maxB = maxUploadBytes(env);
      if (buf.byteLength > maxB) {
        return openaiError(`File is too large (max ${Math.round(maxB / 1048576)}MB).`, 'invalid_request_error', 'file_too_large', 413);
      }
      const entry = await storeUpload(env, {
        buffer: buf,
        filename: String(file.name || ''),
        contentType: file.type || 'application/octet-stream',
        metadata,
        purpose,
        id: `file-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
      });
      return json(toOpenAI(entry));
    }

    const contentMatch = path.match(/^\/v1\/files\/([^/]+)\/content$/);
    if (req.method === 'GET' && contentMatch) {
      const id = decodeURIComponent(contentMatch[1]);
      const entries = await readRegistry(env);
      const e = entries.find((x) => x.id === id);
      if (!e) return openaiError(`No file found for id '${id}'.`, 'invalid_request_error', 'file_not_found', 404);
      if (!e.key) {
        return json({ id: e.id, object: 'file', kind: 'link', source_url: e.source_url, note: 'link entry — no stored bytes' });
      }
      const obj = await env.FILES.get(e.key);
      if (!obj) return openaiError(`No file found for id '${id}'.`, 'invalid_request_error', 'file_not_found', 404);
      return new Response(obj.body, {
        headers: {
          'content-type': obj.httpMetadata?.contentType || 'application/octet-stream',
          'content-disposition': `attachment; filename="${e.filename || 'file'}"`,
        },
      });
    }

    const itemMatch = path.match(/^\/v1\/files\/([^/]+)$/);
    if (itemMatch) {
      const id = decodeURIComponent(itemMatch[1]);
      const entries = await readRegistry(env);
      const idx = entries.findIndex((x) => x.id === id);
      if (idx < 0) return openaiError(`No file found for id '${id}'.`, 'invalid_request_error', 'file_not_found', 404);
      if (req.method === 'GET') return json(toOpenAI(entries[idx]));
      if (req.method === 'DELETE') {
        const e = entries[idx];
        if (e.key) {
          try {
            await env.FILES.delete(e.key);
            await env.FILES.delete(`${e.key}.meta.json`);
          } catch { /* best effort */ }
        }
        entries.splice(idx, 1);
        await writeRegistry(env, entries);
        return json({ id, object: 'file', deleted: true });
      }
      return openaiError('Method not allowed.', 'invalid_request_error', 'method_not_allowed', 405);
    }

    if (req.method === 'GET' && path === '/v1/files') {
      const entries = await readRegistry(env);
      return json({ object: 'list', data: entries.map(toOpenAI), has_more: false });
    }
    return openaiError('Unknown /v1/files route.', 'invalid_request_error', 'unknown_route', 404);
  }

  // --- legacy list / download / ack (X-API-Key) ---
  if (legacyList) {
    const status = url.searchParams.get('status');
    let entries = await readRegistry(env);
    if (status) entries = entries.filter((e) => e.status === status);
    return json({ ok: true, count: entries.length, files: entries });
  }

  if (legacyFile) {
    const id = decodeURIComponent(path.match(/^\/file\/(.+)$/)[1]);
    const entries = await readRegistry(env);
    const entry = entries.find((e) => e.id === id);
    if (!entry) return json({ ok: false, error: 'not found' }, 404);
    if (!entry.key) {
      return json({ ok: true, id: entry.id, kind: 'link', source_url: entry.source_url, metadata: entry.metadata });
    }
    const obj = await env.FILES.get(entry.key);
    if (!obj) return json({ ok: false, error: 'object missing' }, 404);
    return new Response(obj.body, {
      headers: {
        'content-type': obj.httpMetadata?.contentType || 'application/octet-stream',
        'content-disposition': `attachment; filename="${entry.filename}"`,
      },
    });
  }

  if (legacyAck) {
    const id = decodeURIComponent(path.match(/^\/ack\/(.+)$/)[1]);
    const entries = await readRegistry(env);
    const entry = entries.find((e) => e.id === id);
    if (!entry) return json({ ok: false, error: 'not found' }, 404);
    entry.status = 'done';
    entry.done_at = new Date().toISOString();
    await writeRegistry(env, entries);
    return json({ ok: true, id, status: 'done' });
  }
  return null;
}
// ==== /File Receiver =========================================================

export default {
  // Cron every 5 min: (1) ping fastpoll's /wake so Render free tier never
  // sleeps (yt-dlp detection needs it alive; GH can't poll every 15-30s),
  // (2) sweep stranded videos/jobs (created but GH dispatch missed).
  async scheduled(_event, env, ctx) {
    ctx.waitUntil((async () => {
      const wakeUrl = env.RENDER_WAKE_URL || 'https://novapoll.onrender.com/wake';
      try {
        const r = await fetch(wakeUrl, { method: 'GET' });
        console.log('render wake', r.status);
      } catch (e) {
        console.log('render wake fail', e && e.message);
      }
      // GitHub's own `schedule` for check.yml can be paused/throttled (seen on
      // 1 Dec 2026 — auto-detection stopped for hours). This worker cron is the
      // reliable backup: kick detection every tick so YT/FB feeds keep polling.
      try {
        await dispatchWorkflow(env, 'check.yml', {});
        console.log('cron detection kick ok');
      } catch (e) {
        console.log('cron detection kick fail', e && e.message);
      }
      // Stranded videos: detected, never dispatched, >2 min old.
      try {
        const cutoff = now() - 2 * 60 * 1000;
        const rows = await env.DB.prepare(
          "SELECT id FROM videos WHERE status = 'detected' AND (dispatched_at IS NULL OR dispatched_at = 0) AND created_at < ? ORDER BY id ASC LIMIT 10"
        ).bind(cutoff).all();
        const ids = (rows.results || []).map((r) => r.id);
        if (ids.length) {
          const ok = await dispatchProcess(env, { video_ids: ids.join(',') });
          if (ok) {
            for (const id of ids) {
              await env.DB.prepare('UPDATE videos SET dispatched_at = ? WHERE id = ?').bind(now(), id).run();
            }
          }
          console.log('sweep dispatched videos', ids.join(','), ok ? 'ok' : 'failed');
        }
      } catch (e) {
        console.log('video sweep fail', e && e.message);
      }
      // Stuck mid-pipeline: no active process run + no update for 10 min ->
      // reset to detected + redispatch; exhausted after 3 -> failed.
      try {
        if (!(await processRunActive(env))) {
          const mid = LIVE_STATUSES.filter((s) => s !== 'detected');
          const stuckCutoff = now() - 10 * 60 * 1000;
          const rows = await env.DB.prepare(
            `SELECT id, status, COALESCE(retry_count, 0) AS retry_count
             FROM videos
             WHERE status IN (${mid.map((s) => `'${s}'`).join(',')}) AND updated_at < ?
             ORDER BY id ASC LIMIT 10`
          ).bind(stuckCutoff).all();
          const list = rows.results || [];
          const retry = [];
          for (const r of list) {
            if ((r.retry_count || 0) >= 3) {
              await env.DB.prepare(
                `UPDATE videos SET status = 'failed', error = 'stuck in live status (reaper, retries exhausted)', failed_at = ?, updated_at = ?
                 WHERE id = ?`
              ).bind(now(), now(), r.id).run();
            } else {
              retry.push(r.id);
            }
          }
          if (retry.length) {
            const ts = now();
            for (const id of retry) {
              await env.DB.prepare(
                `UPDATE videos SET status = 'detected', error = NULL, failed_at = NULL,
                                    dispatched_at = NULL, retry_count = retry_count + 1, updated_at = ?
                 WHERE id = ?`
              ).bind(ts, id).run();
            }
            try {
              const ok = await dispatchProcess(env, { video_ids: retry.join(',') });
              if (ok) {
                for (const id of retry) {
                  await env.DB.prepare('UPDATE videos SET dispatched_at = ? WHERE id = ?').bind(now(), id).run();
                }
              }
              console.log('stuck mid-pipeline reset+dispatched', retry.join(','), ok ? 'ok' : 'failed');
            } catch (e) {
              console.log('stuck mid-pipeline dispatch fail', e && e.message);
            }
          }
        }
      } catch (e) {
        console.log('stuck mid-pipeline sweep fail', e && e.message);
      }
      // Auto-retry: failed BEFORE the upload stage (edited_at still null), up to
      // 3 total runs. Upload-stage failures are excluded — they already get 3
      // in-run upload attempts, and auto-re-running those would burn YT quota.
      try {
        const rows = await env.DB.prepare(
          `SELECT id FROM videos
           WHERE status = 'failed' AND retry_count < 3 AND edited_at IS NULL
             AND COALESCE(failed_at, updated_at) < ?
           ORDER BY id ASC LIMIT 5`
        ).bind(now() - 2 * 60 * 1000).all();
        const ids = (rows.results || []).map((r) => r.id);
        if (ids.length) {
          for (const id of ids) {
            await env.DB.prepare(
              `UPDATE videos SET status = 'detected', retry_count = retry_count + 1,
                                 error = NULL, failed_at = NULL, dispatched_at = NULL, updated_at = ?
               WHERE id = ? AND status = 'failed'`
            ).bind(now(), id).run();
          }
          try {
            const ok = await dispatchProcess(env, { video_ids: ids.join(',') });
            if (ok) {
              for (const id of ids) {
                await env.DB.prepare('UPDATE videos SET dispatched_at = ? WHERE id = ? AND dispatched_at IS NULL').bind(now(), id).run();
              }
            }
            console.log('auto-retry dispatched videos', ids.join(','), ok ? 'ok' : 'failed');
          } catch (e) {
            console.log('auto-retry dispatch fail', e && e.message);
          }
        }
      } catch (e) {
        console.log('auto-retry sweep fail', e && e.message);
      }
      // Stranded manual jobs: queued, never dispatched, >2 min old.
      // ALSO: dispatched >10 min ago but still queued (GH run died before
      // claiming — seen 7 Dec: apt hang killed run, job stuck forever).
      try {
        const cutoff = now() - 2 * 60 * 1000;
        const staleDispatch = now() - 10 * 60 * 1000;
        const rows = await env.DB.prepare(
          `SELECT id FROM manual_jobs
           WHERE status = 'queued'
             AND ((dispatched_at IS NULL OR dispatched_at = 0) AND created_at < ?
                  OR (dispatched_at IS NOT NULL AND dispatched_at != 0 AND dispatched_at < ?))
           ORDER BY id ASC LIMIT 5`
        ).bind(cutoff, staleDispatch).all();
        const ids = (rows.results || []).map((r) => r.id);
        if (ids.length) {
          for (const id of ids) {
            try {
              await dispatchProcess(env, { manual_job_id: String(id) });
              await env.DB.prepare('UPDATE manual_jobs SET dispatched_at = ? WHERE id = ?').bind(now(), id).run();
              console.log('sweep dispatched manual job', id);
            } catch (e) {
              console.log('sweep manual job', id, 'fail', e && e.message);
            }
          }
        }
      } catch (e) {
        console.log('manual sweep fail', e && e.message);
      }
      // Link-ingest report retry: finished jobs whose report-back hasn't
      // succeeded yet (attempts < 5) get re-sent.
      try {
        const rows = await env.DB.prepare(
          `SELECT r.job_id FROM ingest_reports r
           JOIN manual_jobs j ON j.id = r.job_id
           WHERE r.reported_at IS NULL AND r.attempts < 5
             AND j.status IN ('done', 'failed')
           ORDER BY r.job_id ASC LIMIT 10`
        ).all();
        for (const r of (rows.results || [])) {
          await reportIngest(env, r.job_id);
        }
      } catch (e) {
        console.log('ingest report sweep fail', e && e.message);
      }
    })());
  },
  async fetch(req, env, cctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    const origin = req.headers.get('origin') || '';

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin, env) });
    }

    const cors = corsHeaders(origin, env);
    const withCors = (r) => {
      const h = new Headers(r.headers);
      Object.entries(cors).forEach(([k, v]) => h.set(k, v));
      return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
    };

    // File Receiver routes: own X-API-Key auth, bypasses the user-session gate.
    try {
      const receiverResp = await handleFileReceiver(req, env, path, url);
      if (receiverResp) return withCors(receiverResp);
    } catch (e) {
      if (path === '/upload' || path === '/api/upload' || path === '/files' ||
          path.startsWith('/v1/files') ||
          path.startsWith('/file/') || path.startsWith('/ack/')) {
        return withCors(json({ ok: false, error: String((e && e.message) || e).slice(0, 200) }, 500));
      }
    }

    try {
      // ---- Auth gate: every app API needs a logged-in user ----
      const isPublic =
        path === '/api/health' ||
        path.startsWith('/api/auth/') ||
        path === '/api/youtube/callback' ||
        path.startsWith('/api/internal/');
      let gateUser = null;
      if (!isPublic) {
        gateUser = await userFromRequest(req, env);
        if (!gateUser) return withCors(json({ error: 'auth required' }, 401));
      }

      // ---- Auth (register / login / session) ----
      if (path === '/api/auth/register' && req.method === 'POST') {
        const body = await readBody(req);
        const username = String(body.username || '').trim();
        const email = String(body.email || '').trim();
        const password = String(body.password || '');
        if (!/^[a-zA-Z0-9_.-]{3,30}$/.test(username)) {
          return withCors(json({ error: 'Username: 3-30 chars (letters, digits, _ . -)' }, 400));
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return withCors(json({ error: 'Enter a valid email' }, 400));
        }
        if (password.length < 6) {
          return withCors(json({ error: 'Password must be at least 6 characters' }, 400));
        }
        const dupe = await env.DB
          .prepare('SELECT id FROM users WHERE lower(username) = ? OR lower(email) = ?')
          .bind(username.toLowerCase(), email.toLowerCase())
          .first();
        if (dupe) return withCors(json({ error: 'Username or email already registered' }, 409));
        const pwHash = await hashPassword(password);
        // First registered user becomes admin (sees all data).
        const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first();
        const isAdmin = (cnt?.c || 0) === 0 ? 1 : 0;
        const res = await env.DB
          .prepare('INSERT INTO users (username, email, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?, ?)')
          .bind(username, email, pwHash, isAdmin, now())
          .run();
        const user = { id: res.meta?.last_row_id, username, email, is_admin: !!isAdmin };
        const token = await createSession(env.DB, user.id);
        return withCors(json({ token, user }, 201));
      }

      if (path === '/api/auth/login' && req.method === 'POST') {
        const body = await readBody(req);
        const identity = String(body.identity || '').trim();
        const password = String(body.password || '');
        const user = await findUserByIdentity(env.DB, identity);
        const ok = user && (await verifyPassword(password, user.password_hash));
        if (!ok) return withCors(json({ error: 'Invalid credentials' }, 401));
        const token = await createSession(env.DB, user.id);
        return withCors(
          json({
            token,
            user: { id: user.id, username: user.username, email: user.email, is_admin: !!user.is_admin },
          })
        );
      }

      if (path === '/api/auth/logout' && req.method === 'POST') {
        const h = req.headers.get('authorization') || '';
        const token = h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
        if (token) await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
        return withCors(json({ ok: true }));
      }

      if (path === '/api/auth/me' && req.method === 'GET') {
        const user = await userFromRequest(req, env);
        if (!user) return withCors(json({ error: 'auth required' }, 401));
        return withCors(json({ user }));
      }

      // ---- Mobile APK: register FCM token (same login as the website) ----
      if (path === '/api/devices/register' && req.method === 'POST') {
        const body = await readBody(req);
        const token = String(body.token || '').trim();
        const deviceId = String(body.device_id || '').trim().slice(0, 120);
        if (token.length < 20 || token.length > 512) {
          return withCors(json({ error: 'invalid FCM token' }, 400));
        }
        const t = now();
        await env.DB.prepare(
          `INSERT INTO device_tokens (user_id, token, device_id, platform, created_at, updated_at)
           VALUES (?, ?, ?, 'android', ?, ?)
           ON CONFLICT(token) DO UPDATE SET user_id=excluded.user_id, device_id=excluded.device_id,
             updated_at=excluded.updated_at`
        ).bind(gateUser.id, token, deviceId, t, t).run();
        return withCors(json({ ok: true, user_id: gateUser.id }));
      }

      // ---- Mobile APK: platforms -> links -> full timeline (scoped to user) ----
      if (path === '/api/mobile/tree' && req.method === 'GET') {
        const [tasks, videos, rules] = await Promise.all([
          listTasks(env.DB, gateUser),
          listVideos(env.DB, { limit: 500, user: gateUser }),
          env.DB.prepare('SELECT task_id, send_to_app, app_file, upload_social FROM task_delivery_rules').all(),
        ]);
        const ruleById = new Map((rules.results || []).map((r) => [r.task_id, r]));
        const platforms = {};
        for (const task of tasks) {
          const r = ruleById.get(task.id);
          task.delivery = r || { send_to_app: 1, app_file: 'edited', upload_social: 1 };
          const p = task.platform || 'unknown';
          if (!platforms[p]) platforms[p] = { platform: p, tasks: [] };
          platforms[p].tasks.push(task);
        }
        const byTask = {};
        for (const v of videos) {
          (byTask[v.task_id] ||= []).push({
            id: v.id,
            video_key: v.video_key,
            url: v.url,
            title: v.title,
            status: v.status,
            error: v.error || null,
            detected_at: v.detected_at || null,
            dispatched_at: v.dispatched_at || null,
            downloaded_at: v.downloaded_at || null,
            edited_at: v.edited_at || null,
            uploaded_at: v.uploaded_at || null,
            failed_at: v.failed_at || null,
            cancelled_at: v.cancelled_at || null,
            updated_at: v.updated_at || null,
          });
        }
        for (const group of Object.values(platforms)) {
          for (const task of group.tasks) task.links = byTask[task.id] || [];
          group.total_links = group.tasks.reduce((n, t) => n + t.links.length, 0);
        }
        return withCors(json({
          user: { id: gateUser.id, username: gateUser.username },
          platforms: Object.values(platforms),
        }));
      }

      // ---- Mobile APK: pending downloads (FCM may arrive while phone was off) ----
      if (path === '/api/deliveries' && req.method === 'GET') {
        const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 300);
        const scope = gateUser.is_admin ? '' : ' AND user_id = ?';
        const vals = gateUser.is_admin ? [] : [gateUser.id];
        const res = await env.DB.prepare(
          `SELECT * FROM deliveries WHERE 1=1${scope} AND status = 'pending'
           ORDER BY created_at DESC LIMIT ?`
        ).bind(...vals, limit).all();
        return withCors(json({ deliveries: res.results || [] }));
      }

      const deliveryAck = path.match(/^\/api\/deliveries\/(\d+)\/ack$/);
      if (deliveryAck && req.method === 'POST') {
        const id = Number(deliveryAck[1]);
        const row = await env.DB.prepare('SELECT user_id FROM deliveries WHERE id = ?').bind(id).first();
        if (!row) return withCors(json({ error: 'not found' }, 404));
        if (!gateUser.is_admin && row.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        await env.DB.prepare(
          `UPDATE deliveries SET status='delivered', delivered_at=? WHERE id=?`
        ).bind(now(), id).run();
        return withCors(json({ ok: true }));
      }

      // ---- Public API (frontend) ----
      if (path === '/api/state' && req.method === 'GET') {
        const [tasks, videos, logins, accounts] = await Promise.all([
          listTasks(env.DB, gateUser),
          listVideos(env.DB, { limit: 200, user: gateUser }),
          listLogins(env.DB, { user: gateUser }),
          listAccounts(env.DB, gateUser),
        ]);
        return withCors(
          json({
            tasks,
            videos,
            logins,
            accounts,
            me: gateUser ? { id: gateUser.id, username: gateUser.username, is_admin: gateUser.is_admin } : null,
            config: { has_client_id: !!env.YT_CLIENT_ID, has_client_secret: !!env.YT_CLIENT_SECRET },
          })
        );
      }

      // ---- Accounts (social cookies) ----
      if (path === '/api/accounts' && req.method === 'GET') {
        const accounts = await listAccounts(env.DB, gateUser);
        if (accounts.length) {
          const placeholders = accounts.map(() => '?').join(',');
          const rows = await env.DB
            .prepare(`SELECT id, cookies FROM accounts WHERE id IN (${placeholders})`)
            .bind(...accounts.map((a) => a.id))
            .all();
          const byId = new Map((rows.results || []).map((r) => [r.id, r.cookies]));
          for (const a of accounts) a.cookie_stats = cookieStats(byId.get(a.id));
        }
        return withCors(json({ accounts }));
      }

      if (path === '/api/accounts' && req.method === 'POST') {
        const body = await readBody(req);
        body.user_id = gateUser.id;
        let account;
        try {
          account = await saveAccount(env.DB, body);
        } catch (e) {
          return withCors(json({ error: String(e.message || e) }, 400));
        }
        return withCors(json({ account }, 201));
      }

      if (path.startsWith('/api/accounts/') && req.method === 'DELETE') {
        const id = Number(path.split('/')[3]);
        const row = await getAccount(env.DB, id);
        if (!row) return withCors(json({ ok: true }));
        if (!gateUser.is_admin && row.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        const ok = await deleteAccount(env.DB, id);
        return withCors(json({ ok }));
      }

      // ---- Update cookies (and optionally username/proxy/country) of an existing account ----
      if (path.startsWith('/api/accounts/') && req.method === 'PATCH') {
        const id = Number(path.split('/')[3]);
        const row = await getAccount(env.DB, id);
        if (!row) return withCors(json({ error: 'not found' }, 404));
        if (!gateUser.is_admin && row.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        const body = await readBody(req);
        const cookies = body.cookies;
        if (!cookies) return withCors(json({ error: 'cookies required' }, 400));
        const cookiesStr = typeof cookies === 'string' ? cookies : JSON.stringify(cookies);
        try {
          validateCookieDomains(row.platform, cookiesStr);
        } catch (e) {
          return withCors(json({ error: String(e.message || e) }, 400));
        }
        const username = body.username !== undefined ? (body.username || null) : row.username;
        const proxy = body.proxy !== undefined ? String(body.proxy || '').trim() : row.proxy;
        const country = body.country !== undefined ? String(body.country || '').trim() : row.country;
        await env.DB.prepare(
          'UPDATE accounts SET username = ?, cookies = ?, proxy = ?, country = ?, updated_at = ? WHERE id = ?'
        ).bind(username, cookiesStr, proxy, country, now(), id).run();
        return withCors(json({ account: await getAccount(env.DB, id) }));
      }

      // ---- YouTube logins (no tokens exposed) ----
      if (path === '/api/logins' && req.method === 'GET') {
        const logins = await listLogins(env.DB, { user: gateUser });
        return withCors(json({ logins }));
      }

      // ---- Videos (scoped) ----
      if (path === '/api/videos' && req.method === 'GET') {
        const taskId = url.searchParams.get('task_id');
        const status = url.searchParams.get('status'); // comma list, or 'live'
        const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 500);
        const filters = [];
        const vals = [];
        if (taskId) { filters.push('v.task_id = ?'); vals.push(Number(taskId)); }
        if (status) {
          const wanted = status === 'live'
            ? LIVE_STATUSES
            : status.split(',').map((s) => s.trim()).filter(Boolean);
          if (wanted.length) {
            filters.push(`v.status IN (${wanted.map(() => '?').join(',')})`);
            vals.push(...wanted);
          }
        }
        const scope = ' AND (? = 1 OR v.user_id = ?)';
        const scopeVals = [gateUser.is_admin ? 1 : 0, gateUser.id];
        const res = await env.DB.prepare(
          `SELECT v.*, t.name AS source_name, t.source_url AS source
           FROM videos v LEFT JOIN tasks t ON v.task_id = t.id
           WHERE 1=1${filters.length ? ` AND ${filters.join(' AND ')}` : ''}${scope}
           ORDER BY v.updated_at DESC LIMIT ?`
        ).bind(...vals, ...scopeVals, limit).all();
        return withCors(json({ videos: res.results || [] }));
      }

      // ---- Per-job analytics (monitor card drill-down) ----
      const taskAnalyticsMatch = path.match(/^\/api\/tasks\/(\d+)\/analytics$/);
      if (taskAnalyticsMatch && req.method === 'GET') {
        const taskId = Number(taskAnalyticsMatch[1]);
        const data = await taskAnalytics(env.DB, {
          taskId,
          user: gateUser,
          range: url.searchParams.get('range') || 'week',
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
        });
        if (!data) return withCors(json({ error: 'not found' }, 404));
        if (data.forbidden) return withCors(json({ error: 'forbidden' }, 403));
        return withCors(json(data));
      }

      // ---- Cancel a live video (stops further pipeline work) ----
      const vCancel = path.match(/^\/api\/videos\/(\d+)\/cancel$/);
      if (vCancel && req.method === 'POST') {
        const id = Number(vCancel[1]);
        const video = await getVideo(env.DB, id);
        if (!video) return withCors(json({ error: 'not found' }, 404));
        if (!gateUser.is_admin && video.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        if (TERMINAL_STATUSES.includes(video.status)) {
          return withCors(json({ error: `already ${video.status} — can't cancel` }, 400));
        }
        const res = await env.DB.prepare(
          `UPDATE videos SET status = 'cancelled', cancelled_at = ?, error = NULL, updated_at = ?
           WHERE id = ? AND status IN (${LIVE_STATUSES.map(() => '?').join(',')})`
        ).bind(now(), now(), id, ...LIVE_STATUSES).run();
        if (!res.meta?.changes) return withCors(json({ error: 'video already finished' }, 400));
        return withCors(json({ video: await getVideo(env.DB, id) }));
      }

      // ---- Retry a failed/cancelled video (re-dispatch GH pipeline) ----
      const vRetry = path.match(/^\/api\/videos\/(\d+)\/retry$/);
      if (vRetry && req.method === 'POST') {
        const id = Number(vRetry[1]);
        const video = await getVideo(env.DB, id);
        if (!video) return withCors(json({ error: 'not found' }, 404));
        if (!gateUser.is_admin && video.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        if (video.status === 'uploaded') return withCors(json({ error: 'already uploaded' }, 400));
        if (video.status === 'detected') return withCors(json({ error: 'already queued' }, 400));
        const force = !!url.searchParams.get('force');
        if (!force && (video.retry_count || 0) >= 3) {
          return withCors(json({ error: 'retry limit reached (3) — use force to override' }, 400));
        }
        await env.DB.prepare(
          `UPDATE videos SET status = 'detected', error = NULL, failed_at = NULL, cancelled_at = NULL,
                             dispatched_at = NULL, retry_count = retry_count + 1, updated_at = ?
           WHERE id = ?`
        ).bind(now(), id).run();
        let dispatched = false;
        let dispatchError = null;
        try {
          dispatched = await dispatchProcess(env, { video_ids: String(id) });
          if (dispatched) {
            await env.DB.prepare('UPDATE videos SET dispatched_at = ? WHERE id = ?').bind(now(), id).run();
          }
        } catch (e) {
          dispatchError = e.message || String(e);
        }
        return withCors(json({ video: await getVideo(env.DB, id), dispatched, dispatch_error: dispatchError }));
      }

      if (path === '/api/health' && req.method === 'GET') {
        return withCors(json({ ok: true, t: now() }));
      }

      // ---- Manual upload jobs ----
      if (path === '/api/manual/upload' && req.method === 'POST') {
        const body = await readBody(req);
        const url = (body.url || '').trim();
        if (!url) return withCors(json({ error: 'url required' }, 400));
        const destErr = await assertDestOwned(env.DB, gateUser, body.dest_platforms);
        if (destErr) return withCors(json({ error: destErr }, 400));
        const dest = Array.isArray(body.dest_platforms) ? body.dest_platforms.join(',') : (body.dest_platforms || 'youtube');
        const mode = ['raw', 'edited', 'both'].includes(body.mode) ? body.mode : 'edited';
        const res = await env.DB
          .prepare('INSERT INTO manual_jobs (url, title, dest_platforms, mode, status, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(url, body.title || null, dest, mode, 'queued', gateUser.id, now(), now())
          .run();
        const job = await env.DB.prepare('SELECT * FROM manual_jobs WHERE id = ?').bind(res.meta?.last_row_id).first();
        // Instant GH trigger (synchronous — result visible in response).
        let dispatched = false;
        let dispatchError = null;
        if (job) {
          try {
            dispatched = await dispatchProcess(env, { manual_job_id: String(job.id) });
            if (!dispatched) dispatchError = 'dispatch request failed';
          } catch (e) {
            dispatchError = (e && e.message) || String(e);
          }
          if (dispatched) {
            // Record so fastpoll (backup) doesn't create a duplicate GH run.
            await env.DB.prepare('UPDATE manual_jobs SET dispatched_at = ? WHERE id = ?')
              .bind(now(), job.id).run().catch(() => {});
            job.dispatched_at = now();
          }
          console.log('gh dispatch for job', job.id, dispatched ? 'ok' : 'failed', dispatchError || '');
        }
        return withCors(json({ job, dispatched, dispatch_error: dispatchError }, 201));
      }

      if (path === '/api/manual/jobs' && req.method === 'GET') {
        const res = await env.DB
          .prepare('SELECT * FROM manual_jobs WHERE (? = 1 OR user_id = ?) ORDER BY id DESC LIMIT 50')
          .bind(gateUser.is_admin ? 1 : 0, gateUser.id)
          .all();
        return withCors(json({ jobs: res.results || [] }));
      }

      if (path.startsWith('/api/manual/jobs/') && req.method === 'DELETE') {
        const id = Number(path.split('/')[4]);
        const row = await env.DB.prepare('SELECT user_id FROM manual_jobs WHERE id = ?').bind(id).first();
        if (row && !gateUser.is_admin && row.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        await env.DB.prepare('DELETE FROM manual_jobs WHERE id = ?').bind(id).run();
        return withCors(json({ ok: true }));
      }

      // ---- URL detection: platform + channel/page name ----
      if (path === '/api/detect' && req.method === 'GET') {
        const target = url.searchParams.get('url') || '';
        if (!target) return withCors(json({ error: 'url required' }, 400));
        const platform = detectPlatform(target);
        let name = '';

        // Extract username/handle from URL path directly (works even when fetch fails)
        try {
          const u = new URL(target);
          const parts = u.pathname.split('/').filter(Boolean);
          if (platform === 'youtube') {
            // /@handle, /channel/UC..., /c/name, /user/name
            if (parts[0]?.startsWith('@')) name = parts[0].slice(1);
            else if (parts[0] === 'channel' && parts[1]) name = parts[1];
            else if ((parts[0] === 'c' || parts[0] === 'user') && parts[1]) name = parts[1];
          } else if (platform === 'tiktok' && parts[0]) {
            name = parts[0].replace(/^@/, '');
          } else if (platform === 'instagram' && parts[0]) {
            name = parts[0].replace(/^@/, '');
          } else if (platform === 'bilibili' && parts[0]) {
            // bilibili.com/@handle or /video/BV... (single clip)
            name = parts[0] === 'video' && parts[1] ? parts[1] : parts[0].replace(/^@/, '');
          } else if (platform === 'douyin' && parts[0]) {
            // douyin.com/@handle or /video/<id> (single clip)
            name = parts[0] === 'video' && parts[1] ? parts[1] : parts[0].replace(/^@/, '');
          } else if (platform === 'facebook' && parts[0]) {
            // facebook.com/pagename or facebook.com/profile.php?id=123
            if (parts[0] === 'profile.php') {
              name = u.searchParams.get('id') || '';
            } else if (parts[0] !== 'watch' && parts[0] !== 'reel' && parts[0] !== 'video') {
              name = parts[0];
            }
          }
          name = name.replace(/_/g, ' ').trim();
        } catch (_) {}

        // Also try fetching page title for a nicer display name
        try {
          const isFbMedia = platform === 'facebook' && ['reel', 'watch', 'video', 'share'].some(k => url.pathname.includes(`/${k}/`));
          const resp = await fetch(target, {
            headers: {
              'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'accept-language': 'en-US,en;q=0.9',
              'sec-fetch-dest': 'document',
              'sec-fetch-mode': 'navigate',
              'sec-fetch-site': 'none',
              'upgrade-insecure-requests': '1',
            },
            redirect: 'follow',
            signal: AbortSignal.timeout(8000),
          });
          const html = await resp.text();

          // Facebook media pages embed page name in JSON — try those first
          if (!name && isFbMedia) {
            const patterns = [
              /"pageName":"([^"]{2,80})"/,
              /&quot;pageName&quot;:&quot;([^&]{2,80})&quot;/,
              /"username":"([^"]{2,80})"/,
              /"author":"([^"]{2,80})"/,
            ];
            for (const p of patterns) {
              const m = html.match(p);
              if (m && m[1] && !/^(login|guest|user|undefined)/i.test(m[1])) {
                name = m[1].replace(/_/g, ' ').trim();
                break;
              }
            }
          }

          const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
            || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
          const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i);
          let fetched = (ogTitle?.[1] || titleTag?.[1] || '').trim();

          // Facebook og:title looks like "PageName posted a video..." / "PageName - Home | Facebook"
          if (!name && platform === 'facebook' && fetched) {
            const m = fetched.match(/^(.{2,80}?)\s+(posted|is on|home|home\s*\|)/i);
            if (m) name = m[1].trim();
          }

          // Clean generic/login titles
          fetched = fetched
            .replace(/\s*[-–|]\s*(YouTube|Facebook|Instagram|TikTok)\s*$/i, '')
            .replace(/^(Log in|Sign up|Login|Welcome).*$/i, '')
            .replace(/^(Facebook|Instagram|TikTok)\s*[-–|].*$/i, '')
            .trim();

          // Use fetched name if it looks like a real name, else keep URL-derived
          // Only use fetched title if we don't already have a name (URL/pageName)
          if (!name && fetched.length >= 2 && fetched.length <= 80 && !/^(log in|sign up|error|undefined|null)/i.test(fetched)) {
            name = fetched;
          }
          if (name.length > 80) name = name.slice(0, 80);
        } catch (e) {
          // Fetch failed — URL-derived name is enough
        }

        return withCors(json({ platform, name }));
      }

      if (path === '/api/tasks' && req.method === 'GET') {
        const tasks = await listTasks(env.DB, gateUser);
        return withCors(json({ tasks }));
      }

      if (path === '/api/tasks' && req.method === 'POST') {
        const body = await readBody(req);
        const destErr =
          (await assertDestOwned(env.DB, gateUser, body.dest_platforms)) ||
          (await assertLoginOwned(env.DB, gateUser, body.login_id));
        if (destErr) return withCors(json({ error: destErr }, 400));
        body.user_id = gateUser.id;
        const task = await createTask(env.DB, body);
        return withCors(json({ task }, 201));
      }

      // ---- Per-task delivery rule (app send / raw-edited-both / social upload) ----
      const dRule = path.match(/^\/api\/tasks\/(\d+)\/delivery$/);
      if (dRule) {
        const id = Number(dRule[1]);
        const taskRow = await getTask(env.DB, id);
        if (!taskRow) return withCors(json({ error: 'not found' }, 404));
        if (!gateUser.is_admin && taskRow.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        if (req.method === 'GET') {
          const rule = await env.DB.prepare(
            `SELECT send_to_app, app_file, upload_social FROM task_delivery_rules WHERE task_id = ?`
          ).bind(id).first();
          return withCors(json({
            rule: rule || { send_to_app: 1, app_file: 'edited', upload_social: 1 },
          }));
        }
        if (req.method === 'PUT') {
          await ensureAppTables(env.DB);
          const body = await readBody(req);
          const send = body.send_to_app ? 1 : 0;
          const file = ['raw', 'edited', 'both'].includes(body.app_file) ? body.app_file : 'edited';
          const upload = body.upload_social === 0 || body.upload_social === false ? 0 : 1;
          await env.DB.prepare(
            `INSERT INTO task_delivery_rules
               (task_id, user_id, send_to_app, app_file, upload_social, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(task_id) DO UPDATE SET
               send_to_app=excluded.send_to_app, app_file=excluded.app_file,
               upload_social=excluded.upload_social, updated_at=excluded.updated_at`
          ).bind(id, gateUser.id, send, file, upload, now()).run();
          return withCors(json({
            rule: { send_to_app: send, app_file: file, upload_social: upload },
          }));
        }
      }

      if (path.startsWith('/api/tasks/') && req.method === 'PATCH') {
        const id = Number(path.split('/')[3]);
        const row = await getTask(env.DB, id);
        if (row && !gateUser.is_admin && row.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        const body = await readBody(req);
        if ('source_url' in body && !String(body.source_url || '').trim()) {
          return withCors(json({ error: 'source_url required' }, 400));
        }
        if ('dest_platforms' in body || 'login_id' in body) {
          const destErr =
            (await assertDestOwned(env.DB, gateUser, body.dest_platforms)) ||
            (await assertLoginOwned(env.DB, gateUser, body.login_id));
          if (destErr) return withCors(json({ error: destErr }, 400));
        }
        const task = await patchTask(env.DB, id, body);
        if (!task) return withCors(json({ error: 'not found' }, 404));
        return withCors(json({ task }));
      }

      if (path.startsWith('/api/tasks/') && req.method === 'DELETE') {
        const id = Number(path.split('/')[3]);
        const row = await getTask(env.DB, id);
        if (row && !gateUser.is_admin && row.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        const ok = await deleteTask(env.DB, id);
        return withCors(json({ ok }));
      }

      if (path.startsWith('/api/logins/') && path.endsWith('/refresh-token') && req.method === 'GET') {
        const id = Number(path.split('/')[3]);
        const login = await getLogin(env.DB, id, { withTokens: true });
        if (!login) return withCors(json({ error: 'not found' }, 404));
        if (!gateUser.is_admin && login.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        return withCors(json({ refresh_token: login.token?.refresh_token || null }));
      }

      if (path.startsWith('/api/logins/') && req.method === 'DELETE') {
        const id = Number(path.split('/')[3]);
        const login = await getLogin(env.DB, id);
        if (login && !gateUser.is_admin && login.user_id !== gateUser.id) {
          return withCors(json({ error: 'forbidden' }, 403));
        }
        const ok = await deleteLogin(env.DB, id);
        return withCors(json({ ok }));
      }

      if (path === '/api/youtube/login/start' && req.method === 'POST') {
        const body = await readBody(req);
        const state = crypto.randomUUID();
        // Remember who initiated so the public callback can attribute the login.
        await env.DB
          .prepare('INSERT OR REPLACE INTO oauth_states (state, user_id, created_at) VALUES (?, ?, ?)')
          .bind(state, gateUser.id, now())
          .run();
        env.DB.prepare('DELETE FROM oauth_states WHERE created_at < ?').bind(now() - 60 * 60 * 1000).run().catch(() => {});
        const auth_url = googleAuthUrl(env, state, body.client_id);
        return withCors(json({ auth_url, state }));
      }

      if (path === '/api/youtube/callback' && req.method === 'GET') {
        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state') || '';
        const err = url.searchParams.get('error');
        const clientId = url.searchParams.get('client_id') || null;
        const clientSecret = url.searchParams.get('client_secret') || null;

        // Redirect back to the app (same tab flow) instead of dead-end HTML.
        const appBase = (env.ALLOWED_ORIGIN && env.ALLOWED_ORIGIN !== '*')
          ? env.ALLOWED_ORIGIN
          : 'https://novaautomation.pages.dev';
        const redirectTo = (params, hash = 'youtube') =>
          Response.redirect(`${appBase}/?${params}#${hash}`, 302);

        if (err || !code) {
          return redirectTo(`yt=error&msg=${encodeURIComponent(err || 'no code')}`);
        }
        // Attribute the new login to the user who started the flow.
        const srow = await env.DB.prepare('SELECT user_id FROM oauth_states WHERE state = ?').bind(state).first();
        if (!srow) {
          return redirectTo('yt=error&msg=expired%20or%20unknown%20state');
        }
        env.DB.prepare('DELETE FROM oauth_states WHERE state = ?').bind(state).run().catch(() => {});
        try {
          const token = await exchangeCode(env, code, clientId, clientSecret);
          // Persist client creds with the login so runners don't depend on worker env fallback.
          token.client_id = clientId || env.YT_CLIENT_ID;
          token.client_secret = clientSecret || env.YT_CLIENT_SECRET;
          const channel = token.access_token ? await fetchChannelTitle(token.access_token) : null;
          const tokenJson = JSON.stringify(token);
          // Same channel re-connected by same user → refresh token in place (no duplicate row).
          const dup = channel
            ? await env.DB
                .prepare("SELECT id FROM logins WHERE provider = 'youtube' AND user_id = ? AND channel_title = ?")
                .bind(srow.user_id, channel)
                .first()
            : null;
          if (dup) {
            await env.DB
              .prepare('UPDATE logins SET token_json = ?, label = ? WHERE id = ?')
              .bind(tokenJson, channel, dup.id)
              .run();
            const ch = encodeURIComponent(channel);
            return redirectTo(`yt=connected&channel=${ch}&id=${dup.id}`);
          }
          const login = await saveLogin(env.DB, {
            provider: 'youtube',
            label: channel || 'YouTube channel',
            channel_title: channel,
            token,
            user_id: srow.user_id,
          });
          const ch = channel ? encodeURIComponent(channel) : '';
          return redirectTo(`yt=connected&channel=${ch}&id=${login.id}`);
        } catch (e) {
          return redirectTo(`yt=error&msg=${encodeURIComponent(e.message)}`);
        }
      }

      // ---- API keys + service settings ----
      if (path === '/api/keys' && req.method === 'GET') {
        return withCors(
          json({
            keys: await listApiKeys(env.DB, gateUser),
            services: Object.entries(API_SERVICES).map(([id, s]) => ({
              id,
              label: s.label,
              kind: s.kind || 'key',
              injected: !!s.env,
            })),
          })
        );
      }

      if (path === '/api/keys' && req.method === 'POST') {
        const res = await createApiKey(env.DB, gateUser, await readBody(req));
        if (res.error) return withCors(json({ error: res.error }, res.status || 400));
        return withCors(json({ keys: await listApiKeys(env.DB, gateUser) }, 201));
      }

      if (path.startsWith('/api/keys/') && path.endsWith('/check') && req.method === 'POST') {
        const kid = Number(path.split('/')[3]);
        const row = await env.DB
          .prepare('SELECT service, value FROM api_keys WHERE id = ? AND user_id = ?')
          .bind(kid, gateUser.id)
          .first();
        if (!row) return withCors(json({ error: 'not found' }, 404));

        const spec = API_SERVICES[row.service] || {};
        let status = 'active';
        let error = null;
        let meta = {};

        if (spec.kind === 'cookies') {
          const st = cookieStats(row.value);
          meta = st;
          if (!st.count) {
            status = 'invalid';
            error = 'no cookies found in the uploaded file';
          } else if (st.expired) {
            status = 'expired';
            error = `cookies expired on ${new Date(st.expires_at).toISOString().slice(0, 10)}`;
          }
        } else {
          const fmtErr = validateKey(row.service, row.value);
          if (fmtErr) {
            status = 'invalid';
            error = fmtErr;
          } else {
            const probe = await probeKey(row.service, row.value);
            if (!probe) {
              meta = { check: 'format only' };
            } else {
              meta = probe.meta || {};
              if (probe.ok) {
                status = 'active';
              } else {
                error = probe.error;
                const msg = String(probe.error || '');
                if (probe.status === 429 || /rate limit|quota|credit|too many/i.test(msg)) status = 'quota';
                else if (probe.status === 401 || probe.status === 403 || /expired|invalid|unauthor/i.test(msg)) status = 'expired';
                else status = 'error';
              }
            }
          }
        }

        const ts = now();
        await env.DB
          .prepare('UPDATE api_keys SET status = ?, last_error = ?, meta = ?, checked_at = ?, updated_at = ? WHERE id = ?')
          .bind(status, error, JSON.stringify(meta), ts, ts, kid)
          .run();
        return withCors(
          json({ ok: status === 'active', status, error: error || null, meta, keys: await listApiKeys(env.DB, gateUser) })
        );
      }

      if (path.startsWith('/api/keys/') && path.endsWith('/test') && req.method === 'POST') {
        const kid = Number(path.split('/')[3]);
        const row = await env.DB
          .prepare('SELECT service, value FROM api_keys WHERE id = ? AND user_id = ?')
          .bind(kid, gateUser.id)
          .first();
        if (!row) return withCors(json({ error: 'not found' }, 404));
        const err = validateKey(row.service, row.value);
        await env.DB
          .prepare('UPDATE api_keys SET status = ?, last_error = ?, updated_at = ? WHERE id = ?')
          .bind(err ? 'invalid' : 'active', err || null, now(), kid)
          .run();
        return withCors(json({ ok: !err, error: err || null, keys: await listApiKeys(env.DB, gateUser) }));
      }

      const kmatch = path.match(/^\/api\/keys\/(\d+)$/);
      if (kmatch && req.method === 'PATCH') {
        const res = await patchApiKey(env.DB, gateUser, Number(kmatch[1]), await readBody(req));
        if (res.error) return withCors(json({ error: res.error }, res.status || 400));
        return withCors(json({ keys: await listApiKeys(env.DB, gateUser) }));
      }

      if (kmatch && req.method === 'DELETE') {
        const gone = await deleteApiKey(env.DB, gateUser, Number(kmatch[1]));
        if (!gone) return withCors(json({ error: 'not found' }, 404));
        return withCors(json({ keys: await listApiKeys(env.DB, gateUser) }));
      }

      if (path === '/api/settings' && req.method === 'GET') {
        return withCors(
          json({
            settings: await readSettings(env.DB, gateUser),
            specs: {
              download_provider: SETTING_SPECS.download_provider.values,
              analyze_provider: SETTING_SPECS.analyze_provider.values,
              video_quality: [SETTING_SPECS.video_quality.min, SETTING_SPECS.video_quality.max],
              poll_min: [SETTING_SPECS.poll_min.min, SETTING_SPECS.poll_min.max],
              poll_max: [SETTING_SPECS.poll_max.min, SETTING_SPECS.poll_max.max],
            },
          })
        );
      }

      if (path === '/api/settings' && req.method === 'PUT') {
        const body = await readBody(req);
        if ('poll_min' in body || 'poll_max' in body) {
          const cur = await readSettings(env.DB, gateUser);
          const mn = 'poll_min' in body ? Number(body.poll_min) : cur.poll_min ?? 8;
          const mx = 'poll_max' in body ? Number(body.poll_max) : cur.poll_max ?? 12;
          if (Number.isFinite(mn) && Number.isFinite(mx) && mn > mx) {
            return withCors(json({ error: 'poll_min cannot be greater than poll_max' }, 400));
          }
        }
        const res = await writeSettings(env.DB, gateUser, body);
        if (res.error) return withCors(json({ error: res.error }, res.status || 400));
        return withCors(json({ saved: res.saved, settings: await readSettings(env.DB, gateUser) }));
      }

      // ---- Internal API (CI runner) ----
      if (path.startsWith('/api/internal/')) {
        if (!checkInternal(req, env)) return withCors(json({ error: 'unauthorized' }, 401));

        // ---- Internal: CI posts a Catbox delivery -> push to all user devices ----
      if (path === '/api/internal/deliveries' && req.method === 'POST') {
        const body = await readBody(req);
        const catboxUrl = String(body.catbox_url || '').trim();
        const fileName = String(body.file_name || '').trim();
        if (!/^https?:\/\/(files\.catbox\.moe\/|tmpfiles\.org\/dl\/|github\.com\/[^/]+\/[^/]+\/releases\/download\/)/i.test(catboxUrl)) {
          return withCors(json({ error: 'invalid file url' }, 400));
        }
        const owner = await adminOwner(env.DB);
        if (!owner) return withCors(json({ error: 'no owner' }, 400));
        const uidRaw = Number(body.user_id);
        const userId = Number.isFinite(uidRaw) && uidRaw > 0 ? uidRaw : owner.id;
        const t = now();
        const res = await env.DB.prepare(
          `INSERT INTO deliveries
             (user_id, video_id, task_id, platform, source_url, title, file_name,
              catbox_url, mime, size_bytes, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
        ).bind(
          userId,
          Number(body.video_id) || null,
          Number(body.task_id) || null,
          String(body.platform || ''),
          String(body.source_url || ''),
          String(body.title || ''),
          fileName || catboxUrl.split('/').pop(),
          catboxUrl,
          String(body.mime || 'video/mp4'),
          Number(body.size_bytes) || 0,
          t
        ).run();
        const id = res.meta?.last_row_id;
        const delivery = {
          id, user_id: userId,
          video_id: Number(body.video_id) || null,
          title: body.title, file_name: fileName,
          catbox_url: catboxUrl, platform: body.platform, size_bytes: Number(body.size_bytes) || 0,
        };
        const push = await pushDeliveryToUser(env.DB, env, delivery);
        if (push.sent) {
          await env.DB.prepare('UPDATE deliveries SET pushed_at=? WHERE id=?').bind(now(), id).run();
        }
        return withCors(json({ ok: true, id, push }, push.sent ? 201 : 202));
      }

      // ---- Internal: re-push every pending delivery (no device needed earlier) ----
      if (path === '/api/internal/deliveries/push-pending' && req.method === 'POST') {
        const rows = await env.DB.prepare(
          `SELECT * FROM deliveries WHERE status = 'pending' ORDER BY id ASC LIMIT 100`
        ).all();
        let pushed = 0;
        const errors = [];
        for (const d of (rows.results || [])) {
          try {
            const out = await pushDeliveryToUser(env.DB, env, d);
            if (out.sent > 0) {
              await env.DB.prepare('UPDATE deliveries SET pushed_at = ? WHERE id = ?').bind(now(), d.id).run();
              pushed++;
            } else {
              errors.push(`id ${d.id}: ${out.error || 'no device'}`);
            }
          } catch (exc) {
            errors.push(`id ${d.id}: ${exc?.message || String(exc)}`);
          }
        }
        return withCors(json({
          ok: true, total: (rows.results || []).length, pushed, errors,
        }));
      }

      if (path === '/api/internal/keys/env' && req.method === 'GET') {
          const uid = url.searchParams.get('user_id');
          const owner = uid ? { id: Number(uid) } : await adminOwner(env.DB);
          if (!owner) return withCors(json({ env: {}, settings: {} }));
          return withCors(json(await keysEnvFor(env.DB, owner)));
        }

        if (path === '/api/internal/config' && req.method === 'GET') {
          const owner = await adminOwner(env.DB);
          if (!owner) return withCors(json({}));
          const s = await readSettings(env.DB, owner, { revealSecrets: true });
          await ensureAppTables(env.DB);
          const ytRow = await env.DB
            .prepare(
              "SELECT value FROM api_keys WHERE user_id = ? AND service = 'youtube' AND enabled = 1 ORDER BY priority, id LIMIT 1"
            )
            .bind(owner.id)
            .first();
          return withCors(
            json({
              yt_cookies: ytRow?.value || s.yt_cookies || null,
              poll_min: s.poll_min ?? null,
              poll_max: s.poll_max ?? null,
              max_secs: s.max_secs ?? null,
              download_provider: s.download_provider || null,
              analyze_provider: s.analyze_provider || null,
            })
          );
        }

        if (path === '/api/internal/keys/report' && req.method === 'POST') {
          const body = await readBody(req);
          const service = String(body.service || '');
          if (!API_SERVICES[service]) return withCors(json({ error: 'unknown service' }, 400));
          const owner = await adminOwner(env.DB);
          if (!owner) return withCors(json({ ok: false }));
          const rows = await env.DB
            .prepare(
              'SELECT id FROM api_keys WHERE user_id = ? AND service = ? AND enabled = 1 ORDER BY priority, id'
            )
            .bind(owner.id, service)
            .all();
          const row = (rows.results || [])[Number(body.index)];
          if (!row) return withCors(json({ ok: false }));
          const ok = !!body.ok;
          const msg = String(body.error || '').slice(0, 200);
          let status = 'active';
          if (!ok) {
            if (/429|rate limit|quota|credit|too many/i.test(msg)) status = 'quota';
            else if (/401|403|expired|invalid|unauthor/i.test(msg)) status = 'expired';
            else status = 'error';
          }
          await env.DB
            .prepare(
              `UPDATE api_keys SET used_count = used_count + 1, last_used = ?,
                      status = ?, last_error = ?, checked_at = ?, updated_at = ? WHERE id = ?`
            )
            .bind(now(), status, ok ? null : msg, now(), now(), row.id)
            .run();
          return withCors(json({ ok: true }));
        }

        if (path === '/api/internal/tasks' && req.method === 'GET') {
          const tasks = (await listTasks(env.DB)).filter((t) => t.status === 'active');
          // Attach per-task delivery rules so the CI pipeline knows:
          // send to app? raw/edited/both? upload to social platforms?
          const rules = await env.DB.prepare(
            'SELECT task_id, send_to_app, app_file, upload_social FROM task_delivery_rules'
          ).all();
          const byId = new Map((rules.results || []).map((r) => [r.task_id, r]));
          for (const t of tasks) {
            const r = byId.get(t.id);
            t.delivery = r || { send_to_app: 1, app_file: 'edited', upload_social: 1 };
          }
          return withCors(json({ tasks }));
        }

        // Internal task PATCH — pollers (poll.py / fastpoll.py) run with x-token only.
        const itaskPatch = path.match(/^\/api\/internal\/tasks\/(\d+)$/);
        if (itaskPatch && req.method === 'PATCH') {
          const id = Number(itaskPatch[1]);
          const body = await readBody(req);
          const task = await patchTask(env.DB, id, body);
          if (!task) return withCors(json({ error: 'not found' }, 404));
          return withCors(json({ task }));
        }

        // Manual jobs — peek at next queued job (no status change; runner claims via POST claim)
        if (path === '/api/internal/manual/next' && req.method === 'GET') {
          const job = await env.DB.prepare('SELECT * FROM manual_jobs WHERE status = ? ORDER BY id ASC LIMIT 1').bind('queued').first();
          return withCors(json({ job: job || null }));
        }

        // Atomic claim: queued -> processing (only one runner wins).
        // Also recovers stale processing jobs (stuck > 30 min, e.g. old fastpoll or dead runner).
        const manualClaim = path.match(/^\/api\/internal\/manual\/(\d+)\/claim$/);
        if (manualClaim && req.method === 'POST') {
          const id = Number(manualClaim[1]);
          const staleCutoff = now() - 30 * 60 * 1000;
          const res = await env.DB
            .prepare(
              "UPDATE manual_jobs SET status = 'processing', updated_at = ? WHERE id = ? AND (status = 'queued' OR (status = 'processing' AND updated_at < ?))"
            )
            .bind(now(), id, staleCutoff)
            .run();
          const claimed = (res.meta?.changes || 0) > 0;
          const job = await env.DB.prepare('SELECT * FROM manual_jobs WHERE id = ?').bind(id).first();
          return withCors(json({ claimed, job: job || null }));
        }

        // Diagnostic: verify this worker can dispatch GitHub workflows.
        if (path === '/api/internal/diag/dispatch' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}));
          const file = body.file === 'process.yml' ? 'process.yml' : 'check.yml';
          try {
            await dispatchWorkflow(env, file, body.inputs || {});
            return withCors(json({ ok: true, file }));
          } catch (e) {
            return withCors(json({ ok: false, file, error: e.message || String(e) }), 500);
          }
        }

        // Fetch a specific manual job by id (no status change)
        const manualGet = path.match(/^\/api\/internal\/manual\/(\d+)$/);
        if (manualGet && req.method === 'GET') {
          const id = Number(manualGet[1]);
          const job = await env.DB.prepare('SELECT * FROM manual_jobs WHERE id = ?').bind(id).first();
          if (!job) return withCors(json({ error: 'not found' }, 404));
          return withCors(json({ job }));
        }

        // Update manual job status
        const manualPatch = path.match(/^\/api\/internal\/manual\/(\d+)$/);
        if (manualPatch && req.method === 'PATCH') {
          const id = Number(manualPatch[1]);
          const body = await readBody(req);
          const fields = [];
          const vals = [];
          for (const k of ['status', 'result', 'error', 'title']) {
            if (k in body) {
              fields.push(`${k} = ?`);
              vals.push(k === 'result' || k === 'error' ? JSON.stringify(body[k]) : body[k]);
            }
          }
          if (fields.length) {
            vals.push(now(), id);
            await env.DB.prepare(`UPDATE manual_jobs SET ${fields.join(', ')}, updated_at = ? WHERE id = ?`).bind(...vals).run();
          }
          // Link-ingest jobs: report completion back to the sender's API.
          if (body.status === 'done' || body.status === 'failed') {
            cctx.waitUntil(reportIngest(env, id));
          }
          const job = await env.DB.prepare('SELECT * FROM manual_jobs WHERE id = ?').bind(id).first();
          return withCors(json({ job }));
        }

        if (path === '/api/internal/videos/next' && req.method === 'GET') {
          const video = await nextPendingVideo(env.DB);
          return withCors(json({ video: video || null }));
        }

        if (/^\/api\/internal\/videos\/\d+$/.test(path) && req.method === 'GET') {
          const id = Number(path.split('/')[4]);
          const video = await getVideo(env.DB, id);
          if (!video) return withCors(json({ error: 'not found' }, 404));
          return withCors(json({ video }));
        }

        if (path === '/api/internal/videos' && req.method === 'POST') {
          const body = await readBody(req);
          const result = await addVideo(env.DB, body);
          // New video -> trigger GH process immediately (fastpoll only detects).
          let dispatched = false;
          if (result.created && result.video) {
            try {
              dispatched = await dispatchProcess(env, { video_ids: String(result.video.id) });
              if (dispatched) {
                await env.DB.prepare('UPDATE videos SET dispatched_at = ? WHERE id = ?')
                  .bind(now(), result.video.id).run().catch(() => {});
                result.video.dispatched_at = now();
              }
            } catch (e) {
              console.log('gh dispatch failed for video', result.video.id, e && e.message);
            }
            console.log('gh dispatch video', result.video.id, dispatched ? 'ok' : 'failed');
          }
          result.dispatched = dispatched;
          return withCors(json(result, result.created ? 201 : 200));
        }

        if (path.startsWith('/api/internal/videos/') && req.method === 'PATCH') {
          const id = Number(path.split('/')[4]);
          const body = await readBody(req);
          const video = await patchVideo(env.DB, id, body);
          return withCors(json({ video }));
        }

        if (path === '/api/internal/logins/env' && req.method === 'GET') {
          // Return usable YouTube login as YT_* env for the runner.
          // ?user_id=N → that user's login; otherwise prefer an admin-owned login.
          const uid = url.searchParams.get('user_id');
          let logins = await listLogins(env.DB, { withTokens: true });
          if (uid) {
            logins = logins.filter((l) => l.user_id === Number(uid));
          } else {
            try {
              const admins = await env.DB.prepare('SELECT id FROM users WHERE is_admin = 1').all();
              const adminIds = new Set((admins.results || []).map((r) => r.id));
              const adminLogin = logins.find((l) => adminIds.has(l.user_id));
              if (adminLogin) logins = [adminLogin, ...logins.filter((l) => l !== adminLogin)];
            } catch { /* keep order */ }
          }
          const yt = logins.find((l) => l.provider === 'youtube' && l.token?.refresh_token);
          return withCors(
            json({
              YT_REFRESH_TOKEN: yt?.token?.refresh_token || null,
              YT_CLIENT_ID: yt?.token?.client_id || env.YT_CLIENT_ID || null,
              YT_CLIENT_SECRET: yt?.token?.client_secret || env.YT_CLIENT_SECRET || null,
              login_id: yt?.id || null,
            })
          );
        }

        if (/^\/api\/internal\/logins\/\d+$/.test(path) && req.method === 'GET') {
          const id = Number(path.split('/')[4]);
          const login = await getLogin(env.DB, id, { withTokens: true });
          if (!login) return withCors(json({ error: 'not found' }, 404));
          return withCors(json({ login }));
        }

        if (path === '/api/internal/accounts/env' && req.method === 'GET') {
          // Return active social cookies for the pipeline runner (?user_id=N to scope).
          // No uid → admin-owned accounts only (never another user's cookies).
          const uid = url.searchParams.get('user_id');
          let accounts;
          if (uid) {
            accounts = await listAccounts(env.DB, { id: Number(uid), is_admin: 0 });
          } else {
            const adm = await env.DB.prepare('SELECT id FROM users WHERE is_admin = 1 ORDER BY id LIMIT 1').first();
            accounts = adm ? await listAccounts(env.DB, { id: adm.id, is_admin: 0 }) : [];
          }
          const result = {};
          for (const a of accounts) {
            if (a.status !== 'active') continue;
            const row = await env.DB.prepare('SELECT cookies FROM accounts WHERE id = ?').bind(a.id).first();
            if (!row) continue;
            if (!result[a.platform]) result[a.platform] = [];
            let cookies;
            try { cookies = JSON.parse(row.cookies); } catch { cookies = row.cookies; }
            result[a.platform].push({ id: a.id, username: a.username, proxy: a.proxy || '', country: a.country || '', cookies });
          }
          return withCors(json(result));
        }

        if (path === '/api/internal/accounts/cookies' && req.method === 'GET') {
          // Return cookies for a specific platform (?user_id=N to scope).
          // No uid → admin-owned account only (never another user's cookies).
          const platform = url.searchParams.get('platform') || '';
          const uid = url.searchParams.get('user_id');
          let cookies = null;
          if (uid) {
            const row = await env.DB
              .prepare("SELECT cookies FROM accounts WHERE platform = ? AND status = 'active' AND user_id = ? ORDER BY id DESC LIMIT 1")
              .bind(platform, Number(uid))
              .first();
            if (row) { try { cookies = JSON.parse(row.cookies); } catch { cookies = row.cookies; } }
          } else {
            const adm = await env.DB.prepare('SELECT id FROM users WHERE is_admin = 1 ORDER BY id LIMIT 1').first();
            if (adm) {
              const row = await env.DB
                .prepare("SELECT cookies FROM accounts WHERE platform = ? AND status = 'active' AND user_id = ? ORDER BY id DESC LIMIT 1")
                .bind(platform, adm.id)
                .first();
              if (row) { try { cookies = JSON.parse(row.cookies); } catch { cookies = row.cookies; } }
            }
          }
          if (!cookies) return withCors(json({ error: 'no cookies for platform' }, 404));
          return withCors(json({ platform, cookies }));
        }

        // Cookies by specific account ID
        const acctCookiesMatch = path.match(/^\/api\/internal\/accounts\/(\d+)\/cookies$/);
        if (acctCookiesMatch && req.method === 'GET') {
          const acctId = Number(acctCookiesMatch[1]);
          const row = await env.DB.prepare('SELECT cookies, username, proxy, country FROM accounts WHERE id = ?').bind(acctId).first();
          if (!row) return withCors(json({ error: 'account not found' }, 404));
          let cookies;
          try { cookies = JSON.parse(row.cookies); } catch { cookies = row.cookies; }
          return withCors(json({ id: acctId, cookies, username: row.username || '', proxy: row.proxy || '', country: row.country || '' }));
        }
      }

      return withCors(json({ error: 'not found' }, 404));
    } catch (e) {
      return withCors(json({ error: e.message || 'server error' }, 500));
    }
  },
};
