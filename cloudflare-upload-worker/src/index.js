// NOVA Cloudflare Upload Worker — receiver + dispatch scaffolding.
//
// Receives video + metadata + photos. NOT a complete uploader.
// Full official APIs + external runner + Snapchat are separate.
//
// Env:
//   UPLOAD_TOKEN            shared bearer / x-token
//   MEDIA_BUCKET            R2 bucket
//   R2_PUBLIC_BASE          public R2 base URL
//   CALLBACK_URL            default callback URL
//   CALLBACK_TOKEN          default callback token
//   FACEBOOK_PAGE_ID        Facebook page id
//   FACEBOOK_PAGE_TOKEN     Facebook page token
//   YT_REFRESH_TOKEN        YouTube refresh token
//   YT_CLIENT_ID            YouTube OAuth client id
//   YT_CLIENT_SECRET        YouTube OAuth client secret
//   TIKTOK_ACCESS_TOKEN     TikTok OAuth access token
//   TIKTOK_PRIVACY_LEVEL    TikTok privacy
//   INSTAGRAM_USER_ID       Instagram professional account id
//   INSTAGRAM_ACCESS_TOKEN  Instagram access token
//   SNAPCHAT_ACCESS_TOKEN   reserved; not implemented
//   PROXY_URL               external runner proxy; Worker fetch cannot use arbitrary proxy
//   FINGERPRINT_MODE        external runner; not Worker

const PLATFORMS = new Set(['youtube', 'tiktok', 'facebook', 'instagram', 'snapchat']);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function now() { return Date.now(); }
function id() { return `${now()}-${crypto.randomUUID()}`; }

