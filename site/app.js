/* ===== NOVA — Frontend Logic ===== */

const WORKER = 'https://novaautomation.asifaliasmr05.workers.dev';
const FASTPOLL = 'https://novapoll.onrender.com';
const $ = id => document.getElementById(id);

/* ===== API ===== */
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const token = localStorage.getItem('nova_session');
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const resp = await fetch(WORKER + path, { ...opts, headers });
  if (resp.status === 401 && !path.startsWith('/api/auth/')) {
    localStorage.removeItem('nova_session');
    showAuth();
    throw new Error('Session expired — please log in again');
  }
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${resp.status}`);
  }
  return resp.json();
}

/* ===== Toast ===== */
const TOAST_MAX = 4;
function toast(msg, type = 'ok') {
  const wrap = $('toasts');
  if (!wrap) return;
  while (wrap.children.length >= TOAST_MAX) wrap.firstElementChild.remove();

  const el = document.createElement('div');
  el.className = `toast ${type === 'err' ? 'err' : 'ok'}`;

  const icon = document.createElement('span');
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = type === 'ok' ? '✓' : '✕';

  const text = document.createElement('span');
  text.className = 'toast-msg';
  text.textContent = String(msg ?? '');

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Dismiss notification');
  close.textContent = '×';

  el.append(icon, text, close);
  wrap.appendChild(el);

  let hideTimer, removeTimer;
  const dismiss = () => {
    clearTimeout(hideTimer);
    clearTimeout(removeTimer);
    el.classList.add('out');
    removeTimer = setTimeout(() => el.remove(), 300);
  };
  const start = () => { clearTimeout(hideTimer); hideTimer = setTimeout(dismiss, 4200); };
  const pause = () => clearTimeout(hideTimer);

  close.addEventListener('click', dismiss);
  el.addEventListener('mouseenter', pause);
  el.addEventListener('mouseleave', start);
  el.addEventListener('focusin', pause);
  el.addEventListener('focusout', start);
  start();
}

/* ===== Load states: distinguish "loading" / "failed" / "genuinely empty" ===== */
function resetEmpty(el) {
  if (!el) return;
  if (el.dataset.origHtml === undefined) {
    el.dataset.origHtml = el.innerHTML;
    el.dataset.origClass = el.className;
  }
  if (el.dataset.state === 'error') {
    el.innerHTML = el.dataset.origHtml;
    el.className = el.dataset.origClass;
    delete el.dataset.state;
  }
}

function showLoadError(el, message, retry, table) {
  if (!el) { toast(message, 'err'); return; }
  resetEmpty(el);
  el.dataset.state = 'error';
  el.className = 'empty-state error';
  el.style.display = '';
  if (table) table.style.display = 'none';
  el.innerHTML = '';

  const icon = document.createElement('div');
  icon.className = 'empty-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = '⚠';

  const p = document.createElement('p');
  p.textContent = message;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn ghost sm state-retry';
  btn.textContent = 'Try again';
  btn.addEventListener('click', () => {
    resetEmpty(el);
    if (table) table.style.display = '';
    retry?.();
  });

  el.append(icon, p, btn);
}

function startLoad(el) {
  if (!el) return;
  resetEmpty(el);
  el.classList.add('is-loading');
}

function endLoad(el) {
  el?.classList.remove('is-loading');
}

/* ===== Navigation ===== */
const sidebar = $('sidebar');
const overlay = $('sidebar-overlay');

$('hamburger')?.addEventListener('click', () => {
  sidebar.classList.toggle('open');
  overlay.classList.toggle('open');
  $('hamburger').setAttribute('aria-expanded', String(sidebar.classList.contains('open')));
});
overlay?.addEventListener('click', closeSidebar);
function closeSidebar() {
  sidebar.classList.remove('open');
  overlay.classList.remove('open');
  $('hamburger')?.setAttribute('aria-expanded', 'false');
}

/* ===== Modal controller — Escape, focus trap, body lock, focus restore ===== */
const MODAL_CLOSE = {
  'modal-add': () => closeModal(),
  'modal-edit-source': () => closeEditSource(),
  'modal-analytics': () => closeAnalytics(),
  'modal-update-cookies': () => closeUpdateCookies(),
};
let modalReturnFocus = null;

function openModalEl(el) {
  if (!el || el.classList.contains('open')) return;
  modalReturnFocus = document.activeElement;
  el.classList.add('open');
  document.body.classList.add('modal-open');
  requestAnimationFrame(() => {
    const dlg = el.querySelector('[role="dialog"]') || el;
    const target = dlg.querySelector('[autofocus]')
      || dlg.querySelector('input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])')
      || dlg;
    target.focus({ preventScroll: true });
  });
}

function closeModalEl(el) {
  if (!el || !el.classList.contains('open')) return;
  el.classList.remove('open');
  if (document.querySelector('.modal-overlay.open')) return;
  document.body.classList.remove('modal-open');
  const back = modalReturnFocus;
  modalReturnFocus = null;
  if (back && document.contains(back)) back.focus({ preventScroll: true });
}

function visibleFocusables(root) {
  return [...root.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )].filter(el => el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement);
}

document.addEventListener('keydown', e => {
  const open = document.querySelector('.modal-overlay.open');
  if (e.key === 'Escape') {
    if (open) {
      const fn = MODAL_CLOSE[open.id];
      if (fn) { e.preventDefault(); fn(); }
      return;
    }
    if (sidebar?.classList.contains('open')) {
      closeSidebar();
      $('hamburger')?.focus();
    }
    return;
  }
  if (e.key !== 'Tab' || !open) return;
  const dlg = open.querySelector('[role="dialog"]') || open;
  const items = visibleFocusables(dlg);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0];
  const last = items[items.length - 1];
  if (!dlg.contains(document.activeElement)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});

document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    switchView(btn.dataset.view);
    closeSidebar();
  });
});

document.querySelectorAll('[data-goto]').forEach(btn => {
  btn.addEventListener('click', () => {
    switchView(btn.dataset.goto);
    closeSidebar();
  });
});

// Hash-based routing for back/forward button support
function switchView(name, skipHash = false) {
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
  if (!skipHash) {
    history.pushState({ view: name }, '', `#${name}`);
  }
  if (name === 'dashboard') { loadDashboard(); loadLive(); }
  if (name === 'sources') loadTasks();
  if (name === 'activity') loadVideos();
  if (name === 'youtube') loadYouTube();
  if (name === 'social') loadSocial();
  if (name === 'quick') { populateQuickDropdowns(); $('q-progress-card').style.display = 'none'; $('q-submit').disabled = false; $('q-submit').textContent = '⚡ Start Upload'; }
  if (name === 'manual') loadManualJobs();
  if (name === 'settings') loadSettings();
}

// Handle browser back/forward
window.addEventListener('popstate', (e) => {
  const view = e.state?.view || location.hash.slice(1) || 'dashboard';
  switchView(view, true);
});

// On load: restore view from hash
function initRoute() {
  const view = location.hash.slice(1) || 'dashboard';
  const valid = ['dashboard', 'sources', 'activity', 'youtube', 'social', 'quick', 'manual'];
  switchView(valid.includes(view) ? view : 'dashboard', true);
}

/* ===== Clock ===== */
setInterval(() => {
  $('clock').textContent = new Date().toLocaleTimeString('en-GB');
}, 1000);

/* ===== Platform detection ===== */
function detectPlatformClient(url) {
  const u = url.toLowerCase();
  if (u.includes('youtube.com') || u.includes('youtu.be')) return 'youtube';
  if (u.includes('tiktok.com')) return 'tiktok';
  if (u.includes('instagram.com')) return 'instagram';
  if (u.includes('facebook.com') || u.includes('fb.com') || u.includes('fb.watch')) return 'facebook';
  if (u.includes('bilibili.com') || u.includes('b23.tv')) return 'bilibili';
  if (u.includes('douyin.com')) return 'douyin';
  return '';
}

const PLATFORM_META = {
  youtube:   { icon: '▶', label: 'YouTube',   cls: 'yt' },
  tiktok:    { icon: '♪', label: 'TikTok',     cls: 'tt' },
  instagram: { icon: '📷', label: 'Instagram',  cls: 'ig' },
  facebook:  { icon: 'f',  label: 'Facebook',   cls: 'fb' },
  bilibili:  { icon: '📺', label: 'Bilibili',   cls: 'bili' },
  douyin:    { icon: '♪',  label: 'Douyin',     cls: 'dy' },
};

/* ===== Cookie auto-detect ===== */
function detectCookieFormat(text, filename) {
  const ext = (filename || '').split('.').pop().toLowerCase();

  // Try JSON first
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return { format: 'json', data: parsed };
    if (typeof parsed === 'object' && parsed !== null) {
      if (parsed.__format === 'pickle') return { format: 'pickle', data: parsed };
      return { format: 'json', data: parsed };
    }
  } catch (_) {}

  // Netscape (tab-separated lines)
  const lines = text.split('\n').filter(l => l.trim());
  const tabLines = lines.filter(l => l.split('\t').length >= 6);
  if (tabLines.length > 0) {
    return { format: 'netscape', data: text };
  }

  // Pickle file by extension
  if (ext === 'pkl') {
    return { format: 'pickle', data: text };
  }

  return { format: 'unknown', data: text };
}

/* ===== Kokoro voiceover languages (task add form) ===== */
const KOKORO_LANGS = [
  { label: '🇺🇸 American English', female: 'af_heart',   male: 'am_michael' },
  { label: '🇬🇧 British English',  female: 'bf_alice',   male: 'bm_daniel'  },
  { label: '🇪🇸 Spanish',          female: 'ef_dora',    male: 'em_antonio' },
  { label: '🇫🇷 French',           female: 'ff_siwis',   male: 'fm_sarcastic' },
  { label: '🇮🇳 Hindi',            female: 'hf_alpha',   male: 'hm_pritam'  },
  { label: '🇮🇹 Italian',          female: 'if_sara',    male: 'im_nicola'  },
  { label: '🇯🇵 Japanese',         female: 'jf_alpha',   male: 'jm_kumo'    },
  { label: '🇧🇷 Portuguese (BR)',  female: 'pf_dora',    male: 'pm_alex'    },
  { label: '🇨🇳 Mandarin Chinese', female: 'zf_xiaobei', male: 'zm_yunjian' },
];

function fillVoiceOptions() {
  const langSel = $('f-lang');
  const voiceSel = $('f-voice');
  if (!langSel || !voiceSel) return;
  if (!langSel.options.length) {
    KOKORO_LANGS.forEach((l, i) => {
      const o = document.createElement('option');
      o.value = String(i);
      o.textContent = l.label;
      langSel.appendChild(o);
    });
  }
  const lang = KOKORO_LANGS[Number(langSel.value) || 0] || KOKORO_LANGS[0];
  const prev = voiceSel.value;
  voiceSel.innerHTML = '';
  [['Female', lang.female], ['Male', lang.male]].forEach(([sex, code]) => {
    const o = document.createElement('option');
    o.value = code;
    o.textContent = `${sex} — ${code}`;
    voiceSel.appendChild(o);
  });
  if (prev === lang.female || prev === lang.male) voiceSel.value = prev;
}

function resetVoicePicker() {
  const langSel = $('f-lang');
  if (!langSel) return;
  langSel.value = '0';
  fillVoiceOptions();
}

$('f-lang')?.addEventListener('change', fillVoiceOptions);
fillVoiceOptions();

/* ===== URL → detect platform + channel name ===== */
let detectTimer = null;

$('f-url')?.addEventListener('input', () => {
  const url = $('f-url').value.trim();
  clearTimeout(detectTimer);

  // Immediate client-side platform detect
  const plat = detectPlatformClient(url);
  const status = $('url-status');
  const hint = $('url-hint');

  if (!url) {
    status.textContent = '';
    status.className = 'input-status';
    $('name-group').style.display = 'none';
    $('platform-display').style.display = 'none';
    $('dest-group').style.display = 'none';
    $('edit-group').style.display = 'none';
    $('voice-group').style.display = 'none';
    return;
  }

  if (plat) {
    const meta = PLATFORM_META[plat];
    status.textContent = '✓';
    status.className = 'input-status ok';
    hint.textContent = `Detected: ${meta.label}`;
    hint.style.color = 'var(--green)';
    $('platform-display').style.display = '';
    $('detected-platform-badge').innerHTML = `<span class="platform-dot ${meta.cls}">${meta.icon}</span> ${meta.label}`;
    $('dest-group').style.display = '';
    $('edit-group').style.display = '';
    $('voice-group').style.display = '';
    populateAccountDropdowns();
  } else {
    status.textContent = '?';
    status.className = 'input-status err';
    hint.textContent = 'Unknown platform — use YouTube, Facebook, TikTok, Instagram, Bilibili, or Douyin';
    hint.style.color = 'var(--red)';
    return;
  }

  // Debounced server-side name detection
  if (url.startsWith('http')) {
    status.textContent = '…';
    status.className = 'input-status load';
    const isFbMedia = /facebook\.com\/(reel|watch|video|share)\//i.test(url);
    detectTimer = setTimeout(async () => {
      try {
        const d = await api(`/api/detect?url=${encodeURIComponent(url)}`);
        $('name-group').style.display = '';
        if (d.name) {
          $('f-name').value = d.name;
          $('f-name').placeholder = 'Auto-detected — edit if needed';
          document.querySelector('#name-group .form-hint').textContent = 'Auto-filled from the URL. Edit if needed.';
        } else if (isFbMedia) {
          $('f-name').placeholder = 'Page name (e.g. "MrBeast")';
          document.querySelector('#name-group .form-hint').textContent = 'Reel/video link — page name can\'t be auto-detected, type it manually (optional).';
        } else {
          $('f-name').placeholder = 'Enter channel name manually…';
          document.querySelector('#name-group .form-hint').textContent = 'Couldn\'t auto-detect — type it manually (optional).';
        }
        status.textContent = '✓';
        status.className = 'input-status ok';
      } catch (_) {
        status.textContent = '✓';
        status.className = 'input-status ok';
        $('name-group').style.display = '';
      }
    }, 800);
  }
});

/* ===== Quick upload: live URL status ===== */
const Q_HINT_DEFAULT = $('q-url-hint')?.textContent || 'Works with YouTube, Facebook, TikTok, Instagram, Bilibili, Douyin';

$('q-url')?.addEventListener('input', () => {
  const url = $('q-url').value.trim();
  const status = $('q-url-status');
  const hint = $('q-url-hint');
  if (!status) return;

  if (!url) {
    status.textContent = '';
    status.className = 'input-status';
    if (hint) { hint.textContent = Q_HINT_DEFAULT; hint.style.color = ''; }
    return;
  }

  if (!/^https?:\/\//i.test(url)) {
    status.textContent = '!';
    status.className = 'input-status err';
    if (hint) { hint.textContent = 'Link must start with http:// or https://'; hint.style.color = 'var(--red)'; }
    return;
  }

  const plat = detectPlatformClient(url);
  if (plat && PLATFORM_META[plat]) {
    status.textContent = '✓';
    status.className = 'input-status ok';
    if (hint) { hint.textContent = `Detected: ${PLATFORM_META[plat].label}`; hint.style.color = 'var(--green)'; }
  } else {
    status.textContent = '?';
    status.className = 'input-status err';
    if (hint) { hint.textContent = 'Unknown platform — use YouTube, Facebook, TikTok, Instagram, Bilibili, or Douyin'; hint.style.color = 'var(--red)'; }
  }
});

/* ===== Account dropdowns ===== */
let allAccounts = [];

async function fillDestDropdowns(idPrefix, acctPrefix) {
  // idPrefix: 'f-' (Add Source) or 'q-' (Quick Upload)
  // acctPrefix: 'acct-' or 'q-acct-'
  const lists = { youtube: [] };
  try {
    const d = await api('/api/logins');
    lists.youtube = (d.logins || [])
      .filter(l => l.provider === 'youtube')
      .map(l => ({ id: l.id, username: l.channel_title || l.label || `Channel #${l.id}` }));
  } catch (_) { lists.youtube = []; }
  ['tiktok', 'instagram', 'facebook'].forEach(p => {
    lists[p] = allAccounts.filter(a => a.platform === p);
  });

  ['youtube', 'tiktok', 'instagram', 'facebook'].forEach(plat => {
    const cb = $(`${idPrefix}${plat}`);
    const sel = $(`${acctPrefix}${plat}`);
    if (!cb || !sel) return;

    const accounts = lists[plat];
    sel.innerHTML = '<option value="">Select account…</option>';
    accounts.forEach(a => {
      const opt = document.createElement('option');
      opt.value = a.id;
      opt.textContent = a.username || a.id;
      sel.appendChild(opt);
    });
    if (accounts.length === 0) {
      sel.innerHTML = '<option value="">No accounts connected</option>';
    }

    cb.onchange = () => {
      sel.disabled = !cb.checked;
      if (cb.checked && accounts.length === 1) sel.value = String(accounts[0].id);
    };
    // Apply current checkbox state immediately (YT starts checked)
    cb.onchange();
  });
}

async function populateAccountDropdowns() {
  try {
    const d = await api('/api/accounts');
    allAccounts = d.accounts || [];
  } catch (_) { allAccounts = []; }
  await fillDestDropdowns('f-', 'acct-');
}

/* ===== Add Source modal ===== */
function openModal() {
  openModalEl($('modal-add'));
  $('f-url').value = '';
  $('f-name').value = '';
  $('url-status').textContent = '';
  $('url-hint').textContent = 'Paste a channel, playlist, or video link';
  $('url-hint').style.color = '';
  $('name-group').style.display = 'none';
  $('platform-display').style.display = 'none';
  $('dest-group').style.display = 'none';
  $('edit-group').style.display = 'none';
  $('voice-group').style.display = 'none';
  $('f-youtube').checked = true;
  $('f-edit').checked = true;
  if ($('f-send-app')) $('f-send-app').checked = true;
  if ($('f-app-file')) $('f-app-file').value = 'edited';
  resetVoicePicker();
  ['tiktok', 'instagram', 'facebook'].forEach(p => {
    const cb = $(`f-${p}`);
    if (cb) { cb.checked = false; cb.onchange && cb.onchange(); }
  });
  populateAccountDropdowns();
  setTimeout(() => $('f-url').focus(), 100);
}

function closeModal() {
  closeModalEl($('modal-add'));
}

$('btn-add-source')?.addEventListener('click', openModal);
$('btn-quick-add')?.addEventListener('click', openModal);
$('btn-empty-add')?.addEventListener('click', openModal);
$('tasks-empty')?.addEventListener('click', e => {
  if (e.target.closest('#btn-empty-add')) openModal();
});
$('modal-close')?.addEventListener('click', closeModal);
$('btn-cancel-add')?.addEventListener('click', closeModal);
$('modal-add')?.addEventListener('click', e => { if (e.target === $('modal-add')) closeModal(); });

/* ===== Submit Add Source ===== */
$('add-form')?.addEventListener('submit', async e => {
  e.preventDefault();
  const url = $('f-url').value.trim();
  const name = $('f-name').value.trim() || null;
  const platform = detectPlatformClient(url) || 'youtube';

  const dest = [];
  if ($('f-youtube')?.checked) {
    const ytAcct = $('acct-youtube')?.value;
    dest.push(ytAcct ? `youtube:${ytAcct}` : 'youtube');
  }
  ['tiktok', 'instagram', 'facebook'].forEach(p => {
    if ($(`f-${p}`)?.checked) {
      const acctId = $(`acct-${p}`)?.value;
      // Store as "platform" or "platform:account_id"
      dest.push(acctId ? `${p}:${acctId}` : p);
    }
  });
  // App-only task: no platform needed as long as "Send to app" is enabled.
  const sendApp = $('f-send-app')?.checked === true && ($('f-app-file')?.value || 'edited') !== 'off';
  const appFile = $('f-app-file')?.value || 'edited';
  if (dest.length === 0 && !sendApp) return toast('Select a platform or turn on "Send to app"', 'err');
  const editOn = $('f-edit')?.checked !== false;
  const voice = $('f-voice')?.value || '';

  try {
    const created = await api('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        source_url: url, name, platform, dest_platforms: dest,
        ...(voice ? { voice } : {}),
        ...(editOn ? {} : { dest_provider: 'youtube|noedit' }),
      }),
    });
    // Save the app-delivery rule on the new task.
    const taskId = created?.task?.id;
    if (taskId) {
      const uploadSocial = dest.length > 0; // no platform selected = app-only task
      try {
        await api(`/api/tasks/${taskId}/delivery`, {
          method: 'PUT',
          body: JSON.stringify({
            send_to_app: sendApp && appFile !== 'off' ? 1 : 0,
            app_file: appFile === 'off' ? 'edited' : appFile,
            upload_social: uploadSocial ? 1 : 0,
          }),
        });
      } catch (err) { toast('Delivery rule save failed: ' + err.message, 'err'); }
    }
    toast('Source added successfully');
    closeModal();
    loadTasks();
    loadDashboard();
  } catch (e2) {
    toast(e2.message, 'err');
  }
});

/* ===== Load Tasks (Sources) ===== */
let ytLoginsForLabels = [];

async function loadTasks() {
  const table = document.querySelector('#tasks-table');
  startLoad(table);
  try {
    const [d, dl] = await Promise.all([
      api('/api/tasks'),
      api('/api/logins').catch(() => ({ logins: [] })),
    ]);
    ytLoginsForLabels = (dl.logins || []).filter(l => l.provider === 'youtube');
    const tasks = d.tasks || [];
    tasksCache = tasks;
    $('nav-task-count').textContent = tasks.length;

    const tbody = document.querySelector('#tasks-table tbody');
    const empty = $('tasks-empty');

    if (tasks.length === 0) {
      tbody.innerHTML = '';
      resetEmpty(empty);
      empty.style.display = '';
      document.querySelector('#tasks-table').style.display = 'none';
      return;
    }
    empty.style.display = 'none';
    document.querySelector('#tasks-table').style.display = '';

    tbody.innerHTML = tasks.map(t => {
      const meta = PLATFORM_META[t.platform] || PLATFORM_META.youtube;
      const destParts = (t.dest_platforms || 'youtube').split(',');
      const destBadges = destParts.map(dp => {
        const [plat, acctId] = dp.split(':');
        const m = PLATFORM_META[plat];
        if (!m) return '';
        let label = m.label;
        if (acctId) {
          if (plat === 'youtube') {
            const l = ytLoginsForLabels.find(x => String(x.id) === acctId);
            label = l ? (l.channel_title || `Channel #${acctId}`) : `Channel #${acctId}`;
          } else {
            const acct = allAccounts.find(a => String(a.id) === acctId);
            if (acct?.username) label += ` · ${acct.username}`;
          }
        }
        return `<span class="plat-pill ${m.cls}">${m.icon} ${esc(label)}</span>`;
      }).join(' ');

      const s = t.stats || {};
      const monitor = `
        <div class="job-monitor" role="button" tabindex="0" onclick="openAnalytics(${t.id})"
             onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openAnalytics(${t.id})}"
             title="Click for full analytics"
             aria-label="Open analytics: ${s.uploaded || 0} uploaded, ${s.total || 0} total, ${s.failed || 0} failed">
          <span class="jm-num up" title="uploaded">${s.uploaded || 0}</span>
          <span class="jm-num" title="total">${s.total || 0}</span>
          <span class="jm-num ${s.failed ? 'down' : ''}" title="failed">${s.failed || 0}</span>
          ${s.live ? `<span class="badge run jm-live"><span class="badge-dot"></span> ${s.live} live</span>` : ''}
          ${s.retryable ? `<span class="badge warn" title="auto-retryable failures">↻ ${s.retryable}</span>` : ''}
          <span class="jm-cta">analytics →</span>
        </div>`;

      const isActive = t.status === 'active';
      const active = isActive ? `<span class="badge ok"><span class="badge-dot"></span> Active</span>` : `<span class="badge idle">Paused</span>`;
      const lastSeen = t.last_poll_at ? timeAgo(new Date(t.last_poll_at * 1000).toISOString()) : (t.last_seen_key ? 'seen' : '—');
      const noedit = (t.dest_provider || '').includes('noedit');
      const modeBadge = noedit
        ? `<span class="badge warn" title="Raw mode — upload original right after download (no AI edit)">⚡ Raw</span>`
        : `<span class="badge ok" title="Edit mode — AI captions, voiceover, effects before upload">✂ Edit</span>`;

      return `<tr>
        <td>
          <div class="cell-title" title="${esc(t.name || t.source_url)}">${esc(t.name || t.source_url)}</div>
          <div class="cell-sub" title="${esc(t.source_url)}">${esc(t.source_url)}</div>
        </td>
        <td><span class="plat-pill ${meta.cls}">${meta.icon} ${meta.label}</span></td>
        <td>${destBadges}</td>
        <td>${monitor}</td>
        <td>${active} ${modeBadge}</td>
        <td class="muted">${lastSeen}</td>
        <td class="actions-cell">
          <button class="btn ghost sm" onclick="openAnalytics(${t.id})" title="Analytics" aria-label="Open analytics for ${esc(t.name || t.source_url)}">▤</button>
          <button class="btn ghost sm" onclick="toggleEditMode(${t.id}, ${!noedit})" title="${noedit ? 'Switch to Edit mode (AI processing)' : 'Switch to Raw mode (upload original, no edit)'}" aria-label="${noedit ? 'Switch to Edit mode' : 'Switch to Raw mode'}">${noedit ? '⚡' : '✂'}</button>
          <button class="btn ghost sm" onclick="editTask(${t.id})" title="Edit source URL / name" aria-label="Edit source ${esc(t.name || t.source_url)}">✎</button>
          <button class="btn ghost sm" onclick="toggleTask('${t.id}', '${isActive ? 'paused' : 'active'}')" title="${isActive ? 'Pause source' : 'Resume source'}" aria-label="${isActive ? 'Pause source' : 'Resume source'}">${isActive ? '⏸' : '▶'}</button>
          <button class="btn danger sm" onclick="delTask('${t.id}')" title="Delete source" aria-label="Delete source">✕</button>
        </td>
      </tr>`;
    }).join('');
  } catch (e) {
    console.error('loadTasks:', e);
    showLoadError($('tasks-empty'), "Couldn't load your sources. Check your connection.", loadTasks, table);
  } finally {
    endLoad(table);
  }
}