function auth(req, env) {
  const token = req.headers.get('x-token') || (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (env.UPLOAD_TOKEN && token !== env.UPLOAD_TOKEN) return false;
  return true;
}

async function readBody(req) {
  const ct = req.headers.get('content-type') || '';
  if (ct.includes('multipart/form-data') || ct.includes('application/x-www-form-urlencoded')) {
    const fd = await req.formData();
    return { form: fd, json: null };
  }
  return { form: null, json: await req.json().catch(() => ({})) };
}

function pick(obj, key, fallback = null) {
  if (!obj) return fallback;
  return obj[key] == null || obj[key] === '' ? fallback : obj[key];
}

function normalizeMetadata(raw = {}) {
  const tags = [...new Set((raw.tags || []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))].slice(0, 15);
  const hashtags = [...new Set((raw.hashtags || []).map((h) => {
    const s = String(h || '').trim();
    return s.startsWith('#') ? s : `#${s.replace(/^#+/, '')}`;
  }).filter((h) => h.length > 1))].slice(0, 5);
  return {
    title: String(raw.title || '').trim().slice(0, 100),
    description: String(raw.description || '').trim().slice(0, 5000),
    caption: String(raw.caption || raw.title || '').trim().slice(0, 2200),
    tags,
    hashtags,
    platforms: Array.isArray(raw.platforms) ? raw.platforms.filter((p) => PLATFORMS.has(p)) : [],
  };
}

async function putToR2(bucket, key, file, metadata = {}) {
  if (!bucket || !file || typeof file === 'string') return null;
  const arrayBuffer = await file.arrayBuffer();
  await bucket.put(key, arrayBuffer, {
    httpMetadata: { contentType: file.type || metadata.contentType || 'application/octet-stream' },
    customMetadata: metadata,
  });
  return key;
}

async function report(callbackUrl, callbackToken, payload) {
  if (!callbackUrl) return { sent: false };
  try {
    const r = await fetch(callbackUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(callbackToken ? { 'x-token': callbackToken, authorization: `Bearer ${callbackToken}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    return { sent: true, status: r.status };
  } catch (e) {
    return { sent: false, error: String(e.message || e) };
  }
}

async function uploadOfficial(platform, job, env) {
  // Intentionally explicit: not claiming official upload until APIs are wired.
  // FB existing NOVA has Facebook Graph reels. YouTube existing NOVA has
  // resumable upload. TikTok existing NOVA uses browser; official Content
  // Posting API is NOT wired here. Instagram needs public R2 URL + two-step.
  // Snapchat needs official Content Creation/Kit API review.
  return { platform, success: false, status: 'not_implemented', note: `${platform} official upload not implemented in scaffold` };
}

async function processJob(job, env, callbackUrl, callbackToken) {
  const results = [];
  for (const platform of job.metadata.platforms || []) {
    try {
      results.push(await uploadOfficial(platform, job, env));
    } catch (e) {
      results.push({ platform, success: false, error: String(e.message || e) });
    }
  }
  const payload = { job_id: job.id, status: 'completed', results, updated_at: now(), video_key: job.video_key, photos: job.photos || [] };
  await report(callbackUrl || env.CALLBACK_URL, callbackToken || env.CALLBACK_TOKEN, payload);
  return payload;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    if (req.method === 'OPTIONS') return json({ ok: true });
    if (req.method === 'GET' && url.pathname === '/health') return json({ ok: true, service: 'nova-cloudflare-upload-worker' });
    if (!auth(req, env)) return json({ error: 'unauthorized' }, 401);

    // API upload dispatch: Worker cannot use your proxy directly (Workers egress
    // from Cloudflare IPs). So the Worker only RECEIVES the API call and dispatches
    // the GitHub runner, which uploads through NOVA_PROXY — same UK IP as
    // detection/download. POST { video_ids | manual_job_id, workflow? }
    if (req.method === 'POST' && (url.pathname === '/dispatch' || url.pathname === '/api/dispatch')) {
      const body = await req.json().catch(() => ({}));
      const token = env.GH_TOKEN;
      const repo = env.GH_REPO || 'asifali-git/novaautomation';
      const workflow = String(body.workflow || 'process.yml');
      if (!token) return json({ error: 'GH_TOKEN not set' }, 500);
      const inputs = {};
      if (body.video_ids) inputs.video_ids = String(body.video_ids);
      if (body.manual_job_id) inputs.manual_job_id = String(body.manual_job_id);
      if (Object.keys(inputs).length === 0) return json({ error: 'video_ids or manual_job_id required' }, 400);
      const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'nova-cloudflare-upload-worker',
        },
        body: JSON.stringify({ ref: 'master', inputs }),
      });
      if (!r.ok) {
        const t = await r.text().catch(() => '');
        return json({ error: `gh ${r.status}`, detail: t.slice(0, 200) }, 502);
      }
      return json({ ok: true, workflow, inputs, egress: 'github-runner-via-NOVA_PROXY' }, 202);
    }

    if (req.method === 'POST' && (url.pathname === '/upload' || url.pathname === '/api/upload')) {
      const { form, json: body } = await readBody(req);
      const src = form || body || {};
      const jobId = id();
      let metadataRaw = {};
      try {
        metadataRaw = typeof src.metadata === 'string' ? JSON.parse(src.metadata) : (src.metadata || src);
      } catch {
        return json({ error: 'metadata must be valid JSON' }, 400);
      }
      const metadata = normalizeMetadata(metadataRaw || {});
      const requestedPlatforms = String(pick(form, 'platforms') || pick(body, 'platforms') || metadataRaw.platforms || '').split(',');
      if (requestedPlatforms.length) metadata.platforms = requestedPlatforms.map((x) => String(x).trim()).filter((p) => PLATFORMS.has(p));
      const platformsRaw = metadataRaw.platforms || src.platforms;
      if (Array.isArray(platformsRaw)) metadata.platforms = platformsRaw.filter((p) => PLATFORMS.has(p));
      if (metadata.platforms.length === 0) metadata.platforms = ['facebook'];

      const photos = [];
      let videoKey = null;
      if (form) {
        const video = form.get('video') || form.get('file');
        if (video && typeof video !== 'string') {
          videoKey = await putToR2(env.MEDIA_BUCKET, `${jobId}/video.mp4`, video, { job_id: jobId });
        }
        const photoList = [...form.getAll('photos'), ...form.getAll('photo'), ...form.getAll('images')].filter((f) => f && typeof f !== 'string');
        for (let i = 0; i < photoList.length; i++) {
          const key = await putToR2(env.MEDIA_BUCKET, `${jobId}/photo-${i}.jpg`, photoList[i], { job_id: jobId });
          if (key) photos.push(key);
        }
      } else if (Array.isArray(body.photos)) {
        for (const p of body.photos) photos.push(String(p));
      }

      const job = {
        id: jobId,
        video_key: videoKey || body?.video_url || body?.videoUrl || null,
        photos,
        metadata,
        source: { contentType: req.headers.get('content-type') || '' },
        created_at: now(),
      };
      const callbackUrl = pick(form, 'callback_url') || pick(body, 'callback_url') || pick(metadataRaw, 'callback_url');
      const callbackToken = pick(form, 'callback_token') || pick(body, 'callback_token') || pick(metadataRaw, 'callback_token');
      const requested = processJob(job, env, callbackUrl, callbackToken);
      if (ctx && ctx.waitUntil) ctx.waitUntil(requested); else await requested;
      return json({ job_id: jobId, status: 'queued', video_key: job.video_key, photos, metadata }, 202);
    }

    return json({ error: 'not found' }, 404);
  },
};