async function toggleTask(id, status) {
  try {
    await api(`/api/tasks/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
    loadTasks();
  } catch (e) { toast(e.message, 'err'); }
}

async function toggleEditMode(id, toNoedit) {
  try {
    await api(`/api/tasks/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ dest_provider: toNoedit ? 'youtube|noedit' : 'youtube' }),
    });
    toast(toNoedit
      ? 'Raw mode on — original uploads right after download (no AI edit)'
      : 'Edit mode on — AI captions, voiceover & effects before upload');
    loadTasks();
  } catch (e) { toast(e.message, 'err'); }
}

async function delTask(id) {
  if (!confirm('Remove this source?')) return;
  try {
    await api(`/api/tasks/${id}`, { method: 'DELETE' });
    toast('Source removed');
    loadTasks();
    loadDashboard();
  } catch (e) { toast(e.message, 'err'); }
}

/* ===== Edit Source (URL / name) ===== */
let tasksCache = [];

function editTask(id) {
  const t = tasksCache.find(x => String(x.id) === String(id));
  if (!t) return toast('Source not found', 'err');
  $('edit-source-form').dataset.id = t.id;
  $('e-url').value = t.source_url || '';
  $('e-name').value = t.name || '';
  openModalEl($('modal-edit-source'));
  setTimeout(() => { $('e-url').focus(); $('e-url').select(); }, 100);
}

function closeEditSource() {
  closeModalEl($('modal-edit-source'));
}

$('edit-close')?.addEventListener('click', closeEditSource);
$('btn-cancel-edit')?.addEventListener('click', closeEditSource);
$('modal-edit-source')?.addEventListener('click', e => {
  if (e.target === $('modal-edit-source')) closeEditSource();
});

$('edit-source-form')?.addEventListener('submit', async e => {
  e.preventDefault();
  const id = e.currentTarget.dataset.id;
  const url = $('e-url').value.trim();
  const name = $('e-name').value.trim();
  if (!url) return toast('Source URL is required', 'err');
  const btn = $('btn-save-edit');
  btn.disabled = true;
  try {
    const platform = detectPlatformClient(url);
    const body = { source_url: url, name: name || null };
    if (platform) body.platform = platform;
    await api(`/api/tasks/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    toast('Source updated');
    closeEditSource();
    loadTasks();
    loadDashboard();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
  }
});

/* ===== Load Videos (Activity) ===== */
let videoFilter = 'all';

document.querySelectorAll('.pill[data-filter]').forEach(p => {
  p.addEventListener('click', () => {
    document.querySelectorAll('.pill[data-filter]').forEach(x => x.classList.remove('active'));
    p.classList.add('active');
    videoFilter = p.dataset.filter;
    loadVideos();
  });
});

async function loadVideos() {
  const table = document.querySelector('#videos-table');
  startLoad(table);
  try {
    const d = await api('/api/videos?limit=300');
    let videos = d.videos || [];
    $('nav-video-count').textContent = videos.length;

    if (videoFilter === 'live') {
      videos = videos.filter(v => LIVE_STATUSES.includes(v.status));
    } else if (videoFilter !== 'all') {
      videos = videos.filter(v => v.status === videoFilter);
    }

    const tbody = document.querySelector('#videos-table tbody');
    const empty = $('videos-empty');

    if (videos.length === 0) {
      tbody.innerHTML = '';
      resetEmpty(empty);
      empty.style.display = '';
      document.querySelector('#videos-table').style.display = 'none';
      return;
    }
    empty.style.display = 'none';
    document.querySelector('#videos-table').style.display = '';

    tbody.innerHTML = videos.map(v => {
      const badge = statusBadge(v.status);
      let ref = {};
      try { ref = v.upload_ref ? JSON.parse(v.upload_ref) : {}; } catch (_) {}
      let meta = {};
      try { meta = v.meta ? JSON.parse(v.meta) : {}; } catch (_) {}
      const finalTitle = String(meta.title || '').trim();
      const tags = Array.isArray(meta.tags) ? meta.tags : [];
      const hashtags = tags.map(t => '#' + String(t).replace(/^#/, '').trim()).filter(Boolean).join(' ');
      const copyBtn = (label, text) => text
        ? `<button class="btn ghost sm copy-btn" title="Copy ${label}" data-copy="${esc(text)}">⧉</button>` : '';
      const ytId = ref.id && ref.provider === 'youtube' ? ref.id : null;
      const ytLink = ytId ? `<a href="https://youtu.be/${esc(ytId)}" target="_blank" rel="noopener">YouTube ↗</a>` : '';
      const retryBadge = (v.retry_count || 0) > 0
        ? `<span class="badge warn" title="auto/manual retries used">↻ ${v.retry_count}/3</span>` : '';
      const errTitle = ref.error || v.error;
      const reason = (v.status === 'failed' || v.status === 'skipped') && errTitle
        ? `<div class="cell-sub err-reason" title="${esc(errTitle)}">⚠ ${esc(String(errTitle).replace(/\s+/g, ' ').slice(0, 90))}${String(errTitle).length > 90 ? '…' : ''}</div>`
        : '';

      return `<tr>
        <td>
          <div class="cell-title">
            ${esc(v.title || v.video_key)} ${copyBtn('original title', v.title || v.video_key)}
          </div>
          <div class="cell-sub" title="${esc(v.url || '')}">${ytLink || `<span class="muted">${esc(v.url || '')}</span>`}</div>
          ${finalTitle ? `<div class="cell-sub final-title" title="AI-edited title">✂ ${esc(finalTitle)} ${copyBtn('edited title', finalTitle)}</div>` : ''}
          ${hashtags ? `<div class="cell-sub hashtags" title="Hashtags">${esc(hashtags)} ${copyBtn('hashtags', hashtags)}</div>` : ''}
          ${reason}
        </td>
        <td class="muted">${esc(v.source_name || '—')}</td>
        <td>${badge} ${retryBadge}</td>
        <td>${stageChips(v)}</td>
        <td class="muted">${timeAgo(v.updated_at)}</td>
        <td class="actions-cell">
          ${errTitle ? `<span class="muted" title="${esc(errTitle)}">⚠</span>` : ''}
          ${videoActions(v)}
        </td>
      </tr>`;
    }).join('');
  } catch (e) {
    console.error('loadVideos:', e);
    showLoadError($('videos-empty'), "Couldn't load videos. Check your connection.", loadVideos, table);
  } finally {
    endLoad(table);
  }
}

// Copy original title / edited title / hashtags from the activity table.
document.querySelector('#videos-table')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('.copy-btn');
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  const text = btn.getAttribute('data-copy');
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (_) {}
    ta.remove();
  }
  const old = btn.textContent;
  btn.textContent = '✓';
  setTimeout(() => { btn.textContent = old; }, 900);
});

const LIVE_STATUSES = ['detected', 'downloading', 'analyzing', 'voiceover', 'editing', 'metadata', 'uploading'];
const STAGE_META = {
  detected:         { icon: '⊕', label: 'Detected' },
  downloading:      { icon: '⬇', label: 'Downloading' },
  analyzing:        { icon: '🧠', label: 'Analyzing' },
  voiceover:        { icon: '🎙', label: 'Voiceover' },
  editing:          { icon: '✂', label: 'Editing' },
  metadata:         { icon: '✨', label: 'Metadata' },
  uploading:        { icon: '↑', label: 'Uploading' },
  uploaded:         { icon: '✓', label: 'Uploaded' },
  failed:           { icon: '✕', label: 'Failed' },
  skipped:          { icon: '⏭', label: 'Skipped' },
  cancelled:        { icon: '⊘', label: 'Cancelled' },
};

function statusBadge(s) {
  const m = STAGE_META[s];
  if (s === 'uploaded') return `<span class="badge ok"><span class="badge-dot"></span> Uploaded</span>`;
  if (s === 'failed') return `<span class="badge err"><span class="badge-dot"></span> Failed</span>`;
  if (s === 'cancelled') return `<span class="badge idle">⊘ Cancelled</span>`;
  if (s === 'skipped') return `<span class="badge warn">⏭ Skipped</span>`;
  if (LIVE_STATUSES.includes(s)) return `<span class="badge run"><span class="badge-dot"></span> ${m ? m.label : esc(s)}</span>`;
  return `<span class="badge idle">${esc(s)}</span>`;
}

// Stage chips row: detected ✓ → downloaded ✓ → edited ✓ → uploaded
function stageChips(v) {
  const steps = [
    { on: !!(v.detected_at || v.created_at), icon: '⊕', title: 'detected' },
    { on: !!v.downloaded_at, icon: '⬇', title: 'downloaded' },
    { on: !!v.edited_at, icon: '✂', title: 'edited' },
    { on: !!v.uploaded_at, icon: '✓', title: 'uploaded' },
  ];
  if (v.failed_at) steps.push({ on: true, icon: '✕', title: 'failed', bad: true });
  if (v.cancelled_at) steps.push({ on: true, icon: '⊘', title: 'cancelled', bad: true });
  return `<span class="stage-chips">${steps.map(s =>
    `<span class="stage-chip ${s.on ? 'on' : ''} ${s.bad ? 'bad' : ''}" title="${s.title}">${s.icon}</span>`
  ).join('')}</span>`;
}

function fmtClock(ts) {
  if (!ts) return '—';
  const dt = new Date(Number(ts));
  if (isNaN(dt.getTime())) return '—';
  const same = dt.toDateString() === new Date().toDateString();
  const hm = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  return same ? hm : `${dt.getDate()}/${dt.getMonth() + 1} ${hm}`;
}

// Cancel / Retry actions for a video row
function videoActions(v) {
  const btns = [];
  if (LIVE_STATUSES.includes(v.status)) {
    btns.push(`<button class="btn danger sm" onclick="cancelVideo(${v.id})" title="Cancel processing" aria-label="Cancel processing">⊘</button>`);
  }
  btns.push(`<button class="btn ghost sm" onclick="downloadPlan('v${v.id}')" title="Download edit-plan JSON" aria-label="Download edit-plan JSON">⬇ JSON</button>`);
  if (v.status === 'failed' || v.status === 'cancelled') {
    const over = (v.retry_count || 0) >= 3;
    btns.push(`<button class="btn ghost sm" onclick="retryVideo(${v.id}${over ? ', true' : ''})" title="Retry (attempt ${(v.retry_count || 0) + 1}/3)${over ? ' — force beyond limit' : ''}">↻ Retry</button>`);
  }
  return btns.join(' ');
}

async function cancelVideo(id) {
  if (!confirm('Cancel this video? Processing will stop.')) return;
  try {
    await api(`/api/videos/${id}/cancel`, { method: 'POST' });
    toast('Video cancelled');
    refreshActiveViews();
  } catch (e) { toast(e.message, 'err'); }
}

async function retryVideo(id, force) {
  try {
    const d = await api(`/api/videos/${id}/retry${force ? '?force=1' : ''}`, { method: 'POST' });
    if (d.dispatched) toast('Re-queued for processing');
    else toast('Re-queued' + (d.dispatch_error ? ` (dispatch pending: ${d.dispatch_error})` : ''), d.dispatched ? 'ok' : 'ok');
    refreshActiveViews();
  } catch (e) { toast(e.message, 'err'); }
}

// Download the AI edit-plan JSON (stored by fastpoll; also in repo plans/).
async function downloadPlan(key) {
  try {
    const r = await fetch(`${FASTPOLL}/api/plan/${key}.json`);
    if (!r.ok) throw new Error('Plan JSON not available yet (it appears right after analysis)');
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `nova_plan_${key}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('Plan JSON downloaded');
  } catch (e) { toast(e.message, 'err'); }
}

// Cancel a running manual job (status flip -> pipeline stops at its stage gates).
async function cancelManualJob(id) {
  if (!confirm('Cancel this job? Processing will stop.')) return;
  try {
    const r = await fetch(`${FASTPOLL}/api/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'manual', id }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.error || 'cancel failed');
    toast('Job cancelled');
    loadManualJobs();
  } catch (e) { toast(e.message, 'err'); }
}

function refreshActiveViews() {
  const active = document.querySelector('.view.active')?.id;
  if (active === 'view-dashboard') { loadDashboard(); loadLive(); }
  if (active === 'view-sources') loadTasks();
  if (active === 'view-activity') loadVideos();
  if (active === 'view-settings') loadSettings();
  if ($('modal-analytics').classList.contains('open') && analyticsTaskId) loadJobAnalytics();
}

/* ===== Job Analytics modal ===== */
let analyticsTaskId = null;
let analyticsRange = 'week';
let analyticsTimer = null;

function openAnalytics(taskId) {
  analyticsTaskId = taskId;
  openModalEl($('modal-analytics'));
  setAnalyticsRange(analyticsRange);
  loadJobAnalytics();
  clearInterval(analyticsTimer);
  analyticsTimer = setInterval(() => {
    if ($('modal-analytics').classList.contains('open')) loadJobAnalytics();
  }, 5000);
}

function closeAnalytics() {
  closeModalEl($('modal-analytics'));
  clearInterval(analyticsTimer);
  analyticsTimer = null;
  analyticsTaskId = null;
}
$('an-close')?.addEventListener('click', closeAnalytics);
$('modal-analytics')?.addEventListener('click', e => { if (e.target === $('modal-analytics')) closeAnalytics(); });

document.querySelectorAll('#an-ranges .pill').forEach(p => {
  p.addEventListener('click', () => setAnalyticsRange(p.dataset.range));
});

function setAnalyticsRange(r) {
  analyticsRange = r;
  document.querySelectorAll('#an-ranges .pill').forEach(p => p.classList.toggle('active', p.dataset.range === r));
  $('an-custom-row').style.display = r === 'custom' ? 'flex' : 'none';
  if (r !== 'custom') loadJobAnalytics();
}

$('an-apply-custom')?.addEventListener('click', () => loadJobAnalytics());

async function loadJobAnalytics() {
  if (!analyticsTaskId) return;
  try {
    let qs = `?range=${analyticsRange}`;
    if (analyticsRange === 'custom') {
      const from = $('an-from').value, to = $('an-to').value;
      if (!from || !to) return;
      qs += `&from=${from}&to=${to}`;
    }
    const d = await api(`/api/tasks/${analyticsTaskId}/analytics${qs}`);
    renderJobAnalytics(d);
  } catch (e) {
    toast(e.message, 'err');
    if (/not found|forbidden|404|403/i.test(e.message || '')) closeAnalytics();
  }
}

function renderJobAnalytics(d) {
  $('an-title').textContent = `Analytics — ${d.task?.name || d.task?.source_url || 'Job'}`;

  // ---- stat cards ----
  const t = d.totals || {};
  const at = d.all_time || {};
  const cards = [
    { k: 'Detected', v: t.detected, cls: '' },
    { k: 'Downloaded', v: t.downloaded, cls: '' },
    { k: 'Edited', v: t.edited, cls: '' },
    { k: 'Uploaded', v: t.uploaded, cls: 'up' },
    { k: 'Failed', v: t.failed, cls: t.failed ? 'down' : '' },
    { k: 'Cancelled', v: t.cancelled, cls: '' },
    { k: 'In progress', v: d.in_progress, cls: d.in_progress ? 'run' : '' },
    { k: 'Avg time', v: d.avg_minutes != null ? `${d.avg_minutes}m` : '—', cls: '' },
    { k: 'Retries', v: d.retries_total, cls: '' },
  ];
  $('an-stats').innerHTML = cards.map(c =>
    `<div class="an-stat ${c.cls}"><div class="an-stat-v">${c.v ?? 0}</div><div class="an-stat-k">${c.k}</div></div>`
  ).join('') +
    `<div class="an-stat alltime"><div class="an-stat-v">${at.uploaded ?? 0}<span class="an-stat-sub">/${at.total ?? 0}</span></div><div class="an-stat-k">All time uploaded</div></div>`;

  // ---- time series chart (pure CSS stacked bars) ----
  const series = (d.series || []).slice();
  const chart = $('an-chart');
  if (series.length === 0) {
    chart.innerHTML = '<div class="empty-state">No data in this range</div>';
  } else {
    const KEYS = [
      { k: 'detected', c: 'detected' },
      { k: 'downloaded', c: 'downloaded' },
      { k: 'uploaded', c: 'uploaded' },
      { k: 'failed', c: 'failed' },
    ];
    const max = Math.max(1, ...series.map(s => KEYS.reduce((n, x) => n + (s[x.k] || 0), 0)));
    const label = (s) => {
      const dt = new Date(s.t);
      if (d.bucket === 'hour') return `${String(dt.getHours()).padStart(2, '0')}:00`;
      if (d.bucket === 'month') return `${dt.toLocaleString('en', { month: 'short' })} ${String(dt.getFullYear()).slice(2)}`;
      return `${dt.getDate()}/${dt.getMonth() + 1}`;
    };
    const showLabels = series.length <= 40;
    chart.innerHTML = `<div class="an-bars">` + series.map(s => {
      const total = KEYS.reduce((n, x) => n + (s[x.k] || 0), 0);
      const segs = KEYS.filter(x => s[x.k] > 0).map(x =>
        `<span class="an-seg ${x.c}" style="flex:${s[x.k]}" title="${x.k}: ${s[x.k]}"></span>`).join('');
      const title = `${label(s)} — det ${s.detected} · dl ${s.downloaded} · up ${s.uploaded} · fail ${s.failed} · cx ${s.cancelled}`;
      return `<div class="an-col" title="${title}">
        <div class="an-stack" style="height:${Math.round(total / max * 100)}%">${segs}</div>
        ${showLabels ? `<div class="an-lab">${label(s)}</div>` : ''}
      </div>`;
    }).join('') + `</div>`;
  }

  // ---- live now ----
  const live = d.live || [];
  $('an-live-count').textContent = live.length ? `${live.length} running` : '';
  $('an-live-table').querySelector('tbody').innerHTML = live.map(v => `<tr>
    <td><div class="cell-title">${esc(v.title || v.video_key)}</div></td>
    <td>${statusBadge(v.status)}</td>
    <td>${stageChips(v)}</td>
    <td class="muted">${(v.retry_count || 0)}/3${(v.attempts || 0) > 1 ? ` (up ${v.attempts})` : ''}</td>
    <td class="muted">${fmtClock(v.updated_at)}</td>
    <td class="actions-cell">${videoActions(v)}</td>
  </tr>`).join('');
  $('an-live-empty').style.display = live.length ? 'none' : '';

  // ---- recent table ----
  const recent = d.recent || [];
  $('an-recent-table').querySelector('tbody').innerHTML = recent.map(v => `<tr>
    <td><div class="cell-title">${esc(v.title || v.video_key)}</div>
        <div class="cell-sub">${ytLinkFrom(v)}</div>
        ${ipLine(v)}</td>
    <td>${statusBadge(v.status)} ${(v.retry_count || 0) > 0 ? `<span class="badge warn">↻ ${v.retry_count}/3</span>` : ''}</td>
    <td class="muted">${(v.retry_count || 0)}/3</td>
    <td class="muted">${v.duration ? Math.round(v.duration) + 's' : '—'}</td>
    <td class="muted">${fmtClock(v.updated_at)}</td>
    <td class="actions-cell">${videoActions(v)}</td>
  </tr>`).join('');
  $('an-recent-empty').style.display = recent.length ? 'none' : '';
}

function ytLinkFrom(v) {
  try {
    const ref = v.upload_ref ? JSON.parse(v.upload_ref) : {};
    if (ref.id && ref.provider === 'youtube') return `<a href="https://youtu.be/${esc(ref.id)}" target="_blank" rel="noopener">YouTube ↗</a>`;
  } catch (_) {}
  return '';
}

// Exit-IP audit line: which UK proxy IP downloaded and which IP uploaded.
function ipLine(v) {
  let ref = {};
  try { ref = v.upload_ref ? JSON.parse(v.upload_ref) : {}; } catch (_) {}
  const dl = ref.download_ip || {};
  const up = ref._exit_ip || (ref.social && ref.social._exit_ip) || {};
  const bits = [];
  if (dl.ip) bits.push(`⬇ ${esc(dl.ip)}${dl.country ? ` ${esc(dl.country)}` : ''}`);
  if (up.ip) bits.push(`⬆ ${esc(up.ip)}${up.country ? ` ${esc(up.country)}` : ''}`);
  return bits.length ? `<div class="cell-sub" title="Exit IP audit (all traffic via UK proxy)">🌐 ${bits.join(' · ')}</div>` : '';
}

/* ===== Dashboard live card ===== */
async function loadLive() {
  try {
    const d = await api('/api/videos?status=live&limit=50');
    const live = d.videos || [];
    const card = $('dash-live-card');
    const tbody = document.querySelector('#dash-live-table tbody');
    resetEmpty($('dash-live-empty'));
    card.style.display = live.length ? '' : 'none';
    $('dash-live-empty').style.display = live.length ? 'none' : '';
    $('dash-live-count').textContent = live.length ? `${live.length} running` : '';
    if (!live.length) { tbody.innerHTML = ''; return; }
    tbody.innerHTML = live.map(v => `<tr>
      <td><div class="cell-title">${esc(v.title || v.video_key)}</div></td>
      <td class="muted">${esc(v.source_name || '—')}</td>
      <td>${statusBadge(v.status)}</td>
      <td>${stageChips(v)}</td>
      <td class="muted">${(v.retry_count || 0)}/3</td>
      <td class="actions-cell">${videoActions(v)}</td>
    </tr>`).join('');
  } catch (e) {
    console.error('loadLive:', e);
    const tb = document.querySelector('#dash-live-table tbody');
    if (tb) tb.innerHTML = '';
    if ($('dash-live-card')) $('dash-live-card').style.display = '';
    showLoadError($('dash-live-empty'), "Couldn't load the live queue.", loadLive);
  }
}

/* ===== Dashboard ===== */
async function loadDashboard() {
  try {
    const d = await api('/api/state');
    const tasks = d.tasks || [];
    const videos = d.videos || [];
    const accounts = d.accounts || [];

    const uploaded = videos.filter(v => v.status === 'uploaded').length;
    const failed = videos.filter(v => v.status === 'failed').length;

    $('stat-sources').textContent = tasks.filter(t => t.active !== 0).length;
    $('stat-videos').textContent = videos.length;
    $('stat-uploaded').textContent = uploaded;
    $('stat-failed').textContent = failed;
    $('stat-upload-rate').textContent = `${uploaded} done`;
    $('stat-fail-rate').textContent = failed > 0 ? `${failed} errors` : 'clean';

    // Recent activity feed
    const recent = videos.slice(0, 6);
    const feed = $('dash-activity');
    startLoad(feed);
    if ($('dash-activity-count')) $('dash-activity-count').textContent = videos.length > recent.length ? `${recent.length}/${videos.length}` : String(videos.length);
    if (recent.length === 0) {
      feed.innerHTML = '<div class="empty-state">No activity yet</div>';
    } else {
      feed.innerHTML = recent.map(v => {
        const cls = v.status === 'uploaded' ? 'ok' : v.status === 'failed' ? 'err' : (v.status === 'cancelled' || v.status === 'skipped') ? 'idle' : 'run';
        const icon = v.status === 'uploaded' ? '✓' : v.status === 'failed' ? '✕' : v.status === 'skipped' ? '⏭' : v.status === 'cancelled' ? '⊘' : '⟳';
        const m = STAGE_META[v.status];
        const title = v.title || v.video_key || 'Untitled';
        return `<div class="feed-item" title="${esc(title)}">
          <div class="feed-icon ${cls}">${icon}</div>
          <div class="feed-text">
            <div class="feed-title">${esc(title)}</div>
            <div class="feed-meta">${m ? esc(m.label) : esc(v.status)} · ${timeAgo(v.updated_at)}</div>
          </div>
        </div>`;
      }).join('');
    }

    // Connected accounts mini
    const accEl = $('dash-accounts');
    const shownAccounts = accounts.slice(0, 6);
    if ($('dash-accounts-count')) $('dash-accounts-count').textContent = accounts.length > shownAccounts.length ? `${shownAccounts.length}/${accounts.length}` : String(accounts.length);
    if (accounts.length === 0) {
      accEl.innerHTML = '<div class="empty-state">No social accounts connected</div>';
    } else {
      accEl.innerHTML = shownAccounts.map(a => {
        const m = PLATFORM_META[a.platform];
        const name = a.username || a.platform;
        return `<div class="account-mini" title="${esc(name)}">
          <span class="platform-dot ${m?.cls || ''}">${m?.icon || '?'}</span>
          <span class="account-mini-name">${esc(name)}</span>
          <span class="account-mini-status">connected</span>
        </div>`;
      }).join('');
    }

    // Sidebar dots
    $('nav-yt-status').className = 'nav-dot' + ((d.logins || []).length > 0 ? ' on' : '');
    $('nav-social-status').className = 'nav-dot' + (accounts.length > 0 ? ' on' : '');
    $('nav-task-count').textContent = tasks.length;
    $('nav-video-count').textContent = videos.length;
  } catch (e) {
    console.error('loadDashboard:', e);
    showLoadError($('dash-activity'), "Couldn't load your dashboard.", loadDashboard);
  } finally {
    endLoad($('dash-activity'));
  }
}

/* ===== YouTube Account ===== */
async function loadYouTube() {
  const list = $('login-list');
  startLoad(list);
  try {
    const d = await api('/api/state');
    const logins = (d.logins || []).filter(l => l.provider === 'youtube');
    $('nav-yt-status').className = 'nav-dot' + (logins.length > 0 ? ' on' : '');

    const nameEl = $('yt-channel-name');
    const metaEl = $('yt-channel-meta');
    const btn = $('btn-login');
    if (logins.length === 0) {
      nameEl.textContent = 'No channel connected';
      metaEl.textContent = 'Connect your YouTube channel for automatic uploads';
      btn.innerHTML = '<span class="g">▶</span> Connect YouTube';
    } else {
      const names = logins.map(l => l.channel_title).filter(Boolean);
      if (logins.length === 1) {
        nameEl.textContent = names[0] || 'Connected channel';
        metaEl.textContent = `Connected since ${new Date(logins[0].created_at).toLocaleDateString()}`;
      } else {
        nameEl.textContent = `${logins.length} channels connected`;
        metaEl.textContent = names.slice(0, 3).join(' · ') + (names.length > 3 ? ` · +${names.length - 3} more` : '');
      }
      btn.innerHTML = '<span class="g">▶</span> Connect Another Channel';
    }

    if (logins.length === 0) {
      list.innerHTML = '<div class="empty-state">No channels yet — click Connect to add one. You can connect as many channels as you like.</div>';
      return;
    }
    list.innerHTML = logins.map((l, i) => `
      <div class="account-row">
        <span class="platform-dot yt">▶</span>
        <div>
          <div class="account-row-name">${esc(l.channel_title || 'Channel')}${logins.length > 1 ? ` <span class="badge idle">#${i + 1}</span>` : ''}</div>
          <div class="account-row-email">${l.label && l.label !== l.channel_title ? esc(l.label) + ' · ' : ''}connected ${new Date(l.created_at).toLocaleDateString()}</div>
        </div>
        <button class="btn ghost sm" onclick="copyRefresh('${l.id}')">Copy refresh token</button>
        <button class="btn danger sm" onclick="delLogin('${l.id}')">Remove</button>
      </div>
    `).join('');
  } catch (e) {
    console.error('loadYouTube:', e);
    showLoadError(list, "Couldn't load your connected channels.", loadYouTube);
  } finally {
    endLoad(list);
  }
}

$('btn-login')?.addEventListener('click', async () => {
  try {
    const d = await api('/api/youtube/login/start', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    window.location.href = d.auth_url;
  } catch (e) { toast(e.message, 'err'); }
});

async function copyRefresh(id) {
  try {
    const d = await api(`/api/logins/${id}/refresh-token`);
    if (d.refresh_token) {
      await navigator.clipboard.writeText(d.refresh_token);
      toast('Refresh token copied');
    } else toast('No token stored', 'err');
  } catch (e) { toast(e.message, 'err'); }
}

async function delLogin(id) {
  if (!confirm('Remove this YouTube connection?')) return;
  try {
    await api(`/api/logins/${id}`, { method: 'DELETE' });
    toast('Removed');
    loadYouTube();
  } catch (e) { toast(e.message, 'err'); }
}

/* ===== Social Accounts ===== */
async function loadSocial() {
  const grid = $('social-grid');
  let accounts = [];
  startLoad(grid);
  let failed = false;
  try {
    const d = await api('/api/accounts');
    accounts = d.accounts || [];
  } catch (e) {
    console.error('loadSocial:', e);
    failed = true;
  }
  endLoad(grid);
  if (failed) {
    showLoadError(grid, "Couldn't load connected accounts.", loadSocial);
    return;
  }

  const platforms = ['tiktok', 'instagram', 'facebook'];
  grid.innerHTML = platforms.map(p => {
    const meta = PLATFORM_META[p];
    const accs = accounts.filter(a => a.platform === p);
    const connected = accs.length > 0;

    const accList = accs.map(a => `
      <div class="social-conn">
        <span class="social-conn-dot on"></span>
        <span>${esc(a.username || 'Connected')}</span>
        ${a.country ? `<span class="badge idle" title="Fingerprint country">${esc(a.country)}</span>` : ''}
        ${a.proxy ? `<span class="badge idle" title="${esc(a.proxy)}">proxy</span>` : ''}
        ${p === 'facebook' ? '' : `<button class="btn ghost sm" style="margin-left:auto" onclick="openUpdateCookies('${a.id}')" title="Update cookies without re-adding">⟳ Cookies</button>`}
        <button class="btn danger sm" onclick="delAccount('${a.id}')" title="Delete account">✕</button>
      </div>
    `).join('');

    return `<div class="social-card ${p}">
      <div class="social-card-header">
        <div class="social-card-icon">${meta.icon}</div>
        <div class="social-card-title">${meta.label}</div>
        <span class="badge ${connected ? 'ok' : 'idle'}" style="margin-left:auto">
          ${connected ? `<span class="badge-dot"></span> ${accs.length} connected` : 'Not connected'}
        </span>
      </div>
      <div class="social-card-body">
        ${connected ? accList : '<div class="muted">No accounts yet. Use the form below to connect.</div>'}
      </div>
      <div class="social-card-actions">
        ${p === 'facebook'
          ? '<div class="muted" style="font-size:12px">Facebook pages are API-connected (Graph token registry) — cookie connect removed.</div>'
          : `<button class="btn ghost sm" onclick="document.getElementById('af-platform').value='${p}'; document.getElementById('af-cookies').click();">
          ${connected ? '+ Add another' : 'Connect'}
        </button>`}
      </div>
    </div>`;
  }).join('');

  loadAnalytics();
}

/* ===== Upload Analytics — per platform, per account ===== */
async function loadAnalytics() {
  const grid = $('analytics-grid');
  if (!grid) return;
  try {
    const [dj, ds] = await Promise.all([
      api('/api/manual/jobs'),
      api('/api/state'),
    ]);
    const jobs = dj.jobs || [];
    const accounts = ds.accounts || [];
    const logins = ds.logins || [];
    const videos = ds.videos || [];
    const accById = {};
    accounts.forEach(a => { accById[String(a.id)] = a; });

    // Upload events: {plat, acctKey, ok, url, ts}
    const events = [];
    const parse = s => {
      if (!s) return null;
      if (typeof s === 'object') return s;
      try { return JSON.parse(s); } catch { return null; }
    };

    jobs.forEach(j => {
      const res = parse(j.result);
      if (!res) return;
      (j.dest_platforms || '').split(',').forEach(d2 => {
        const d3 = d2.trim();
        if (!d3) return;
        const [plat, acctId] = d3.split(':');
        const r = res[plat];
        if (!PLATFORM_META[plat] || !r || typeof r !== 'object') return;
        events.push({
          plat,
          acctKey: acctId ? String(acctId) : 'default',
          ok: !!r.success,
          url: r.url || null,
          ts: r.uploaded_at || j.updated_at,
        });
      });
    });

    // Automation videos: upload_ref.social = {plat: {success,url,account}}
    videos.forEach(v => {
      const ref = parse(v.upload_ref);
      const soc = ref && ref.social;
      if (!soc || typeof soc !== 'object') return;
      Object.entries(soc).forEach(([plat, r]) => {
        if (!PLATFORM_META[plat] || !r || typeof r !== 'object') return;
        events.push({
          plat,
          acctKey: r.account ? String(r.account) : 'default',
          ok: !!r.success,
          url: r.url || null,
          ts: v.updated_at,
        });
      });
    });

    let html = '';
    ['youtube', 'tiktok', 'instagram', 'facebook'].forEach(plat => {
      const m = PLATFORM_META[plat];
      const evs = events.filter(e => e.plat === plat);
      const keys = new Set(evs.map(e => e.acctKey));
      if (plat !== 'youtube') {
        accounts.filter(a => a.platform === plat).forEach(a => keys.add(String(a.id)));
      }
      if (evs.length === 0 && keys.size === 0) return;

      const rows = [...keys].map(k => {
        const mine = evs.filter(e => e.acctKey === k);
        const okN = mine.filter(e => e.ok).length;
        const failN = mine.length - okN;
        const acct = accById[k];
        let name;
        if (plat === 'youtube') {
          name = logins[0]?.channel_title || 'YouTube channel';
        } else {
          name = acct ? (acct.username || `account #${k}`) : (k === 'default' ? 'Default account' : `#${k}`);
        }
        const badges = [
          acct?.country ? `<span class="badge idle" title="Fingerprint country">${esc(acct.country)}</span>` : '',
          acct?.proxy ? `<span class="badge idle" title="${esc(acct.proxy)}">proxy</span>` : '',
        ].join(' ');
        const last = mine.map(e => e.ts).filter(Boolean).sort((a, b) => b - a)[0];
        const links = mine.filter(e => e.ok && e.url).slice(0, 8).map(e =>
          `<a href="${esc(e.url)}" target="_blank" rel="noopener" class="plat-pill ${m.cls}">${m.icon} view</a>`
        ).join(' ');
        return `<div class="stat-row">
          <div class="stat-account">
            <span class="platform-dot ${m.cls}">${m.icon}</span>
            <b>${esc(name)}</b> ${badges}
          </div>
          <div class="stat-nums">
            <span class="stat-ok">${okN} success</span>
            <span class="stat-bad">${failN} failed</span>
            <span class="muted">last: ${last ? timeAgo(last) : '—'}</span>
          </div>
          <div class="stat-links">${links || '<span class="muted">no published links</span>'}</div>
        </div>`;
      }).join('');

      html += `<div class="stat-platform ${m.cls}">
        <div class="stat-platform-title">${m.icon} ${m.label}
          <span class="muted">· ${evs.length} upload${evs.length === 1 ? '' : 's'}</span>
        </div>
        ${rows || '<div class="muted">No accounts connected</div>'}
      </div>`;
    });

    grid.innerHTML = html || '<div class="empty-state">No upload data yet</div>';
  } catch (e) {
    console.error('loadAnalytics:', e);
    grid.innerHTML = '<div class="empty-state">Failed to load analytics</div>';
  }
}

async function delAccount(id) {
  if (!confirm('Remove this account?')) return;
  try {
    await api(`/api/accounts/${id}`, { method: 'DELETE' });
    toast('Account removed');
    loadSocial();
    loadDashboard();
  } catch (e) { toast(e.message, 'err'); }
}

/* ===== Connect Account form ===== */
async function parseCookiesFile(file) {
  const text = await file.text();
  const detected = detectCookieFormat(text, file.name);
  console.log(`[cookies] detected format: ${detected.format} for ${file.name}`);
  if (detected.format === 'json') return detected.data;
  if (detected.format === 'pickle') {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return { __base64: btoa(binary), __format: 'pickle' };
  }
  return text; // Netscape raw string
}

$('af-cookies')?.addEventListener('change', () => {
  const file = $('af-cookies').files[0];
  const drop = $('file-drop');
  const txt = $('file-text');
  if (file) {
    drop.classList.add('has-file');
    txt.textContent = file.name;
  } else {
    drop.classList.remove('has-file');
    txt.textContent = 'Drop file or click to browse';
  }
});

$('account-form')?.addEventListener('submit', async e => {
  e.preventDefault();
  const platform = $('af-platform').value;
  const username = $('af-username').value.trim() || null;
  const proxy = $('af-proxy')?.value.trim() || '';
  const country = $('af-country')?.value || '';
  const file = $('af-cookies').files[0];
  if (!file) return toast('Select a cookies file', 'err');

  try {
    const cookies = await parseCookiesFile(file);

    await api('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ platform, username, cookies, proxy, country }),
    });

    $('af-cookies').value = '';
    $('af-username').value = '';
    if ($('af-proxy')) $('af-proxy').value = '';
    if ($('af-country')) $('af-country').value = '';
    $('file-drop').classList.remove('has-file');
    $('file-text').textContent = 'Drop file or click to browse';
    toast(`${PLATFORM_META[platform]?.label || platform} account connected`);
    loadSocial();
    loadDashboard();
  } catch (e2) {
    toast(e2.message, 'err');
  }
});

/* ===== Update Cookies modal ===== */
let updateCookiesId = null;

async function openUpdateCookies(id) {
  let account = null;
  try {
    const d = await api('/api/accounts');
    account = (d.accounts || []).find(a => String(a.id) === String(id));
  } catch (_) {}
  if (!account) return toast('Account not found', 'err');

  updateCookiesId = account.id;
  const meta = PLATFORM_META[account.platform] || { icon: '?', label: account.platform, cls: '' };
  const pill = $('uc-plat-pill');
  pill.className = `plat-pill ${meta.cls}`;
  pill.textContent = `${meta.icon} ${meta.label}`;
  $('uc-account-name').textContent = account.username || `account #${account.id}`;
  $('uf-username').value = account.username || '';
  $('uf-proxy').value = account.proxy || '';
  $('uf-country').value = account.country || '';
  $('uf-cookies').value = '';
  $('uc-file-drop').classList.remove('has-file');
  $('uc-file-text').textContent = 'Drop file or click to browse';
  openModalEl($('modal-update-cookies'));
  setTimeout(() => $('uf-cookies')?.focus(), 120);
}

function closeUpdateCookies() {
  closeModalEl($('modal-update-cookies'));
  updateCookiesId = null;
}
$('uc-close')?.addEventListener('click', closeUpdateCookies);
$('uc-cancel')?.addEventListener('click', closeUpdateCookies);
$('modal-update-cookies')?.addEventListener('click', e => { if (e.target === $('modal-update-cookies')) closeUpdateCookies(); });

$('uf-cookies')?.addEventListener('change', () => {
  const file = $('uf-cookies').files[0];
  if (file) {
    $('uc-file-drop').classList.add('has-file');
    $('uc-file-text').textContent = file.name;
  } else {
    $('uc-file-drop').classList.remove('has-file');
    $('uc-file-text').textContent = 'Drop file or click to browse';
  }
});

$('update-cookies-form')?.addEventListener('submit', async e => {
  e.preventDefault();
  if (!updateCookiesId) return;
  const file = $('uf-cookies').files[0];
  if (!file) return toast('Select a cookies file', 'err');

  try {
    const cookies = await parseCookiesFile(file);
    await api(`/api/accounts/${updateCookiesId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        cookies,
        username: $('uf-username').value.trim() || undefined,
        proxy: $('uf-proxy')?.value.trim() || '',
        country: $('uf-country')?.value || '',
      }),
    });
    closeUpdateCookies();
    toast('Cookies updated');
    loadSocial();
    loadDashboard();
  } catch (e2) {
    toast(e2.message, 'err');
  }
});

/* ===== State / Health ===== */
async function loadState() {
  try {
    const d = await api('/api/state');
    const conn = $('conn');
    const txt = $('conn-text');
    conn.className = 'conn-dot on';
    txt.textContent = 'connected';
    const logins = d.logins || [];
    $('nav-yt-status').className = 'nav-dot' + (logins.length > 0 ? ' on' : '');
    const accounts = d.accounts || [];
    $('nav-social-status').className = 'nav-dot' + (accounts.length > 0 ? ' on' : '');
  } catch (e) {
    const conn = $('conn');
    conn.className = 'conn-dot off';
    $('conn-text').textContent = 'disconnected';
  }
}

/* ===== Quick Upload ===== */
let qPollTimer = null;

// Populate Quick Upload account dropdowns
async function populateQuickDropdowns() {
  try {
    const d = await api('/api/accounts');
    allAccounts = d.accounts || [];
  } catch (_) { allAccounts = []; }
  await fillDestDropdowns('q-', 'q-acct-');
}

// Quick Upload form submit
$('quick-form')?.addEventListener('submit', async e => {
  e.preventDefault();
  const url = $('q-url').value.trim();
  const title = $('q-title').value.trim() || null;
  const mode = $('q-mode')?.value || 'edited';

  const dest = [];
  if ($('q-youtube')?.checked) {
    const ytAcct = $('q-acct-youtube')?.value;
    dest.push(ytAcct ? `youtube:${ytAcct}` : 'youtube');
  }
  ['tiktok', 'instagram', 'facebook'].forEach(p => {
    if ($(`q-${p}`)?.checked) {
      const acctId = $(`q-acct-${p}`)?.value;
      dest.push(acctId ? `${p}:${acctId}` : p);
    }
  });

  // App-only job is valid: no platform selected, mode (raw/edited/both) still
  // picks which file the phone receives (manual_upload.py always delivers).
  if (dest.length === 0) console.info('[quick] app-only job — no social platform selected');

  try {
    $('q-submit').disabled = true;
    $('q-submit').textContent = '⏳ Submitting...';

    const d = await api('/api/manual/upload', {
      method: 'POST',
      body: JSON.stringify({ url, title, dest_platforms: dest, mode }),
    });

    toast('Job queued! Processing will start shortly.');
    $('q-progress-card').style.display = '';
    updateProgressUI('queued');
    startQuickPoll(d.job.id);

    $('q-url').value = '';
    $('q-title').value = '';
  } catch (e2) {
    toast(e2.message, 'err');
    $('q-submit').disabled = false;
    $('q-submit').textContent = '⚡ Start Upload';
  }
});

function startQuickPoll(jobId) {
  clearInterval(qPollTimer);
  qPollTimer = setInterval(async () => {
    try {
      const d = await api('/api/manual/jobs');
      const job = (d.jobs || []).find(j => j.id === jobId);
      if (job) {
        updateProgressUI(job.status, job.error);
        if (['done', 'failed'].includes(job.status)) {
          clearInterval(qPollTimer);
          $('q-submit').disabled = false;
          $('q-submit').textContent = '⚡ Start Upload';
          if (job.status === 'done') toast('Upload complete!');
          if (job.status === 'failed') toast('Upload failed: ' + (job.error || 'unknown'), 'err');
        }
      }
    } catch (_) {}
  }, 3000);
}

let qReachedIdx = 0;

function updateProgressUI(status, error) {
  const steps = document.querySelectorAll('#q-progress-steps .progress-step');
  const order = ['queued', 'downloading', 'editing', 'generating_metadata', 'uploading', 'done'];
  const currentIdx = order.indexOf(status);

  let failedIdx = -1;
  if (status === 'failed') {
    failedIdx = Math.min(Math.max(qReachedIdx, 0), steps.length - 1);
  } else if (currentIdx >= 0) {
    qReachedIdx = currentIdx;
  }

  steps.forEach((el, i) => {
    el.classList.remove('active', 'done', 'failed');
    if (status === 'failed') {
      if (i === failedIdx) el.classList.add('failed');
      else if (i < failedIdx) el.classList.add('done');
      return;
    }
    if (i < currentIdx) el.classList.add('done');
    else if (i === currentIdx) el.classList.add(status === 'done' ? 'done' : 'active');
  });

  const badge = $('q-status-badge');
  const text = $('q-status-text');
  if (badge && text) {
    const label = status === 'done'
      ? 'Done'
      : status === 'failed'
        ? 'Failed: ' + (error || '')
        : status.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    text.textContent = label;
    badge.className = 'badge ' + (status === 'done' ? 'ok' : status === 'failed' ? 'err' : 'run');
  }
}

// Load Manual Jobs list (client-side pagination: page numbers + size dropdown)
let manualPage = 1;
let manualPageSize = 25;

function manualGoto(p) {
  manualPage = p;
  loadManualJobs();
}

async function loadManualJobs() {
  const table = document.querySelector('#manual-table');
  startLoad(table);
  try {
    const [d, da] = await Promise.all([
      api('/api/manual/jobs'),
      api('/api/accounts').catch(() => ({ accounts: [] })),
    ]);
    const jobs = d.jobs || [];
    const accounts = da.accounts || [];
    const accById = {};
    accounts.forEach(a => { accById[String(a.id)] = a; });

    $('nav-manual-count').textContent = jobs.filter(j => j.status === 'queued' || j.status === 'processing').length;

    // --- pagination ---
    manualPageSize = Number($('manual-pagesize')?.value) || 25;
    const total = jobs.length;
    const pages = Math.max(1, Math.ceil(total / manualPageSize));
    if (manualPage > pages) manualPage = pages;
    if (manualPage < 1) manualPage = 1;
    const pageJobs = jobs.slice((manualPage - 1) * manualPageSize, manualPage * manualPageSize);

    const tbody = document.querySelector('#manual-table tbody');
    const empty = $('manual-empty');
    const pager = $('manual-pager');

    if (total === 0) {
      tbody.innerHTML = '';
      resetEmpty(empty);
      empty.style.display = '';
      pager.style.display = 'none';
      document.querySelector('#manual-table').style.display = 'none';
      return;
    }
    empty.style.display = 'none';
    document.querySelector('#manual-table').style.display = '';

    // Pager controls: count + «page X/Y» + numbered buttons + prev/next
    pager.style.display = '';
    $('manual-count').textContent = `${total} job${total === 1 ? '' : 's'}`;
    const wanted = [];
    for (let p = 1; p <= pages; p++) {
      if (p === 1 || p === pages || Math.abs(p - manualPage) <= 2) wanted.push(p);
      else if (wanted[wanted.length - 1] !== '…') wanted.push('…');
    }
    $('manual-pagenums').innerHTML =
      `<button class="pg-btn" ${manualPage <= 1 ? 'disabled' : ''} onclick="manualGoto(${manualPage - 1})" title="Previous page">‹</button>` +
      wanted.map(p => p === '…'
        ? '<span class="pg-ellipsis">…</span>'
        : `<button class="pg-btn ${p === manualPage ? 'active' : ''}" onclick="manualGoto(${p})">${p}</button>`
      ).join('') +
      `<button class="pg-btn" ${manualPage >= pages ? 'disabled' : ''} onclick="manualGoto(${manualPage + 1})" title="Next page">›</button>`;

    const parseResult = r => {
      if (!r) return null;
      if (typeof r === 'object') return r;
      try { return JSON.parse(r); } catch { return null; }
    };
    const fmtTime = ts => {
      if (!ts) return '—';
      const dt = new Date(Number(ts));
      if (isNaN(dt.getTime())) return '—';
      const same = dt.toDateString() === new Date().toDateString();
      const hm = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
      return same ? hm : `${dt.getDate()}/${dt.getMonth() + 1} ${hm}`;
    };
    const shortUrl = u => {
      try {
        const x = new URL(u);
        const s = (x.hostname.replace(/^www\./, '') + x.pathname).replace(/\/$/, '');
        return s.length > 48 ? s.slice(0, 47) + '…' : s;
      } catch { return String(u || '').slice(0, 48); }
    };

    tbody.innerHTML = pageJobs.map(j => {
      const result = parseResult(j.result);

      // Destinations with account names
      const dests = (j.dest_platforms || '').split(',').map(d2 => {
        const [plat, acctId] = d2.split(':');
        const m = PLATFORM_META[plat];
        if (!m) return '';
        const acc = acctId ? accById[acctId] : null;
        const who = acc ? (acc.username || `#${acctId}`) : (plat === 'youtube' ? 'YouTube' : m.label);
        return `<span class="plat-pill ${m.cls}">${m.icon} ${esc(who)}</span>`;
      }).join(' ');

      // Timing: downloaded → uploaded
      const dl = result?.downloaded_at;
      const ul = result?.uploaded_at;
      const timing = (dl || ul)
        ? `<div class="cell-sub">⬇ ${fmtTime(dl)} &nbsp;→&nbsp; ⬆ ${fmtTime(ul)}</div>`
        : `<span class="muted">—</span>`;

      // Published links per platform
      const links = [];
      if (result) {
        for (const [plat, r] of Object.entries(result)) {
          const m = PLATFORM_META[plat];
          if (!m || !r || typeof r !== 'object') continue;
          if (r.success && r.url) {
            links.push(`<a class="plat-pill ${m.cls}" href="${esc(r.url)}" target="_blank" rel="noopener" title="${esc(r.url)}">${m.icon} view</a>`);
          } else if (r.success) {
            links.push(`<span class="plat-pill ${m.cls}" title="uploaded (URL not captured)">${m.icon} ✓</span>`);
          } else if (r.error) {
            links.push(`<span class="plat-pill ${m.cls}" style="opacity:.55" title="${esc(r.error)}">${m.icon} ✕</span>`);
          }
        }
      }

      const LIVE_JOB = ['processing', 'downloading', 'analyzing', 'voiceover', 'editing', 'generating_metadata', 'uploading'].includes(j.status);
      const badge = j.status === 'done' ? '<span class="badge ok"><span class="badge-dot"></span> Done</span>'
        : j.status === 'failed' ? `<span class="badge err" title="${esc(j.error)}"><span class="badge-dot"></span> Failed</span>`
        : j.status === 'cancelled' ? '<span class="badge idle">⊘ Cancelled</span>'
        : LIVE_JOB
        ? `<span class="badge run"><span class="badge-dot"></span> ${j.status.replace(/_/g,' ')}</span>`
        : '<span class="badge idle">Queued</span>';

      return `<tr>
        <td>
          <div class="cell-title" title="${esc(j.title || shortUrl(j.url))}">${esc(j.title || shortUrl(j.url))}</div>
          <div class="cell-sub"><a href="${esc(j.url)}" target="_blank" rel="noopener" title="${esc(j.url)}">${esc(shortUrl(j.url))}</a> · ${timeAgo(j.created_at)}</div>
        </td>
        <td>${dests || '—'}</td>
        <td>${badge}</td>
        <td>${timing}</td>
        <td>${links.join(' ') || '<span class="muted">—</span>'}</td>
        <td class="actions-cell">
          <button class="btn ghost sm" onclick="downloadPlan('j${j.id}')" title="Download edit-plan JSON" aria-label="Download edit-plan JSON">⬇ JSON</button>
          ${LIVE_JOB ? `<button class="btn danger sm" onclick="cancelManualJob(${j.id})" title="Cancel job" aria-label="Cancel job">⊘</button>` : ''}
          ${['queued','failed'].includes(j.status) ? `<button class="btn danger sm" onclick="delManualJob(${j.id})" title="Delete job" aria-label="Delete job">✕</button>` : ''}
        </td>
      </tr>`;
    }).join('');
  } catch (e) {
    console.error('loadManualJobs:', e);
    showLoadError($('manual-empty'), "Couldn't load manual jobs.", loadManualJobs, table);
  } finally {
    endLoad(table);
  }
}

async function delManualJob(id) {
  if (!confirm('Delete this job?')) return;
  try {
    await api(`/api/manual/jobs/${id}`, { method: 'DELETE' });
    toast('Job deleted');
    loadManualJobs();
  } catch (e) { toast(e.message, 'err'); }
}

/* ===== Helpers ===== */
function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function timeAgo(ts) {
  if (!ts) return '—';
  const diff = Math.floor((Date.now() - new Date(ts).getTime()) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

/* ===== Auth (login / signup / logout) ===== */
const authScreen = $('auth-screen');

function showAuth() { if (authScreen) authScreen.style.display = 'flex'; }
function hideAuth() { if (authScreen) authScreen.style.display = 'none'; }
function setAuthError(msg) { const el = $('auth-error'); if (el) el.textContent = msg || ''; }

function authTab(which) {
  const isLogin = which === 'login';
  $('auth-tab-login')?.classList.toggle('active', isLogin);
  $('auth-tab-register')?.classList.toggle('active', !isLogin);
  const lf = $('auth-login-form'); if (lf) lf.style.display = isLogin ? '' : 'none';
  const rf = $('auth-register-form'); if (rf) rf.style.display = isLogin ? 'none' : '';
  setAuthError('');
}
$('auth-tab-login')?.addEventListener('click', () => authTab('login'));
$('auth-tab-register')?.addEventListener('click', () => authTab('register'));

function afterLogin(d) {
  localStorage.setItem('nova_session', d.token);
  hideAuth();
  if (appStarted) {
    toast(`Welcome back, ${d.user.username}!`);
    loadState();
    initRoute();
  } else {
    startApp(d.user);
  }
}

$('auth-login-form')?.addEventListener('submit', async e => {
  e.preventDefault();
  setAuthError('');
  const btn = $('au-login-btn');
  btn.disabled = true; btn.textContent = 'Logging in…';
  try {
    const d = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        identity: $('au-identity').value.trim(),
        password: $('au-login-pass').value,
      }),
    });
    afterLogin(d);
  } catch (e2) {
    setAuthError(e2.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Log in';
  }
});

$('auth-register-form')?.addEventListener('submit', async e => {
  e.preventDefault();
  setAuthError('');
  const btn = $('au-register-btn');
  btn.disabled = true; btn.textContent = 'Creating…';
  try {
    const d = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        username: $('au-user').value.trim(),
        email: $('au-email').value.trim(),
        password: $('au-register-pass').value,
      }),
    });
    toast(`Account created — welcome, ${d.user.username}!`);
    afterLogin(d);
  } catch (e2) {
    setAuthError(e2.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Create account';
  }
});

$('btn-logout')?.addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch (_) {}
  localStorage.removeItem('nova_session');
  location.reload();
});

/* ===== Init ===== */
let appStarted = false;

async function startApp(user) {
  if (appStarted) return;
  appStarted = true;
  $('auth-username').textContent = user?.username ? `@${user.username}` : '';
  hideAuth();

  loadState();
  initRoute();

  // Handle OAuth callback
  const params = new URLSearchParams(window.location.search);
  if (params.get('yt') === 'connected') {
    const ch = params.get('channel');
    toast(ch ? `YouTube connected: ${ch}` : 'YouTube connected successfully!');
    window.history.replaceState({}, '', window.location.pathname);
    switchView('youtube');
  } else if (params.get('yt') === 'error') {
    toast('YouTube connection failed: ' + (params.get('msg') || 'unknown'), 'err');
    window.history.replaceState({}, '', window.location.pathname);
  }

  // Poll every 30s
  setInterval(() => {
    loadState();
    const active = document.querySelector('.view.active')?.id;
    if (active === 'view-dashboard') { loadDashboard(); loadLive(); }
    if (active === 'view-sources') loadTasks();
    if (active === 'view-activity') loadVideos();
    if (active === 'view-manual') loadManualJobs();
  }, 30000);
}

(async () => {
  const token = localStorage.getItem('nova_session');
  if (token) {
    try {
      const d = await api('/api/auth/me');
      await startApp(d.user);
      return;
    } catch (_) {
      localStorage.removeItem('nova_session');
    }
  }
  showAuth();
})();

/* ===== Settings: API keys + service config ===== */
const settingsState = { keys: [], services: [], settings: {}, specs: {} };
const cookieState = { accounts: [], editing: null };

function credDate(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleDateString();
}

function credNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return n >= 1000 ? n.toLocaleString() : String(n);
}

function settingsActionBtn(text, act, id) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn ghost sm';
  b.dataset.act = act;
  b.dataset.id = String(id);
  b.textContent = text;
  return b;
}

function keyServiceKind() {
  const sel = $('kf-service');
  return settingsState.services.find(s => s.id === sel?.value)?.kind || 'key';
}

function syncKeyForm() {
  const cookies = keyServiceKind() === 'cookies';
  if ($('kf-value-group')) $('kf-value-group').style.display = cookies ? 'none' : '';
  if ($('kf-cookies-group')) $('kf-cookies-group').style.display = cookies ? '' : 'none';
  if ($('kf-value')) $('kf-value').required = !cookies;
  if ($('kf-submit')) {
    $('kf-submit').textContent = keyEditingId ? (cookies ? 'Update cookies' : 'Update key') : cookies ? 'Add cookies' : 'Add key';
  }
}

let keyEditingId = null;

function resetKeyForm() {
  keyEditingId = null;
  if ($('kf-value')) $('kf-value').value = '';
  if ($('kf-cookies')) $('kf-cookies').value = '';
  if ($('kf-label')) $('kf-label').value = '';
  if ($('kf-priority')) $('kf-priority').value = '0';
  if ($('kf-service')) $('kf-service').disabled = false;
  if ($('kf-cancel')) $('kf-cancel').style.display = 'none';
  syncKeyForm();
}

function editKey(k) {
  keyEditingId = k.id;
  if ($('kf-service')) {
    $('kf-service').value = k.service;
    $('kf-service').disabled = true;
  }
  if ($('kf-label')) $('kf-label').value = k.label || '';
  if ($('kf-priority')) $('kf-priority').value = String(k.priority);
  if ($('kf-value')) $('kf-value').value = '';
  if ($('kf-cookies')) $('kf-cookies').value = '';
  if ($('kf-cancel')) $('kf-cancel').style.display = '';
  syncKeyForm();
}

function renderKeyServices() {
  const sel = $('kf-service');
  if (!sel) return;
  const current = sel.value;
  sel.innerHTML = '';
  for (const s of settingsState.services) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.kind === 'cookies' ? `${s.label} (file)` : s.label;
    sel.appendChild(opt);
  }
  if (settingsState.services.some(s => s.id === current)) sel.value = current;
  syncKeyForm();
}

function keyHealthText(k) {
  if (k.kind === 'cookies') {
    const st = k.cookie_stats || {};
    const bits = [];
    if (st.count) bits.push(`${st.count} cookies`);
    if (st.expires_at) bits.push(`expires ${credDate(st.expires_at)}`);
    else if (st.count) bits.push('session only');
    return bits.join(' · ') || '—';
  }
  const m = k.meta || {};
  const bits = [];
  if (m.limit_remaining !== null && m.limit_remaining !== undefined) bits.push(`left ${credNum(m.limit_remaining)}`);
  else if (m.limit !== null && m.limit !== undefined && m.limit !== '') bits.push(`limit ${credNum(m.limit)}`);
  if (m.usage !== null && m.usage !== undefined) bits.push(`used ${credNum(m.usage)}`);
  if (m.rate_remaining) bits.push(`rate ${m.rate_remaining}`);
  if (m.models) bits.push(`${m.models} models`);
  if (m.owners) bits.push(`${m.owners} owners`);
  if (m.account) bits.push(String(m.account));
  if (m.verified === true) bits.push('verified');
  if (m.check) bits.push(m.check);
  return bits.join(' · ') || '—';
}

const KEY_BADGES = {
  active: ['ok', 'active'],
  expired: ['err', 'expired'],
  quota: ['warn', 'limit hit'],
  invalid: ['warn', 'invalid'],
  error: ['err', 'error'],
};

function renderCredSummary() {
  const el = $('cred-summary');
  if (!el) return;
  let expired = 0;
  let quota = 0;
  let failing = 0;
  let disabled = 0;
  let total = 0;

  for (const k of settingsState.keys) {
    total++;
    if (!k.enabled) {
      disabled++;
      continue;
    }
    const st = String(k.status || 'active').toLowerCase();
    if (st === 'expired' || k.cookie_stats?.expired) expired++;
    else if (st === 'quota') quota++;
    else if (st !== 'active') failing++;
  }
  for (const a of cookieState.accounts) {
    total++;
    const st = String(a.status || 'active').toLowerCase();
    if (a.cookie_stats?.expired || st === 'expired') expired++;
    else if (st !== 'active') failing++;
  }

  el.textContent = '';
  el.style.color = '';
  if (!total) {
    el.textContent = 'No credentials stored yet.';
    return;
  }
  if (!expired && !quota && !failing) {
    el.textContent = `${total} credential${total === 1 ? '' : 's'} ready`;
    return;
  }
  const parts = [];
  if (expired) parts.push(`${expired} expired`);
  if (quota) parts.push(`${quota} at limit`);
  if (failing) parts.push(`${failing} failing`);
  if (disabled) parts.push(`${disabled} disabled`);
  el.textContent = `Needs attention: ${parts.join(' · ')}`;
  el.style.color = 'var(--red)';
}

function renderKeys() {
  const table = $('keys-table');
  const empty = $('keys-empty');
  if (!table || !empty) return;
  const tbody = table.querySelector('tbody');
  tbody.innerHTML = '';
  const keys = settingsState.keys;
  table.style.display = keys.length ? '' : 'none';
  empty.style.display = keys.length ? 'none' : '';

  for (const k of keys) {
    const tr = document.createElement('tr');
    const cells = [];

    const svc = document.createElement('td');
    svc.textContent = settingsState.services.find(s => s.id === k.service)?.label || k.service;
    cells.push(svc);

    const label = document.createElement('td');
    label.textContent = k.label || '—';
    cells.push(label);

    const key = document.createElement('td');
    key.className = 'key-mono';
    key.textContent = k.kind === 'cookies' ? `${k.value_len} chars` : k.hint;
    cells.push(key);

    const pri = document.createElement('td');
    pri.textContent = String(k.priority);
    cells.push(pri);

    const status = document.createElement('td');
    const badge = document.createElement('span');
    const [cls, text] = !k.enabled
      ? ['idle', 'disabled']
      : KEY_BADGES[String(k.status || '').toLowerCase()] || ['ok', 'active'];
    badge.className = `badge ${cls}`;
    badge.textContent = text;
    if (k.last_error) badge.title = k.last_error;
    status.appendChild(badge);
    cells.push(status);

    const health = document.createElement('td');
    health.className = 'key-mono';
    health.textContent = keyHealthText(k);
    if (k.last_error && k.status !== 'active') health.title = k.last_error;
    else if (k.checked_at) health.title = `Checked ${new Date(k.checked_at).toLocaleString()}`;
    cells.push(health);

    const used = document.createElement('td');
    used.textContent = k.used_count ? `${k.used_count}×` : '—';
    if (k.last_used) used.title = new Date(k.last_used).toLocaleString();
    cells.push(used);

    const actions = document.createElement('td');
    actions.className = 'actions-cell';
    actions.append(
      settingsActionBtn(k.enabled ? 'Disable' : 'Enable', 'toggle', k.id),
      settingsActionBtn('Check', 'check', k.id),
      settingsActionBtn('Update', 'edit', k.id),
      settingsActionBtn('Delete', 'del', k.id)
    );
    cells.push(actions);

    tr.append(...cells);
    tbody.appendChild(tr);
  }
  renderCredSummary();
}

function renderCookies() {
  const table = $('cookie-table');
  const empty = $('cookie-empty');
  if (!table || !empty) return;
  const tbody = table.querySelector('tbody');
  tbody.innerHTML = '';
  const rows = cookieState.accounts;
  table.style.display = rows.length ? '' : 'none';
  empty.style.display = rows.length ? 'none' : '';

  for (const a of rows) {
    const tr = document.createElement('tr');
    const st = a.cookie_stats || {};

    const platform = document.createElement('td');
    platform.textContent = String(a.platform || '').replace(/^./, c => c.toUpperCase());
    tr.appendChild(platform);

    const account = document.createElement('td');
    account.textContent = a.username || '—';
    tr.appendChild(account);

    const cookies = document.createElement('td');
    cookies.className = 'key-mono';
    cookies.textContent = st.count ? `${st.count} cookies` : 'none';
    tr.appendChild(cookies);

    const expires = document.createElement('td');
    expires.className = 'key-mono';
    expires.textContent = st.expires_at ? credDate(st.expires_at) : st.count ? 'session' : '—';
    tr.appendChild(expires);

    const status = document.createElement('td');
    const badge = document.createElement('span');
    const [cls, text] = st.expired
      ? ['err', 'expired']
      : String(a.status || 'active') !== 'active'
        ? ['warn', String(a.status)]
        : ['ok', 'active'];
    badge.className = `badge ${cls}`;
    badge.textContent = text;
    if (st.expired && st.expires_at) badge.title = `Expired on ${credDate(st.expires_at)}`;
    status.appendChild(badge);
    tr.appendChild(status);

    const actions = document.createElement('td');
    actions.className = 'actions-cell';
    actions.append(settingsActionBtn('Update', 'edit', a.id), settingsActionBtn('Delete', 'del', a.id));
    tr.appendChild(actions);

    tbody.appendChild(tr);
  }
  renderCredSummary();
}

async function loadCookies() {
  try {
    const r = await api('/api/accounts');
    cookieState.accounts = r.accounts || [];
  } catch (_) {
    cookieState.accounts = [];
  }
  renderCookies();
}

function fillCookieForm(account) {
  cookieState.editing = account ? account.id : null;
  const sel = $('cf-platform');
  if (sel) {
    const p = account ? String(account.platform || 'facebook').toLowerCase() : 'facebook';
    if (!Array.from(sel.options).some(o => o.value === p)) {
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = p;
      sel.appendChild(opt);
    }
    sel.value = p;
  }
  if ($('cf-username')) $('cf-username').value = account ? account.username || '' : '';
  if ($('cf-proxy')) $('cf-proxy').value = account ? account.proxy || '' : '';
  if ($('cf-country')) $('cf-country').value = account ? account.country || '' : '';
  if ($('cf-cookies')) $('cf-cookies').value = '';
  if ($('cf-submit')) $('cf-submit').textContent = account ? 'Update cookies' : 'Save account';
  if ($('cf-cancel')) $('cf-cancel').style.display = account ? '' : 'none';
}


function fillSettingsForm() {
  const s = settingsState.settings || {};
  if ($('sf-download')) $('sf-download').value = s.download_provider || '';
  if ($('sf-analyze')) $('sf-analyze').value = s.analyze_provider || '';
  if ($('sf-quality')) $('sf-quality').value = s.video_quality ?? '';
  if ($('sf-pollmin')) $('sf-pollmin').value = s.poll_min ?? '';
  if ($('sf-pollmax')) $('sf-pollmax').value = s.poll_max ?? '';
  if ($('sf-maxsecs')) $('sf-maxsecs').value = s.max_secs ?? 60;
  if ($('sf-cookies')) $('sf-cookies').value = '';
  if ($('sf-cookies-state')) {
    $('sf-cookies-state').textContent = s.yt_cookies_set ? `(saved · ${s.yt_cookies_len} chars)` : '(none)';
  }
}

async function loadSettings() {
  const empty = $('keys-empty');
  startLoad(empty);
  try {
    const [k, s] = await Promise.all([api('/api/keys'), api('/api/settings')]);
    settingsState.keys = k.keys || [];
    settingsState.services = k.services || [];
    settingsState.settings = s.settings || {};
    settingsState.specs = s.specs || {};
    endLoad(empty);
    renderKeyServices();
    renderKeys();
    fillSettingsForm();
    loadDetectorHealth();
    loadCookies();
  } catch (e) {
    endLoad(empty);
    showLoadError(empty, "Couldn't load settings.", loadSettings, $('keys-table'));
  }
}

async function reloadKeys() {
  const r = await api('/api/keys');
  settingsState.keys = r.keys || [];
  renderKeys();
}

function diagItem(label, value, cls = '', mono = false) {
  const box = document.createElement('div');
  box.className = 'diag-item';
  const l = document.createElement('span');
  l.className = 'diag-label';
  l.textContent = label;
  const v = document.createElement('span');
  v.className = `diag-value ${cls}${mono ? ' mono' : ''}`.trim();
  v.textContent = String(value ?? '—');
  box.append(l, v);
  return box;
}

async function fetchPollerStatus(timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(FASTPOLL + '/status', { cache: 'no-store', signal: ctrl.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

async function loadDetectorHealth() {
  const grid = $('diag-grid');
  if (!grid) return;
  grid.innerHTML = '';
  const loading = document.createElement('div');
  loading.className = 'empty-state';
  loading.textContent = 'Checking poller…';
  grid.appendChild(loading);

  let r = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      r = await fetchPollerStatus();
      break;
    } catch (_) {
      if (attempt === 0) {
        loading.textContent = 'Waking poller…';
        await new Promise((res) => setTimeout(res, 4000));
      }
    }
  }

  if (!r) {
    grid.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'empty-state error';
    const msg = document.createElement('p');
    msg.textContent = 'Poller unreachable. The Render instance may be waking up.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn ghost sm';
    btn.textContent = 'Retry';
    btn.addEventListener('click', loadDetectorHealth);
    box.append(msg, btn);
    grid.appendChild(box);
    return;
  }

  const watch = r?.reap && typeof r.reap.watch === 'number' ? r.reap.watch : 0;
  const interval = Array.isArray(r.poll_interval) ? `${r.poll_interval[0]}–${r.poll_interval[1]}s` : '—';
  const lastPoll = r.last_poll ? new Date(r.last_poll * 1000).toLocaleTimeString() : '—';
  const online = r.service === 'fastpoll';

  grid.innerHTML = '';
  grid.append(
    diagItem('Poller', online ? 'online' : 'unknown', online ? 'ok' : ''),
    diagItem('Last poll', lastPoll),
    diagItem('Interval', interval),
    diagItem('Shorts limit', r.max_secs ? `${r.max_secs}s` : 'off'),
    diagItem('Watching', String(watch)),
    diagItem('Detector error', r.task_err || 'none', r.task_err ? 'err' : 'ok', !!r.task_err),
    diagItem('Checked', new Date().toLocaleTimeString())
  );
}

$('kf-service')?.addEventListener('change', syncKeyForm);

$('kf-cancel')?.addEventListener('click', () => {
  resetKeyForm();
  syncKeyForm();
});

$('key-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('kf-submit');
  const isCookies = keyServiceKind() === 'cookies';
  const editing = keyEditingId;
  const payload = {
    service: $('kf-service').value,
    label: $('kf-label').value.trim(),
    value: isCookies ? $('kf-cookies').value : $('kf-value').value,
    priority: Number($('kf-priority').value) || 0,
  };
  if (!payload.value.trim()) {
    toast(editing ? 'Paste the new value first' : isCookies ? 'Paste the cookies file first' : 'Paste an API key first', 'err');
    return;
  }
  btn.disabled = true;
  btn.textContent = editing ? 'Saving…' : 'Adding…';
  try {
    const r = editing
      ? await api(`/api/keys/${editing}`, { method: 'PATCH', body: JSON.stringify(payload) })
      : await api('/api/keys', { method: 'POST', body: JSON.stringify(payload) });
    settingsState.keys = r.keys || [];
    renderKeys();
    const wasEditing = !!editing;
    resetKeyForm();
    toast(wasEditing ? (isCookies ? 'Cookies updated' : 'Key updated') : isCookies ? 'Cookies saved' : 'API key added');
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
    syncKeyForm();
  }
});

$('keys-table')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = Number(btn.dataset.id);
  const act = btn.dataset.act;
  try {
    if (act === 'toggle') {
      const k = settingsState.keys.find(x => x.id === id);
      if (!k) return;
      await api(`/api/keys/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !k.enabled }) });
      toast(k.enabled ? 'Key disabled' : 'Key enabled');
    } else if (act === 'edit') {
      const k = settingsState.keys.find(x => x.id === id);
      if (!k) return;
      editKey(k);
      $('kf-label')?.focus();
    } else if (act === 'check') {
      const r = await api(`/api/keys/${id}/check`, { method: 'POST' });
      const health = keyHealthText((r.keys || []).find(x => x.id === id) || { meta: r.meta });
      toast(
        r.ok ? `Key OK${health && health !== '—' ? ' · ' + health : ''}` : `${r.status}: ${r.error || 'check failed'}`,
        r.ok ? 'ok' : 'err'
      );
    } else if (act === 'del') {
      if (!confirm('Delete this API key?')) return;
      await api(`/api/keys/${id}`, { method: 'DELETE' });
      toast('Key deleted');
    }
    await reloadKeys();
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('cookie-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('cf-submit');
  const cookies = $('cf-cookies').value.trim();
  if (!cookies) {
    toast('Paste the cookies file first', 'err');
    return;
  }
  const payload = {
    platform: $('cf-platform').value,
    username: $('cf-username').value.trim(),
    proxy: $('cf-proxy').value.trim(),
    country: $('cf-country').value.trim(),
    cookies,
  };
  const editing = cookieState.editing;
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    if (editing) {
      await api(`/api/accounts/${editing}`, { method: 'PATCH', body: JSON.stringify(payload) });
      toast('Cookies updated');
    } else {
      await api('/api/accounts', { method: 'POST', body: JSON.stringify(payload) });
      toast('Account added');
    }
    fillCookieForm(null);
    await loadCookies();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = cookieState.editing ? 'Update cookies' : 'Save account';
  }
});

$('cf-cancel')?.addEventListener('click', () => fillCookieForm(null));

$('cookie-table')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = Number(btn.dataset.id);
  const act = btn.dataset.act;
  try {
    if (act === 'edit') {
      const acc = cookieState.accounts.find(a => a.id === id);
      if (!acc) return;
      fillCookieForm(acc);
      $('cf-cookies')?.focus();
    } else if (act === 'del') {
      if (!confirm('Delete this account and its cookies?')) return;
      await api(`/api/accounts/${id}`, { method: 'DELETE' });
      toast('Account deleted');
      if (cookieState.editing === id) fillCookieForm(null);
      await loadCookies();
    }
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('settings-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('sf-submit');
  const body = {};
  const putNum = (key, raw, min, max) => {
    if (raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${key} must be a number`);
    if (n < min || n > max) throw new Error(`${key} must be ${min}–${max}`);
    body[key] = n;
    return n;
  };
  try {
    if ($('sf-download').value) body.download_provider = $('sf-download').value;
    if ($('sf-analyze').value) body.analyze_provider = $('sf-analyze').value;
    try {
      putNum('video_quality', $('sf-quality').value, 360, 2160);
      putNum('poll_min', $('sf-pollmin').value, 5, 300);
      putNum('poll_max', $('sf-pollmax').value, 5, 600);
      putNum('max_secs', $('sf-maxsecs').value, 10, 600);
    } catch (err) {
      toast(err.message, 'err');
      return;
    }
    const cookies = $('sf-cookies').value.trim();
    if (cookies) body.yt_cookies = cookies;

    btn.disabled = true;
    btn.textContent = 'Saving…';
    const r = await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
    settingsState.settings = r.settings || {};
    fillSettingsForm();
    toast('Config saved');
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save config';
  }
});

$('sf-clear-cookies')?.addEventListener('click', async () => {
  if (!confirm('Remove the stored YouTube cookies?')) return;
  try {
    const r = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ yt_cookies: null }) });
    settingsState.settings = r.settings || {};
    fillSettingsForm();
    toast('Cookies cleared');
  } catch (err) {
    toast(err.message, 'err');
  }
});

$('btn-settings-refresh')?.addEventListener('click', () => {
  loadSettings();
  toast('Refreshed');
});
