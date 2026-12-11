// MES-Lite frontend: vanilla JS single-page app (no build step)
const $app = document.getElementById('app');
const state = { token: localStorage.getItem('token'), user: null, org: '', chatOpen: false, chatHistory: [] };
const { LANGS, t, getLang, setLang, applyDom, guide } = window.I18N;
new MutationObserver(() => applyDom($app)).observe($app, { childList: true, subtree: true });

function langSelectHtml() {
  return `<select id="langsel" aria-label="Language" style="min-width:0;padding:4px 8px;font-size:12px">${LANGS.map(([c, n]) => `<option value="${c}" ${c === getLang() ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>`;
}
function wireLangSelect(rerender) {
  const s = $('#langsel');
  if (!s) return;
  s.onchange = async () => {
    setLang(s.value);
    if (state.token) { try { await put('/auth/language', { lang: s.value }); if (state.user) state.user.lang = s.value; } catch {} }
    rerender();
  };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => (n == null ? '' : Number(n).toLocaleString(undefined, { maximumFractionDigits: 3 }));
const dt = (s) => (s ? s.replace('T', ' ').slice(0, 16) : '');
const badge = (v) => `<span class="badge b-${esc(v)}">${esc(String(v).replace('_', ' '))}</span>`;
const $ = (sel, root = document) => root.querySelector(sel);

function toast(msg, isErr) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = isErr ? 'err' : ''; t.style.display = 'block';
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.style.display = 'none'), isErr ? 5000 : 2500);
}

async function api(method, url, body) {
  const res = await fetch('/api' + url, {
    method, headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {}; try { data = await res.json(); } catch {}
  if (res.status === 401 && state.token) { logout(); throw new Error('Session expired'); }
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}
const get = (u) => api('GET', u), post = (u, b) => api('POST', u, b || {}), put = (u, b) => api('PUT', u, b || {});

// run an async action, show errors as toasts
const act = (fn, okMsg) => async (e) => {
  if (e && e.preventDefault) e.preventDefault();
  try { await fn(e); if (okMsg) toast(okMsg); } catch (err) { toast(err.message, true); }
};
const formData = (form) => Object.fromEntries(new FormData(form).entries());
const isOwner = () => state.user && state.user.role === 'owner';
const isAdmin = () => state.user && (state.user.role === 'owner' || state.user.role === 'admin');
const can = (...roles) => state.user && (isAdmin() || roles.includes(state.user.role));

function logout() { localStorage.removeItem('token'); state.token = null; state.user = null; state.chatHistory = []; state.chatOpen = false; render(); }

const PAGE_SIZE = 50;
const tipsHidden = () => localStorage.getItem('hide_tips') === '1';
function guideBanner(key) {
  if (tipsHidden()) return '';
  const b = (guide().banners || {})[key];
  if (!b) return '';
  return `<div class="guide"><div><b>${esc(b[0])}:</b> ${esc(b[1])}</div><button type="button" class="sec" data-hidetips style="padding:3px 9px;font-size:11.5px;white-space:nowrap">${esc(t('Hide tips'))}</button></div>`;
}
function wireTips(root, rerender) {
  root.querySelectorAll('[data-hidetips]').forEach((b) => (b.onclick = () => {
    localStorage.setItem('hide_tips', '1');
    toast('Tips hidden — click ? Guide anytime to show them again');
    rerender();
  }));
}
function stepperHtml(steps, current) {
  if (current === 'cancelled') return `<div class="stepper"><span class="step" style="background:#eee;color:#667085">${esc(t('Cancelled'))}</span></div>`;
  const idx = steps.indexOf(current);
  return `<div class="stepper">${steps.map((s, i) => {
    const cls = i < idx ? 'done' : (i === idx ? 'now' : '');
    const rawLabel = s.replace('_', ' ');
    const label = t(rawLabel[0].toUpperCase() + rawLabel.slice(1));
    return `<span class="step ${cls}">${i < idx ? '✓ ' : ''}${esc(label)}</span>`;
  }).join('<span class="muted">→</span>')}</div>`;
}
const nextHint = (key) => `<div class="nextbox">${(guide().next || {})[key] || ''}</div>`;

function setupChecklistHtml(s) {
  if (!s || !can('planner')) return '';
  const allDone = s.items > 0 && s.boms > 0 && s.movements > 0 && s.work_orders > 0 && (s.inspections > 0 || s.shipments > 0);
  if (allDone || localStorage.getItem('hide_setup') === '1') return '';
  const c = guide().checklist;
  const tasks = [
    [s.items > 0, c.steps[0], '#/items'],
    [s.boms > 0, c.steps[1], '#/items'],
    [s.movements > 0, c.steps[2], '#/stock'],
    [s.work_orders > 0, c.steps[3], '#/wo'],
    [s.inspections > 0 || s.shipments > 0, c.steps[4], '#/quality'],
  ];
  return `<div class="card" style="border-color:#c7dbff;background:#f8fbff;margin-bottom:16px">
    <div class="top"><div><h2 style="margin:0">${esc(c.title)}</h2><p class="muted" style="margin:2px 0 0">${esc(c.subtitle)}</p></div>
      <div class="row">${s.items === 0 && can('planner') ? `<button type="button" id="seed">${esc(t('Load Sample Factory'))}</button>` : ''}<button type="button" class="sec" id="hidesetup" style="font-size:12px">${esc(t('Dismiss'))}</button></div>
    </div>
    <div class="chkgrid">${tasks.map(([done, label, href]) => `<a class="chk ${done ? 'done' : ''}" href="${href}"><span>${done ? '✓' : '○'}</span><span>${esc(label)}</span></a>`).join('')}</div>
  </div>`;
}
function wireSetupChecklist(el, reload) {
  const seed = $('#seed', el), hs = $('#hidesetup', el);
  if (seed) seed.onclick = act(async () => { const r = await post('/org/seed-demo'); toast(r.summary || 'Sample factory loaded'); reload(); });
  if (hs) hs.onclick = () => { localStorage.setItem('hide_setup', '1'); reload(); };
}

function guideModalHtml() {
  const g = guide().modal;
  return `<div class="modal-bg" id="gmodal">
    <div class="modal">
      <div class="top"><h2 style="margin:0">${esc(g.title)}</h2><button type="button" class="sec" id="gclose" style="padding:3px 10px">${esc(t('Close'))}</button></div>
      <p class="muted">${esc(g.intro)}</p>
      <ol style="padding-left:18px;line-height:1.65">
        ${g.steps.map((st) => `<li><b>${esc(st.title)} (<a href="${st.href}">${esc(st.link)}</a>${st.link2 ? ` / <a href="${st.href2}">${esc(st.link2)}</a>` : ''}):</b> ${esc(st.desc)}</li>`).join('')}
      </ol>
      <h2 style="margin-top:14px">${esc(g.glossaryTitle)}</h2>
      <p style="font-size:13px;line-height:1.6;margin:4px 0">
        ${g.glossary.map(([term, def]) => `<b>${esc(term)}:</b> ${esc(def)}`).join(' · ')}
      </p>
      <div class="row" style="margin-top:14px">
        <button type="button" class="sec" id="showtips">${esc(g.showTips)}</button>
        <button type="button" class="sec" id="showsetup">${esc(g.showSetup)}</button>
      </div>
    </div>
  </div>`;
}
function wireGuideModal() {
  const m = $('#gmodal'), btn = $('#helpbtn');
  if (!m || !btn) return;
  btn.onclick = () => m.classList.add('open');
  $('#gclose').onclick = () => m.classList.remove('open');
  m.onclick = (e) => { if (e.target === m) m.classList.remove('open'); };
  m.querySelectorAll('a').forEach((a) => (a.onclick = () => m.classList.remove('open')));
  $('#showtips').onclick = () => { localStorage.removeItem('hide_tips'); m.classList.remove('open'); render(); toast('Page tips enabled'); };
  $('#showsetup').onclick = () => { localStorage.removeItem('hide_setup'); m.classList.remove('open'); location.hash = '#/dashboard'; render(); };
}
async function fetchPage(path, params, page) {
  const qs = new URLSearchParams({ ...params, limit: PAGE_SIZE + 1, offset: page * PAGE_SIZE });
  for (const [k, v] of [...qs.entries()]) if (!v && v !== '0') qs.delete(k);
  const all = await get(`${path}?${qs}`);
  return { rows: all.slice(0, PAGE_SIZE), hasMore: all.length > PAGE_SIZE };
}
function pagerHtml(q, page, hasMore, placeholder = 'Search…', extra = '') {
  return `<div class="top" style="margin-bottom:10px"><form class="row" data-search><input name="q" value="${esc(q)}" placeholder="${esc(placeholder)}" style="min-width:190px">${extra}<button class="sec">Search</button></form>
    <div class="row"><button type="button" class="sec" data-pg="-1" ${page <= 0 ? 'disabled' : ''}>← Prev</button><span class="muted">Page ${page + 1}</span><button type="button" class="sec" data-pg="1" ${hasMore ? '' : 'disabled'}>Next →</button></div></div>`;
}
function wirePager(root, stateObj, reload) {
  const sf = $('[data-search]', root);
  if (sf) sf.onsubmit = (e) => { e.preventDefault(); Object.assign(stateObj, formData(sf), { page: 0 }); reload(); };
  root.querySelectorAll('[data-pg]').forEach((b) => (b.onclick = () => { stateObj.page = Math.max(0, stateObj.page + Number(b.dataset.pg)); reload(); }));
}

// ---------- routing ----------
const routes = {
  dashboard: ['Dashboard', viewDashboard],
  insights: ['Owner Insights', viewInsights, 'owner'],
  items: ['Items', viewItems, ['owner', 'admin', 'planner']],
  stock: ['Inventory', viewStock, ['owner', 'admin', 'planner', 'operator', 'quality']],
  wo: ['Work Orders', viewWorkOrders, ['owner', 'admin', 'planner', 'operator', 'quality']],
  po: ['Purchasing', viewPurchasing, ['owner', 'admin', 'planner']],
  ship: ['Shipments', viewShipments, ['owner', 'admin', 'planner', 'operator']],
  quality: ['Quality', viewQuality, ['owner', 'admin', 'planner', 'operator', 'quality']],
  trace: ['Traceability', viewTrace, ['owner', 'admin', 'planner', 'operator', 'quality']],
  data: ['Import / Export', viewData, ['owner', 'admin', 'planner']],
  team: ['Team', viewTeam, ['owner', 'admin']],
  audit: ['Audit log', viewAudit, ['owner', 'admin']],
  account: ['Account', viewAccount, false, true],
};
const hashParts = () => location.hash.replace(/^#\/?/, '').split('/');
const canRoute = (r) => {
  if (!r[2]) return true;
  if (Array.isArray(r[2])) return Boolean(state.user && r[2].includes(state.user.role));
  return r[2] === 'owner' ? isOwner() : isAdmin();
};

const NAV_GROUPS = [
  ['Operations', ['dashboard', 'insights', 'wo', 'stock', 'items']],
  ['Supply & Shipping', ['po', 'ship']],
  ['Quality & Trace', ['quality', 'trace']],
  ['Admin & Data', ['data', 'team', 'audit']],
];

async function render() {
  const rawHash = location.hash.replace(/^#\/?/, '');
  const [hashRoute, hashQs = ''] = rawHash.split('?');
  if (hashRoute === 'reset-password') {
    const token = new URLSearchParams(hashQs).get('token') || '';
    return viewAuth('reset', { token });
  }
  if (!state.token) return viewAuth();
  if (!state.user) {
    try {
      const me = await get('/me'); state.user = me.user; state.org = me.org; state.orgBilling = me.org_billing;
      if (me.user && me.user.lang && !localStorage.getItem('lang')) setLang(me.user.lang);
    } catch { return viewAuth(); }
  }
  const [page, arg, arg2] = hashParts();
  const key = routes[page] ? page : 'dashboard';
  const [, fn] = routes[key];
  if (!canRoute(routes[key])) { location.hash = '#/dashboard'; return; }
  const sideNav = NAV_GROUPS.map(([group, keys]) => {
    const links = keys.filter((k) => { const r = routes[k]; return r && !r[3] && canRoute(r); })
      .map((k) => `<a href="#/${k}" class="${k === key ? 'active' : ''}">${routes[k][0]}</a>`).join('');
    return links ? `<div class="nav-group">${group}</div><nav>${links}</nav>` : '';
  }).join('');
  $app.innerHTML = `<div class="shell">
    <div id="sidebg"></div>
    <aside class="sidebar" id="side"><div class="brand"><span>MES-Lite</span></div>${sideNav}</aside>
    <div class="content">
      <div class="topbar">
        <div class="row" style="align-items:center;min-width:0"><button type="button" class="sec" id="menubtn">☰</button><span class="org">${esc(state.org)}</span></div>
        <div class="who"><button type="button" class="sec" id="voicebtn" style="padding:4px 10px;font-size:12px">🎤 Voice</button><button type="button" class="sec" id="helpbtn" style="padding:4px 10px;font-size:12px">? Guide</button>${langSelectHtml()}<a href="#/account">${esc(state.user.name)}</a>${badge(state.user.role)}<button type="button" class="sec" id="lo" style="padding:4px 10px;font-size:12px">Log out</button></div>
      </div>
      <main id="main"><p class="muted">Loading…</p></main>
    </div>
  </div>${guideModalHtml()}${voiceModalHtml()}${isOwner() ? copilotHtml() : ''}`;
  wireLangSelect(render);
  wireGuideModal();
  wireVoiceModal();
  if (isOwner()) wireCopilot();
  const closeNav = () => { $('#side').classList.remove('open'); $('#sidebg').classList.remove('open'); };
  $('#menubtn').onclick = () => { const open = $('#side').classList.toggle('open'); $('#sidebg').classList.toggle('open', open); };
  $('#sidebg').onclick = closeNav;
  $('#side').querySelectorAll('a').forEach((a) => (a.onclick = closeNav));
  $('#lo').onclick = (e) => { e.preventDefault(); logout(); };
  try { await fn($('#main'), arg, arg2); wireTips($('#main'), render); } catch (err) { $('#main').innerHTML = `<div class="card neg">${esc(err.message)}</div>`; }
}
window.addEventListener('hashchange', render);

// ---------- auth ----------
let gsiPromise = null;
function loadGoogleGsi() {
  if (window.google && window.google.accounts && window.google.accounts.id) return Promise.resolve(window.google.accounts.id);
  if (gsiPromise) return gsiPromise;
  gsiPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => (window.google?.accounts?.id ? resolve(window.google.accounts.id) : reject(new Error('Google Sign-In failed to initialize')));
    s.onerror = () => { gsiPromise = null; reject(new Error('Could not load Google Sign-In script')); };
    document.head.appendChild(s);
  });
  return gsiPromise;
}

const GOOGLE_G_SVG = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M12 10.2v3.9h5.5c-.2 1.3-1.5 3.9-5.5 3.9-3.3 0-6-2.7-6-6s2.7-6 6-6c1.9 0 3.1.8 3.9 1.5l2.6-2.5C16.8 3.4 14.6 2.5 12 2.5 6.8 2.5 2.5 6.8 2.5 12s4.3 9.5 9.5 9.5c5.5 0 9.1-3.8 9.1-9.2 0-.6-.1-1.1-.2-1.6H12z"/></svg>`;

async function viewAuth(mode = 'login', extra = {}) {
  if (!state.authConfig) {
    try { state.authConfig = await get('/auth/config'); } catch { state.authConfig = { allow_public_signup: true, google_client_id: null, email_reset_enabled: false }; }
  }
  const canSignup = state.authConfig.allow_public_signup !== false;
  const googleClientId = state.authConfig.google_client_id;
  if (!canSignup && (mode === 'register' || mode === 'google_signup')) mode = 'login';

  const finishLogin = async (r) => {
    state.token = r.token; state.user = r.user; localStorage.setItem('token', r.token);
    if (r.user && r.user.lang) setLang(r.user.lang);
    const me = await get('/me'); state.org = me.org; state.orgBilling = me.org_billing;
    location.hash = '#/dashboard'; render();
  };

  if (mode === 'forgot') {
    $app.innerHTML = `<div class="auth"><div class="card"><div class="top"><h1 style="margin:0">MES-Lite</h1>${langSelectHtml()}</div>
      <h2 style="margin:4px 0 6px">Reset password</h2>
      <p class="muted" style="margin-top:0">Enter your account email to request a password reset.</p>
      <form id="ff">
        <label>Email<input name="email" type="email" required autocomplete="username" value="${esc(extra.email || '')}"></label>
        <button style="width:100%">Request password reset</button>
      </form>
      <div id="fmsg" style="margin-top:12px"></div>
      <div class="auth-links"><a href="#" id="backlogin">← Back to log in</a><a href="#" id="havetoken">Have a reset code?</a></div>
    </div></div>`;
    wireLangSelect(() => viewAuth('forgot', extra));
    $('#backlogin').onclick = (e) => { e.preventDefault(); viewAuth('login'); };
    $('#havetoken').onclick = (e) => { e.preventDefault(); viewAuth('reset'); };
    $('#ff').onsubmit = act(async (e) => {
      const r = await post('/auth/forgot-password', formData(e.target));
      $('#fmsg').innerHTML = `<div class="guide" style="margin-bottom:0"><div>${esc(r.message)}</div><button type="button" class="sec" id="goreset" style="font-size:12px;padding:4px 9px">Enter code</button></div>`;
      $('#goreset').onclick = () => viewAuth('reset');
    });
    return;
  }

  if (mode === 'reset') {
    $app.innerHTML = `<div class="auth"><div class="card"><div class="top"><h1 style="margin:0">MES-Lite</h1>${langSelectHtml()}</div>
      <h2 style="margin:4px 0 6px">Set new password</h2>
      <form id="fr">
        <label>Reset code<input name="token" required value="${esc(extra.token || '')}" placeholder="Paste reset code or link"></label>
        <label>New password (min 8 characters)<input name="new_password" type="password" minlength="8" required autocomplete="new-password"></label>
        <label>Confirm password<input name="confirm_password" type="password" minlength="8" required autocomplete="new-password"></label>
        <button style="width:100%">Update password</button>
      </form>
      <div class="auth-links"><a href="#" id="backlogin">← Back to log in</a><a href="#" id="reqcode">Request reset code</a></div>
    </div></div>`;
    wireLangSelect(() => viewAuth('reset', extra));
    $('#backlogin').onclick = (e) => {
      e.preventDefault();
      if (location.hash.startsWith('#/reset-password')) history.replaceState(null, '', location.pathname);
      viewAuth('login');
    };
    $('#reqcode').onclick = (e) => { e.preventDefault(); viewAuth('forgot'); };
    $('#fr').onsubmit = act(async (e) => {
      const d = formData(e.target);
      if (d.new_password !== d.confirm_password) throw new Error('Passwords do not match');
      const r = await post('/auth/reset-password', { token: d.token, new_password: d.new_password });
      if (location.hash.startsWith('#/reset-password')) history.replaceState(null, '', location.pathname);
      toast(r.message || 'Password updated');
      viewAuth('login');
    });
    return;
  }

  if (mode === 'google_signup') {
    $app.innerHTML = `<div class="auth"><div class="card"><div class="top"><h1 style="margin:0">MES-Lite</h1>${langSelectHtml()}</div>
      <h2 style="margin:4px 0 6px">Finish Google sign-up</h2>
      <p class="muted" style="margin-top:0">Signed in as <b>${esc(extra.email || '')}</b></p>
      <form id="fg">
        <label>Company name<input name="org_name" required></label>
        <label>Your name<input name="name" required value="${esc(extra.name || '')}"></label>
        <button style="width:100%">Create company account</button>
      </form>
      <div class="auth-links"><a href="#" id="backlogin">← Back to log in</a></div>
    </div></div>`;
    wireLangSelect(() => viewAuth('google_signup', extra));
    $('#backlogin').onclick = (e) => { e.preventDefault(); viewAuth('login'); };
    $('#fg').onsubmit = act(async (e) => {
      const d = formData(e.target);
      const r = await post('/auth/google/complete', {
        signup_token: extra.signup_token,
        org_name: d.org_name,
        name: d.name,
        lang: getLang(),
      });
      await finishLogin(r);
    });
    return;
  }

  $app.innerHTML = `<div class="auth"><div class="card"><div class="top"><h1 style="margin:0">MES-Lite</h1>${langSelectHtml()}</div>
    <p class="muted">Work orders, inventory and quality records for your shop floor.</p>
    <form id="f">
      ${mode === 'register' ? `<label>Company name<input name="org_name" required></label><label>Your name<input name="name" required></label>` : ''}
      <label>Email<input name="email" type="email" required autocomplete="username"></label>
      <label>Password${mode === 'register' ? ' (min 8 characters)' : ''}<input name="password" type="password" required autocomplete="${mode === 'register' ? 'new-password' : 'current-password'}"></label>
      ${mode === 'login' ? `<div style="text-align:right;margin:-4px 0 12px"><a href="#" id="fp" class="muted-link" style="font-size:12.5px">Forgot password?</a></div>` : ''}
      <button style="width:100%">${mode === 'register' ? 'Create company account' : 'Log in'}</button>
    </form>
    <div class="or-sep"><span>or</span></div>
    <div id="gbtn" class="gbtn-wrap"></div>
    <p id="ghint" class="muted" style="font-size:12px;margin:8px 0 0;display:none"></p>
    ${canSignup ? `<p class="muted" style="margin-top:14px;margin-bottom:0"><a href="#" id="sw">${mode === 'register' ? 'Have an account? Log in' : 'New company? Sign up'}</a></p>` : ''}
  </div></div>`;
  wireLangSelect(() => viewAuth(mode, extra));
  const sw = $('#sw');
  if (sw) sw.onclick = (e) => { e.preventDefault(); viewAuth(mode === 'login' ? 'register' : 'login'); };
  const fp = $('#fp');
  if (fp) fp.onclick = (e) => {
    e.preventDefault();
    const typedEmail = $('#f [name=email]')?.value?.trim() || '';
    viewAuth('forgot', { email: typedEmail });
  };
  $('#f').onsubmit = act(async (e) => {
    const payload = formData(e.target);
    if (mode === 'register') payload.lang = getLang();
    const r = await post(mode === 'register' ? '/auth/register' : '/auth/login', payload);
    await finishLogin(r);
  });

  const gbtnEl = $('#gbtn');
  const ghintEl = $('#ghint');
  if (googleClientId) {
    loadGoogleGsi().then((gsi) => {
      if (!document.body.contains(gbtnEl)) return;
      gsi.initialize({
        client_id: googleClientId,
        callback: async (resp) => {
          try {
            const orgInput = $('#f [name=org_name]');
            const nameInput = $('#f [name=name]');
            const r = await post('/auth/google', {
              credential: resp.credential,
              org_name: orgInput ? orgInput.value.trim() : undefined,
              name: nameInput ? nameInput.value.trim() : undefined,
              lang: getLang(),
            });
            if (r.needs_signup) return viewAuth('google_signup', r);
            await finishLogin(r);
          } catch (err) {
            toast(err.message, true);
          }
        },
      });
      gsi.renderButton(gbtnEl, {
        theme: 'outline',
        size: 'large',
        width: 332,
        text: mode === 'register' ? 'signup_with' : 'continue_with',
        shape: 'rectangular',
      });
    }).catch((err) => {
      ghintEl.style.display = 'block';
      ghintEl.textContent = err.message;
    });
  } else {
    gbtnEl.innerHTML = `<button type="button" id="gmock" class="gfallback-btn">${GOOGLE_G_SVG}${esc(t(mode === 'register' ? 'Sign up with Google' : 'Continue with Google'))}</button>`;
    $('#gmock').onclick = () => {
      ghintEl.style.display = 'block';
      ghintEl.textContent = 'Google Sign-In is ready on the backend—set GOOGLE_CLIENT_ID in the server environment variables (e.g., Render Environment) to enable live Google login & signup.';
    };
  }
}

// ---------- dashboard ----------
function heldLotsCardHtml(heldLots, showEmpty = false) {
  if (!heldLots.length && !showEmpty) return '';
  return `<div class="card" style="margin-top:16px"><h2>Lots on quality hold</h2>${heldLots.length
    ? `<div class="tablewrap"><table><tr><th>SKU</th><th>Lot</th><th class="right">Quantity held</th><th>Reason</th><th></th></tr>
      ${heldLots.map((l) => `<tr><td>${esc(l.sku)}</td><td>${esc(l.lot)}</td><td class="right neg">${num(l.balance)} ${esc(l.uom)}</td><td>${esc(l.hold_reason)}</td><td><a href="#/quality">Review →</a></td></tr>`).join('')}</table></div>`
    : '<p class="muted">No lots on quality hold.</p>'}</div>`;
}

function lowStockCardHtml(lowStock, actionHref = '') {
  return `<div class="card" style="margin-top:16px"><div class="top"><h2 style="margin:0">Low stock (at or below reorder point)</h2>${actionHref && lowStock.length ? `<a href="${actionHref}">Order stock →</a>` : ''}</div>
    ${lowStock.length ? `<div class="tablewrap"><table><tr><th>SKU</th><th>Name</th><th class="right">On hand</th><th class="right">Reorder point</th></tr>
      ${lowStock.map((i) => `<tr><td>${esc(i.sku)}</td><td>${esc(i.name)}</td><td class="right neg">${num(i.on_hand)} ${esc(i.uom)}</td><td class="right">${num(i.reorder_point)}</td></tr>`).join('')}</table></div>`
      : '<p class="muted">Nothing is low right now.</p>'}</div>`;
}

function openNcrsCardHtml(openNcrs, showEmpty = false) {
  if (!openNcrs.length && !showEmpty) return '';
  return `<div class="card" style="margin-top:16px"><h2>Open NCRs</h2>${openNcrs.length
    ? `<div class="tablewrap"><table><tr><th>NCR #</th><th>Severity</th><th>SKU / WO</th><th>Title</th><th></th></tr>
      ${openNcrs.map((n) => `<tr><td><b>${esc(n.number)}</b></td><td>${badge(n.severity)}</td><td>${esc(n.sku || n.wo_number || '—')}</td><td>${esc(n.title)}</td><td><a href="#/quality">Open →</a></td></tr>`).join('')}</table></div>`
    : '<p class="muted">No open NCRs.</p>'}</div>`;
}

async function viewOperatorDashboard(el, d) {
  const w = d.work_orders;
  const floorWos = (d.active_work_orders || []).filter((x) => x.status === 'in_progress' || x.status === 'released');
  el.innerHTML = `<div class="top"><h1>Dashboard</h1><span class="badge">Operator · Shop Floor</span></div>
  ${guideBanner('dashboard')}
  <div class="row" style="margin-bottom:14px">
    <a href="#/wo"><button type="button">Work Orders</button></a>
    <a href="#/stock"><button type="button" class="sec">Record movement</button></a>
    <a href="#/quality"><button type="button" class="sec">Record inspection</button></a>
    <a href="#/ship"><button type="button" class="sec">Shipments</button></a>
    <a href="#/trace"><button type="button" class="sec">Traceability</button></a>
  </div>
  <div class="grid">
    <div class="stat"><div class="n">${w.in_progress}</div><div class="l">Running now</div></div>
    <div class="stat"><div class="n">${w.released}</div><div class="l">Ready to start</div></div>
    <div class="stat"><div class="n ${d.overdue ? 'neg' : ''}">${d.overdue}</div><div class="l">Overdue</div></div>
    <div class="stat"><div class="n">${(d.draft_shipments || []).length}</div><div class="l">Ready-to-ship drafts</div></div>
  </div>
  <div class="card" style="margin-top:16px"><div class="top"><h2 style="margin:0">Floor work orders</h2><a href="#/wo">View all →</a></div>
    ${floorWos.length ? `<div class="tablewrap"><table><tr><th>WO #</th><th>Product</th><th class="right">Qty</th><th>Due</th><th>Status</th><th></th></tr>
      ${floorWos.map((x) => `<tr><td><a href="#/wo/${x.id}"><b>${esc(x.number)}</b></a></td><td>${esc(x.sku)} – ${esc(x.item_name)}</td><td class="right">${num(x.qty)} ${esc(x.uom)}</td>
        <td class="${x.is_overdue ? 'neg' : ''}">${esc(x.due_date || '—')}</td>
        <td>${badge(x.status)}${x.is_blocked ? ' <span class="badge b-on_hold">Short stock</span>' : ''}</td>
        <td style="white-space:nowrap">${x.status === 'released' ? `<button type="button" class="sec" data-start="${x.id}" style="padding:4px 10px;font-size:12px">Start</button> ` : ''}<a href="#/wo/${x.id}">${x.status === 'in_progress' ? 'Complete →' : 'Open →'}</a></td></tr>`).join('')}</table></div>`
      : '<p class="muted">No released or running work orders on the floor right now.</p>'}</div>
  <div class="card" style="margin-top:16px"><div class="top"><h2 style="margin:0">Shipments ready to dispatch</h2><a href="#/ship">Open shipments →</a></div>
    ${(d.draft_shipments || []).length ? `<div class="tablewrap"><table><tr><th>Shipment #</th><th>Customer</th><th class="right">Lines</th><th></th></tr>
      ${d.draft_shipments.map((s) => `<tr><td><b>${esc(s.number)}</b></td><td>${esc(s.customer_name)}</td><td class="right">${s.line_count}</td><td style="white-space:nowrap"><a href="#/ship/${s.id}?print=1" style="margin-right:10px">Print Bill</a><a href="#/ship/${s.id}">Dispatch →</a></td></tr>`).join('')}</table></div>`
      : '<p class="muted">No draft shipments awaiting dispatch.</p>'}</div>
  ${heldLotsCardHtml(d.held_lots)}`;
  el.querySelectorAll('[data-start]').forEach((b) => (b.onclick = act(async () => {
    await post(`/work-orders/${b.dataset.start}/start`, {});
    viewDashboard(el);
  }, 'Work order started')));
}

async function viewQualityDashboard(el, d) {
  el.innerHTML = `<div class="top"><h1>Dashboard</h1><span class="badge">Quality &amp; Compliance</span></div>
  ${guideBanner('dashboard')}
  <div class="row" style="margin-bottom:14px">
    <a href="#/quality"><button type="button">Record inspection</button></a>
    <a href="#/trace"><button type="button" class="sec">Traceability</button></a>
    <button type="button" class="sec" id="qexp-insp">Export Inspections CSV</button>
    <button type="button" class="sec" id="qexp-ncr">Export NCRs CSV</button>
  </div>
  <div class="grid">
    <div class="stat"><div class="n ${d.ncrs.open ? 'neg' : ''}">${d.ncrs.open}</div><div class="l">Open NCRs</div></div>
    <div class="stat"><div class="n ${d.held_lots.length ? 'neg' : ''}">${d.held_lots.length}</div><div class="l">Lots on quality hold</div></div>
    <div class="stat"><div class="n">${d.pending_lots_count || 0}</div><div class="l">Lots pending inspection</div></div>
    <div class="stat"><div class="n">${d.inspections_30d.pass_rate == null ? '–' : d.inspections_30d.pass_rate + '%'}</div><div class="l">Inspection pass rate (30d · ${d.inspections_30d.pass} pass / ${d.inspections_30d.fail} fail)</div></div>
    <div class="stat"><div class="n">${d.output_30d.scrap_rate == null ? '0%' : d.output_30d.scrap_rate + '%'}</div><div class="l">Scrap rate (30d)</div></div>
  </div>
  ${heldLotsCardHtml(d.held_lots, true)}
  <div class="card" style="margin-top:16px"><div class="top"><h2 style="margin:0">Lots pending inspection</h2><a href="#/quality">Inspect lots →</a></div>
    ${(d.pending_lots || []).length ? `<div class="tablewrap"><table><tr><th>SKU</th><th>Name</th><th>Lot</th><th class="right">Balance</th><th></th></tr>
      ${d.pending_lots.map((l) => `<tr><td>${esc(l.sku)}</td><td>${esc(l.name)}</td><td>${esc(l.lot)}</td><td class="right">${num(l.balance)} ${esc(l.uom)}</td><td><a href="#/quality">Inspect →</a></td></tr>`).join('')}</table></div>`
      : '<p class="muted">No lots waiting for inspection.</p>'}</div>
  ${openNcrsCardHtml(d.open_ncrs || [], true)}`;
  $('#qexp-insp').onclick = act(() => exportCsv('inspections'));
  $('#qexp-ncr').onclick = act(() => exportCsv('ncrs'));
}

async function viewPlannerDashboard(el, d) {
  const w = d.work_orders;
  const blockedIds = new Set((d.blocked_wos || []).map((x) => x.id));
  el.innerHTML = `<div class="top"><h1>Dashboard</h1><span class="badge">Production Planning</span></div>
  ${setupChecklistHtml(d.setup)}
  ${guideBanner('dashboard')}
  <div class="row" style="margin-bottom:14px">
    <a href="#/wo"><button type="button">Work Orders</button></a>
    <a href="#/po"><button type="button" class="sec">Purchasing</button></a>
    <a href="#/items"><button type="button" class="sec">Items &amp; BOMs</button></a>
    <a href="#/data"><button type="button" class="sec">Import / Export</button></a>
  </div>
  <div class="grid">
    <div class="stat"><div class="n">${w.planned}</div><div class="l">Planned (${(d.ready_planned_wos || []).length} ready to release)</div></div>
    <div class="stat"><div class="n">${w.released + w.in_progress}</div><div class="l">Released / Running (${w.in_progress} running)</div></div>
    <div class="stat"><div class="n ${(d.blocked_wos || []).length ? 'neg' : ''}">${(d.blocked_wos || []).length}</div><div class="l">Material-blocked WOs</div></div>
    <div class="stat"><div class="n ${d.overdue ? 'neg' : ''}">${d.overdue}</div><div class="l">Overdue WOs</div></div>
    <div class="stat"><div class="n ${d.low_stock.length ? 'neg' : ''}">${d.low_stock.length}</div><div class="l">Low-stock SKUs</div></div>
    <div class="stat"><div class="n">${(d.open_pos || []).length}</div><div class="l">Open purchase orders</div></div>
  </div>
  ${(d.blocked_wos || []).length ? `<div class="card" style="margin-top:16px"><div class="top"><h2 style="margin:0">Material shortages blocking WOs</h2><a href="#/po">Order materials →</a></div>
    <div class="tablewrap"><table><tr><th>WO #</th><th>Product</th><th>Status</th><th>Shortages</th><th></th></tr>
      ${d.blocked_wos.map((b) => `<tr><td><b>${esc(b.number)}</b></td><td>${esc(b.sku)}</td><td>${badge(b.status)}</td><td class="neg">${b.shortages.map((s) => `${esc(s.sku)}: -${num(s.short)} ${esc(s.uom)}`).join(', ')}</td><td><a href="#/wo/${b.id}">Open →</a></td></tr>`).join('')}</table></div></div>` : ''}
  <div class="card" style="margin-top:16px"><div class="top"><h2 style="margin:0">Active &amp; planned work orders</h2><a href="#/wo">All work orders →</a></div>
    ${(d.active_work_orders || []).length ? `<div class="tablewrap"><table><tr><th>WO #</th><th>Product</th><th class="right">Qty</th><th>Due</th><th>Status</th><th></th></tr>
      ${d.active_work_orders.map((x) => `<tr><td><a href="#/wo/${x.id}"><b>${esc(x.number)}</b></a></td><td>${esc(x.sku)} – ${esc(x.item_name)}</td><td class="right">${num(x.qty)} ${esc(x.uom)}</td>
        <td class="${x.is_overdue ? 'neg' : ''}">${esc(x.due_date || '—')}</td>
        <td>${badge(x.status)}${blockedIds.has(x.id) ? ' <span class="badge b-on_hold">Short</span>' : ''}</td>
        <td style="white-space:nowrap">${x.status === 'planned' && !blockedIds.has(x.id) ? `<button type="button" class="sec" data-rel="${x.id}" style="padding:4px 10px;font-size:12px">Release</button> ` : ''}<a href="#/wo/${x.id}">Open →</a></td></tr>`).join('')}</table></div>`
      : '<p class="muted">No planned or active work orders.</p>'}</div>
  ${lowStockCardHtml(d.low_stock, '#/po')}
  <div class="card" style="margin-top:16px"><div class="top"><h2 style="margin:0">Open purchase orders</h2><a href="#/po">All POs →</a></div>
    ${(d.open_pos || []).length ? `<div class="tablewrap"><table><tr><th>PO #</th><th>Supplier</th><th>Status</th><th>Expected</th><th class="right">Lines</th><th></th></tr>
      ${d.open_pos.map((p) => `<tr><td><b>${esc(p.number)}</b></td><td>${esc(p.supplier_name)}</td><td>${badge(p.status)}</td><td>${esc(p.expected_date || '—')}</td><td class="right">${p.line_count}</td><td><a href="#/po/${p.id}">Open →</a></td></tr>`).join('')}</table></div>`
      : '<p class="muted">No open purchase orders.</p>'}</div>`;
  wireSetupChecklist(el, () => viewDashboard(el));
  el.querySelectorAll('[data-rel]').forEach((b) => (b.onclick = act(async () => {
    await post(`/work-orders/${b.dataset.rel}/release`, {});
    viewDashboard(el);
  }, 'Work order released')));
}

async function viewAdminDashboard(el, d) {
  const w = d.work_orders;
  const ts = d.team_summary || { total: 0, active: 0, reset_requests: 0 };
  el.innerHTML = `<div class="top"><h1>Dashboard</h1><span class="badge">Workspace Admin</span></div>
  ${setupChecklistHtml(d.setup)}
  ${guideBanner('dashboard')}
  ${ts.reset_requests ? `<div class="guide"><div><b>Password reset requests:</b> ${ts.reset_requests} team member(s) requested a password reset.</div><a href="#/team"><button type="button" class="sec" style="font-size:12px">Open Team</button></a></div>` : ''}
  <div class="grid">
    <div class="stat"><div class="n">${w.released + w.in_progress}</div><div class="l">Active work orders (${w.in_progress} running · ${w.planned} planned)</div></div>
    <div class="stat"><div class="n ${(d.blocked_wos || []).length || d.overdue ? 'neg' : ''}">${(d.blocked_wos || []).length} / ${d.overdue}</div><div class="l">Blocked / Overdue WOs</div></div>
    <div class="stat"><div class="n">${num(d.output_30d.produced)}</div><div class="l">Units produced (30d)${d.output_30d.scrap_rate != null ? ` · ${d.output_30d.scrap_rate}% scrap` : ''}</div></div>
    <div class="stat"><div class="n">${(d.open_pos || []).length} / ${(d.draft_shipments || []).length}</div><div class="l">Open POs / Draft shipments</div></div>
    <div class="stat"><div class="n ${d.held_lots.length || d.ncrs.open ? 'neg' : ''}">${d.held_lots.length} / ${d.ncrs.open}</div><div class="l">Held lots / Open NCRs</div></div>
    <div class="stat"><div class="n">${ts.active} / ${ts.total}</div><div class="l">Active team members</div></div>
  </div>
  ${heldLotsCardHtml(d.held_lots)}
  ${openNcrsCardHtml(d.open_ncrs || [])}
  ${lowStockCardHtml(d.low_stock, '#/po')}
  <div class="card" style="margin-top:16px"><div class="top"><h2 style="margin:0">Recent audit activity</h2><a href="#/audit">Full audit log →</a></div>
    ${(d.recent_audit || []).length ? `<div class="tablewrap"><table><tr><th>When</th><th>User</th><th>Entity</th><th>Action</th></tr>
      ${d.recent_audit.map((a) => `<tr><td>${dt(a.created_at)}</td><td>${esc(a.user_name)}</td><td>${esc(a.entity)} #${a.entity_id ?? ''}</td><td>${esc(a.action)}</td></tr>`).join('')}</table></div>`
      : '<p class="muted">No audit activity yet.</p>'}</div>`;
  wireSetupChecklist(el, () => viewDashboard(el));
}

async function viewDashboard(el) {
  if (isOwner()) return viewOwnerDashboard(el);
  const d = await get('/dashboard');
  const r = state.user && state.user.role;
  if (r === 'operator') return viewOperatorDashboard(el, d);
  if (r === 'quality') return viewQualityDashboard(el, d);
  if (r === 'planner') return viewPlannerDashboard(el, d);
  return viewAdminDashboard(el, d);
}

// ---------- items ----------
const inr = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function viewItems(el, _, __, pg = { q: '', page: 0 }) {
  const { rows: items, hasMore } = await fetchPage('/items', { q: pg.q }, pg.page);
  el.innerHTML = `<h1>Items</h1>
  ${guideBanner('items')}
  ${can('planner') ? `<p class="muted">Already have a spreadsheet? <a href="#/data">Import items, BOMs and opening stock from CSV →</a></p>` : ''}
  ${can('planner') ? `<div class="card"><h2>Add item</h2><form id="f" class="inline">
    <label>SKU (unique code)<input name="sku" placeholder="e.g. STEEL-10MM" required></label><label>Name<input name="name" placeholder="e.g. Steel Rod 10mm" required></label>
    <label>UoM (unit)<input name="uom" value="pcs" placeholder="pcs / kg / m" required style="min-width:75px;width:95px"></label>
    <label>Type<select name="type"><option value="raw">Raw material</option><option value="wip">WIP</option><option value="finished">Finished good</option></select></label>
    <label>Unit price (₹)<input name="unit_price" type="number" min="0" step="any" value="0" style="min-width:90px;width:110px"></label>
    <label>Reorder alert qty<input name="reorder_point" type="number" min="0" step="any" value="0" style="min-width:90px;width:110px"></label>
    <button>Add</button></form></div>` : ''}
  <div class="card">${pagerHtml(pg.q, pg.page, hasMore, 'Search SKU or name…')}<div class="tablewrap"><table><tr><th>SKU</th><th>Name</th><th>Type</th><th class="right">Unit price</th><th class="right">On hand</th><th class="right">Reorder pt</th><th></th></tr>
  ${items.map((i) => `<tr><td>${esc(i.sku)}</td><td>${esc(i.name)}${i.active ? '' : ' <span class="muted">(inactive)</span>'}</td><td>${esc(i.type)}</td>
    <td class="right">${i.unit_price > 0 ? inr(i.unit_price) : '<span class="muted">—</span>'}</td>
    <td class="right ${i.reorder_point > 0 && i.on_hand <= i.reorder_point ? 'neg' : ''}">${num(i.on_hand)} ${esc(i.uom)}</td><td class="right">${num(i.reorder_point)}</td>
    <td class="right">${i.type !== 'raw' || can('planner') ? `<button class="sec" data-bom="${i.id}">BOM</button>` : ''}
      ${can('planner') ? `<button class="sec" data-edit="${i.id}">Edit</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No items found.</td></tr>'}
  </table></div></div><div id="edit"></div><div id="bom"></div>`;
  wirePager(el, pg, () => viewItems(el, null, null, pg));
  const f = $('#f');
  if (f) f.onsubmit = act(async (e) => { await post('/items', formData(e.target)); viewItems(el, null, null, pg); }, 'Item added');
  el.querySelectorAll('[data-bom]').forEach((b) => (b.onclick = () => showBom(Number(b.dataset.bom), items, el)));
  el.querySelectorAll('[data-edit]').forEach((b) => (b.onclick = () => showEdit(Number(b.dataset.edit), items, el)));
}

function showEdit(id, items, el) {
  const i = items.find((x) => x.id === id);
  const box = $('#edit', el);
  box.innerHTML = `<div class="card"><h2>Edit item: ${esc(i.sku)}</h2><form id="ef" class="inline">
    <label>SKU<input name="sku" value="${esc(i.sku)}" required></label><label>Name<input name="name" value="${esc(i.name)}" required></label>
    <label>UoM<input name="uom" value="${esc(i.uom)}" required style="min-width:70px;width:80px"></label>
    <label>Type<select name="type">${[['raw', 'Raw material'], ['wip', 'WIP'], ['finished', 'Finished good']].map(([v, t]) => `<option value="${v}" ${v === i.type ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
    <label>Unit price (₹)<input name="unit_price" type="number" min="0" step="any" value="${i.unit_price || 0}" style="min-width:90px;width:110px"></label>
    <label>Reorder point<input name="reorder_point" type="number" min="0" step="any" value="${i.reorder_point}" style="min-width:90px;width:110px"></label>
    <label style="flex-direction:row;align-items:center;gap:6px"><input type="checkbox" name="active" ${i.active ? 'checked' : ''} style="min-width:0"> Active</label>
    <button>Save</button><button type="button" class="sec" id="ecancel">Cancel</button></form>
    <p class="muted">Only WIP and Finished good items can be produced on a work order.</p></div>`;
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  $('#ecancel', box).onclick = () => (box.innerHTML = '');
  $('#ef', box).onsubmit = act(async (e) => {
    const d = formData(e.target); d.active = e.target.elements.namedItem('active').checked;
    await put('/items/' + id, d); viewItems(el);
  }, 'Item updated');
}

function bomTreeHtml(nodes) {
  if (!nodes.length) return '';
  return `<ul class="tree">${nodes.map((n) => `<li><b>${esc(n.sku)}</b> – ${esc(n.name)} <span class="muted">(${esc(n.type)}) · ${num(n.per_unit)}/unit → <b>${num(n.extended_qty)} ${esc(n.uom)}</b> · ${num(n.available)} avail${n.held > 0 ? `, ${num(n.held)} held` : ''}</span>${bomTreeHtml(n.children)}</li>`).join('')}</ul>`;
}
function bomRollupTable(rows) {
  return `<div class="tablewrap"><table><tr><th>Component</th><th class="right">Gross req</th><th class="right">Net req (after WIP)</th><th class="right">Available</th><th>Status</th></tr>
    ${rows.map((r) => `<tr><td>${esc(r.sku)} – ${esc(r.name)}</td><td class="right">${num(r.gross_required)} ${esc(r.uom)}</td><td class="right">${num(r.net_required)} ${esc(r.uom)}</td><td class="right">${num(r.available)} ${esc(r.uom)}</td><td>${r.short > 0 ? `<span class="neg">short ${num(r.short)}</span>` : '<span class="pos">OK</span>'}${r.held > 0 ? ` <span class="neg">· ${num(r.held)} held</span>` : ''}</td></tr>`).join('')}
  </table></div>`;
}

async function showBom(id, items, el) {
  const item = items.find((i) => i.id === id);
  const lines = await get(`/items/${id}/bom`);
  const editable = can('planner');
  const comps = items.filter((i) => i.id !== id && i.active);
  const box = $('#bom', el);
  box.innerHTML = `<div class="card"><h2>Bill of materials: ${esc(item.sku)} – ${esc(item.name)}</h2>
    <p class="muted">Quantity of each component consumed per 1 ${esc(item.uom)} produced.</p>
    <form id="bf"><div id="bl"></div>
    ${editable ? `<div class="row" style="margin-top:8px"><button type="button" class="sec" id="addl">+ Add component</button><button>Save BOM</button></div>` : ''}</form></div>
    <div class="card" id="bexp"><div class="top"><h2>Multi-level BOM explosion</h2>
      <form id="ef" class="row"><label style="flex-direction:row;align-items:center;gap:6px">Qty<input name="qty" type="number" min="0.000001" step="any" value="1" style="width:90px;min-width:70px"></label><button class="sec">Calculate</button></form></div>
      <div id="exout"></div></div>`;
  const bl = $('#bl', box);
  const line = (l = {}) => `<div class="row" style="margin-bottom:6px"><label>Component<select name="c" ${editable ? '' : 'disabled'}>
    ${comps.map((c) => `<option value="${c.id}" ${c.id === l.component_id ? 'selected' : ''}>${esc(c.sku)} – ${esc(c.name)}</option>`).join('')}</select></label>
    <label>Qty per unit<input name="q" type="number" min="0.000001" step="any" value="${l.qty ?? 1}" ${editable ? '' : 'disabled'} style="width:110px;min-width:90px"></label>
    ${editable ? '<button type="button" class="danger" data-rm>Remove</button>' : ''}</div>`;
  const wire = () => bl.querySelectorAll('[data-rm]').forEach((b) => (b.onclick = () => b.parentElement.remove()));
  bl.innerHTML = lines.map(line).join('') || (editable ? '' : '<p class="muted">No BOM defined.</p>');
  wire();
  const loadExp = async () => {
    const q = Number($('[name=qty]', $('#ef', box)).value) || 1;
    const exp = await get(`/items/${id}/bom/explode?qty=${encodeURIComponent(q)}`);
    $('#exout', box).innerHTML = exp.tree.length
      ? `${bomTreeHtml(exp.tree)}<h2 style="margin-top:12px">Leaf material rollup (${num(exp.qty)} ${esc(item.uom)})</h2>${bomRollupTable(exp.rollup)}`
      : '<p class="muted">No BOM components to explode.</p>';
  };
  $('#ef', box).onsubmit = act(async () => { await loadExp(); });
  loadExp();
  if (!editable) return;
  $('#addl', box).onclick = () => { if (!comps.length) return toast('Add component items first', true); bl.insertAdjacentHTML('beforeend', line()); wire(); };
  $('#bf', box).onsubmit = act(async () => {
    const rows = [...bl.children].map((r) => ({ component_id: Number($('[name=c]', r).value), qty: Number($('[name=q]', r).value) }));
    await put(`/items/${id}/bom`, { lines: rows });
    await loadExp();
  }, 'BOM saved');
}

// ---------- AI Bill OCR & Shop-Floor Voice Assistant ----------
const SPEECH_LOCALES = { en: 'en-IN', hi: 'hi-IN', mr: 'mr-IN', gu: 'gu-IN', ta: 'ta-IN', es: 'es-ES' };

function compressBillImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read image file'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve({ image_base64: String(reader.result), mime_type: file.type || 'image/jpeg' });
      img.onload = () => {
        const maxDim = 1600;
        let { width: w, height: h } = img;
        if (w > maxDim || h > maxDim) {
          const scale = maxDim / Math.max(w, h);
          w = Math.round(w * scale);
          h = Math.round(h * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve({ image_base64: canvas.toDataURL('image/jpeg', 0.82), mime_type: 'image/jpeg' });
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function voiceModalHtml() {
  return `<div class="modal-bg" id="vmodal">
    <div class="modal" style="max-width:540px">
      <div class="top"><h2 style="margin:0" id="vtitle">Shop-Floor Voice Assistant</h2><button type="button" class="sec" id="vclose" style="padding:3px 10px">${esc(t('Close'))}</button></div>
      <p class="muted" style="margin:6px 0 10px">Speak in English, हिन्दी, मराठी, ગુજરાતી, தமிழ், or Español — or type a shop-floor update below.</p>
      <div class="row" style="margin-bottom:10px;align-items:center">
        <button type="button" id="vlisten">🎤 Start Listening</button>
        <span class="muted" id="vstatus" style="font-size:12.5px"></span>
      </div>
      <div id="vsamples" style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px"></div>
      <label>Spoken command / transcript<textarea id="vtxt" rows="2" placeholder="e.g. Received 50 kg STEEL-BAR lot STL-09" style="width:100%"></textarea></label>
      <div class="row" style="margin-top:10px"><button type="button" id="vparse">Parse with AI</button></div>
      <div id="vpreview" style="margin-top:12px"></div>
    </div>
  </div>`;
}

let activeVoiceOpts = {};
function openVoiceModal(opts = {}) {
  activeVoiceOpts = opts || {};
  const m = $('#vmodal');
  if (!m) return;
  $('#vtitle').textContent = activeVoiceOpts.title || 'Shop-Floor Voice Assistant';
  $('#vtxt').value = '';
  $('#vstatus').textContent = '';
  $('#vpreview').innerHTML = '';
  const samples = activeVoiceOpts.samples || [
    'Received 25 STEEL-BAR lot STL-10',
    'WO-00001 completed 10 good 1 scrap lot GS-10',
    'Final inspection pass GEAR-SHAFT lot GS-10',
  ];
  $('#vsamples').innerHTML = samples.map((s) => `<button type="button" class="sec" data-vsamp="${esc(s)}" style="font-size:11.5px;padding:3px 8px">${esc(s)}</button>`).join('');
  $('#vsamples').querySelectorAll('[data-vsamp]').forEach((b) => (b.onclick = () => {
    $('#vtxt').value = b.dataset.vsamp;
    $('#vparse').click();
  }));
  m.classList.add('open');
}

function wireVoiceModal() {
  const m = $('#vmodal'), btn = $('#voicebtn');
  if (!m) return;
  if (btn) btn.onclick = () => openVoiceModal({ context: 'general' });
  $('#vclose').onclick = () => m.classList.remove('open');
  m.onclick = (e) => { if (e.target === m) m.classList.remove('open'); };

  const parseVoice = async (payload) => {
    const prev = $('#vpreview');
    prev.innerHTML = '<p class="muted">Analyzing command with AI…</p>';
    const r = await post('/ai/voice-parse', {
      ...payload,
      context: activeVoiceOpts.context || 'general',
      wo_id: activeVoiceOpts.woId || undefined,
      lang: getLang(),
    });
    const p = r.parsed || {};
    if (p.transcript && !$('#vtxt').value.trim()) $('#vtxt').value = p.transcript;
    const modeNote = r.mode === 'gemini' ? `Live AI (${esc(r.model)})` : 'Built-in voice parser';
    const fields = [];
    if (p.wo_number) fields.push(`WO: <b>${esc(p.wo_number)}</b>`);
    if (p.sku) fields.push(`Item: <b>${esc(p.sku)}</b>`);
    if (p.intent === 'complete_wo') fields.push(`Good: <b>${num(p.produced_qty ?? 0)}</b> · Scrap: <b>${num(p.scrap_qty ?? 0)}</b>`);
    else if (p.qty) fields.push(`Qty: <b>${num(p.qty)}</b>`);
    if (p.lot) fields.push(`Lot: <code>${esc(p.lot)}</code>`);
    if (p.intent === 'stock_movement') fields.push(`Type: <b>${esc(p.movement_type)}</b>`);
    if (p.intent === 'inspection') fields.push(`Result: <b>${esc(p.result)}</b> (${esc(p.insp_type)})${p.create_ncr ? ' · +Open NCR' : ''}`);

    prev.innerHTML = `<div class="guide" style="margin-bottom:0;flex-direction:column;align-items:stretch">
      <div><b>${esc(p.summary || p.intent)}</b> <span class="badge">${esc(p.intent)}</span></div>
      ${fields.length ? `<div style="font-size:12.5px">${fields.join(' · ')}</div>` : ''}
      <div class="muted" style="font-size:11.5px">${modeNote}</div>
      <div class="row">${p.intent !== 'unknown' ? `<button type="button" id="vapply">${activeVoiceOpts.onApply ? 'Fill form' : 'Execute action'}</button>` : ''}</div>
    </div>`;

    const applyBtn = $('#vapply');
    if (applyBtn) {
      applyBtn.onclick = act(async () => {
        if (activeVoiceOpts.onApply) {
          activeVoiceOpts.onApply(p);
          m.classList.remove('open');
          toast('Voice data filled — review & save');
          return;
        }
        if (p.intent === 'complete_wo') {
          if (!p.wo_id) throw new Error('Specify a Work Order number (e.g. WO-00001)');
          await post(`/work-orders/${p.wo_id}/complete`, { produced_qty: p.produced_qty ?? 0, scrap_qty: p.scrap_qty ?? 0, lot: p.lot });
          toast(`${p.wo_number || 'WO'} completed`); location.hash = '#/wo/' + p.wo_id;
        } else if (p.intent === 'start_wo') {
          if (!p.wo_id) throw new Error('Specify a Work Order number');
          await post(`/work-orders/${p.wo_id}/start`, {});
          toast(`${p.wo_number || 'WO'} started`); location.hash = '#/wo/' + p.wo_id;
        } else if (p.intent === 'release_wo') {
          if (!p.wo_id) throw new Error('Specify a Work Order number');
          await post(`/work-orders/${p.wo_id}/release`, {});
          toast(`${p.wo_number || 'WO'} released`); location.hash = '#/wo/' + p.wo_id;
        } else if (p.intent === 'create_wo') {
          if (!p.item_id || !p.qty) throw new Error('Item SKU and quantity are required');
          const res = await post('/work-orders', { item_id: p.item_id, qty: p.qty, due_date: p.due_date || null, notes: p.notes || 'Voice created' });
          toast(`${res.number} created`); location.hash = '#/wo/' + res.id;
        } else if (p.intent === 'stock_movement') {
          if (!p.item_id || !p.qty) throw new Error('Item SKU and quantity are required');
          await post('/stock/movements', { item_id: p.item_id, type: p.movement_type || 'receipt', qty: p.qty, lot: p.lot || null, note: p.notes || p.note || p.transcript });
          toast('Stock movement recorded'); location.hash = '#/stock';
        } else if (p.intent === 'inspection') {
          await post('/inspections', { type: p.insp_type || 'in_process', wo_id: p.wo_id || null, item_id: p.item_id || null, lot: p.lot || null, result: p.result || 'pass', measurements: p.measurements || null, notes: p.notes || p.transcript, create_ncr: Boolean(p.create_ncr) });
          toast('Inspection recorded'); location.hash = '#/quality';
        }
        m.classList.remove('open');
        render();
      });
    }
  };

  $('#vparse').onclick = act(async () => {
    const txt = $('#vtxt').value.trim();
    if (!txt) throw new Error('Type or speak a command first');
    await parseVoice({ transcript: txt });
  });

  let mediaRec = null, mediaStream = null;
  $('#vlisten').onclick = async () => {
    const st = $('#vstatus');
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) {
      const rec = new SR();
      rec.lang = SPEECH_LOCALES[getLang()] || 'en-IN';
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      st.textContent = `Listening (${rec.lang})… speak now`;
      rec.onresult = async (ev) => {
        const spoken = ev.results?.[0]?.[0]?.transcript || '';
        $('#vtxt').value = spoken;
        st.textContent = 'Heard: "' + spoken + '"';
        if (spoken) await parseVoice({ transcript: spoken }).catch((e) => toast(e.message, true));
      };
      rec.onerror = (ev) => { st.textContent = 'Mic error: ' + (ev.error || 'unavailable'); };
      rec.start();
      return;
    }
    if (mediaRec && mediaRec.state === 'recording') {
      mediaRec.stop();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      st.textContent = 'Live microphone unsupported in this browser — type your command below.';
      return;
    }
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks = [];
      mediaRec = new MediaRecorder(mediaStream);
      mediaRec.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data); };
      mediaRec.onstop = async () => {
        mediaStream.getTracks().forEach((tr) => tr.stop());
        $('#vlisten').textContent = '🎤 Start Listening';
        st.textContent = 'Sending audio to Gemini AI…';
        const blob = new Blob(chunks, { type: mediaRec.mimeType || 'audio/webm' });
        const b64 = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(blob); });
        await parseVoice({ audio_base64: b64, audio_mime: blob.type || 'audio/webm' }).catch((e) => toast(e.message, true));
        st.textContent = '';
      };
      mediaRec.start();
      $('#vlisten').textContent = '⏹ Stop & Parse';
      st.textContent = 'Recording audio… tap Stop when done';
    } catch (err) {
      st.textContent = 'Microphone permission denied — type your command below.';
    }
  };
}

// ---------- inventory ----------
async function viewStock(el, _, __, pg = { q: '', page: 0 }) {
  const [items, { rows: moves, hasMore }] = await Promise.all([get('/items?limit=1000'), fetchPage('/stock/movements', { q: pg.q }, pg.page)]);
  el.innerHTML = `<h1>Inventory</h1>
  ${guideBanner('stock')}
  ${can('planner', 'operator') ? `<div class="card"><div class="top"><h2 style="margin:0">Record movement</h2>
    <div class="row"><button type="button" class="sec" id="scanstock" style="font-size:12.5px">📷 Scan Delivery Bill</button><button type="button" class="sec" id="voicestock" style="font-size:12.5px">🎤 Speak Stock</button></div></div>
    <input type="file" id="scanstockfile" accept="image/*" capture="environment" style="display:none">
    <div id="scanstockres" style="margin-bottom:8px"></div>
    <form id="f" class="inline">
    <label>Item<select name="item_id" required>${items.filter((i) => i.active).map((i) => `<option value="${i.id}">${esc(i.sku)} – ${esc(i.name)}</option>`).join('')}</select></label>
    <label>Type<select name="type"><option value="receipt">Receipt (+)</option><option value="issue">Issue (−)</option><option value="adjust">Adjustment (± signed)</option></select></label>
    <label>Quantity<input name="qty" type="number" step="any" placeholder="e.g. 50" required style="width:110px;min-width:90px"></label>
    <label>Lot / Batch # <span title="Receipt: lot to assign. Issue: lot to take from; blank = oldest lots first">(blank on issue = oldest first)</span><input name="lot" placeholder="e.g. LOT-26-01" style="width:150px;min-width:90px"></label>
    <label>Note<input name="note" placeholder="Required for adjustments"></label>
    <button>Record</button></form></div>` : ''}
  <div class="card"><h2>Stock levels</h2><div class="tablewrap"><table><tr><th>SKU</th><th>Name</th><th class="right">On hand</th></tr>
    ${items.map((i) => `<tr><td>${esc(i.sku)}</td><td>${esc(i.name)}</td><td class="right">${num(i.on_hand)} ${esc(i.uom)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">No items yet.</td></tr>'}
  </table></div></div>
  <div class="card"><h2>Recent movements</h2>${pagerHtml(pg.q, pg.page, hasMore, 'Search SKU, lot or note…')}<div class="tablewrap"><table><tr><th>When</th><th>Item</th><th>Type</th><th class="right">Qty</th><th>Lot</th><th>Note</th><th>By</th></tr>
    ${moves.map((m) => `<tr><td>${dt(m.created_at)}</td><td>${esc(m.sku)}</td><td>${esc(m.type)}</td><td class="right ${m.qty < 0 ? 'neg' : 'pos'}">${m.qty > 0 ? '+' : ''}${num(m.qty)}</td><td>${esc(m.lot)}</td><td>${esc(m.note)}</td><td>${esc(m.user_name)}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No movements found.</td></tr>'}
  </table></div></div>`;
  wirePager(el, pg, () => viewStock(el, null, null, pg));
  const f = $('#f');
  if (f) {
    f.onsubmit = act(async (e) => { await post('/stock/movements', formData(e.target)); viewStock(el, null, null, pg); }, 'Movement recorded');
    const fillMovement = (data) => {
      if (data.item_id) $('[name=item_id]', f).value = String(data.item_id);
      if (data.movement_type) $('[name=type]', f).value = data.movement_type;
      if (data.qty != null) $('[name=qty]', f).value = data.qty;
      if (data.lot) $('[name=lot]', f).value = data.lot;
      if (data.note) $('[name=note]', f).value = data.note;
    };
    $('#voicestock').onclick = () => openVoiceModal({
      context: 'stock_movement',
      title: 'Speak Stock Movement',
      samples: ['Received 30 STEEL-BAR lot STL-09', 'Issue 5 STEEL-BAR lot STL-01'],
      onApply: (p) => fillMovement({ item_id: p.item_id, movement_type: p.movement_type || 'receipt', qty: p.qty, lot: p.lot, note: p.notes || p.transcript }),
    });
    const scanIn = $('#scanstockfile');
    $('#scanstock').onclick = () => scanIn.click();
    scanIn.onchange = act(async () => {
      const file = scanIn.files[0]; if (!file) return;
      const box = $('#scanstockres');
      box.innerHTML = '<div class="guide"><div>Reading supplier bill / challan with Gemini AI…</div></div>';
      try {
        const img = await compressBillImage(file);
        const r = await post('/ai/scan-bill', img);
        const b = r.bill || {};
        const lines = b.lines || [];
        const matched = lines.filter((l) => l.item_id);
        if (matched[0]) fillMovement({ item_id: matched[0].item_id, movement_type: 'receipt', qty: matched[0].qty, lot: matched[0].lot || b.bill_number || '', note: [b.supplier_name, b.bill_number ? `Bill ${b.bill_number}` : ''].filter(Boolean).join(' · ') });
        box.innerHTML = `<div class="guide" style="flex-direction:column;align-items:stretch">
          <div><b>Scanned ${esc(b.supplier_name || 'Supplier Bill')}</b>${b.bill_number ? ` (#${esc(b.bill_number)})` : ''} · ${lines.length} line(s) found</div>
          ${lines.map((l, idx) => `<div style="font-size:12.5px">${l.item_id ? `✓ <b>${esc(l.sku)}</b>` : `⚠ Unmatched: <i>${esc(l.raw_name)}</i>`} — ${num(l.qty)} ${esc(l.uom)}${l.lot ? ` · Lot ${esc(l.lot)}` : ''} ${l.item_id ? `<button type="button" class="sec" data-fillline="${idx}" style="padding:2px 8px;font-size:11.5px;margin-left:6px">Fill form</button>` : ''}</div>`).join('')}
        </div>`;
        box.querySelectorAll('[data-fillline]').forEach((btn) => (btn.onclick = () => {
          const l = lines[Number(btn.dataset.fillline)];
          fillMovement({ item_id: l.item_id, movement_type: 'receipt', qty: l.qty, lot: l.lot || b.bill_number || '', note: [b.supplier_name, b.bill_number ? `Bill ${b.bill_number}` : ''].filter(Boolean).join(' · ') });
          toast(`Filled ${l.sku}`);
        }));
      } catch (err) {
        box.innerHTML = `<p class="neg">${esc(err.message)}</p>`;
      } finally { scanIn.value = ''; }
    });
  }
}

// ---------- work orders ----------
async function viewWorkOrders(el, arg, _, pg = { q: '', status: '', page: 0 }) {
  if (arg) return viewWODetail(el, arg);
  const [items, { rows: wos, hasMore }] = await Promise.all([get('/items?limit=1000'), fetchPage('/work-orders', { q: pg.q, status: pg.status }, pg.page)]);
  const finished = items.filter((i) => i.active && i.type !== 'raw');
  const stOpts = ['', 'planned', 'released', 'in_progress', 'completed', 'cancelled'].map((s) => `<option value="${s}" ${s === pg.status ? 'selected' : ''}>${s ? s.replace('_', ' ') : 'All statuses'}</option>`).join('');
  el.innerHTML = `<h1>Work Orders</h1>
  ${guideBanner('wo')}
  ${can('planner') ? `<div class="card"><h2>New work order</h2><form id="f" class="inline">
    <label>Item to produce<select name="item_id" required>${finished.map((i) => `<option value="${i.id}">${esc(i.sku)} – ${esc(i.name)}</option>`).join('')}</select></label>
    <label>Quantity<input name="qty" type="number" min="0.000001" step="any" required style="width:110px;min-width:90px"></label>
    <label>Due date<input name="due_date" type="date"></label>
    <label>Notes<input name="notes"></label><button ${finished.length ? '' : 'disabled'}>Create</button></form>
    <p class="muted">Only items typed <b>WIP</b> or <b>Finished good</b> can be produced${finished.length ? '' : ', and you have none yet'}. Change an item's type with <b>Edit</b> on the Items page.</p></div>` : ''}
  <div class="card">${pagerHtml(pg.q, pg.page, hasMore, 'Search WO#, SKU or lot…', `<select name="status">${stOpts}</select>`)}<div class="tablewrap"><table><tr><th>Number</th><th>Item</th><th class="right">Qty</th><th>Status</th><th>Due</th><th class="right">Produced</th></tr>
  ${wos.map((w) => `<tr class="click" data-id="${w.id}"><td><b>${esc(w.number)}</b></td><td>${esc(w.sku)} – ${esc(w.item_name)}</td><td class="right">${num(w.qty)} ${esc(w.uom)}</td><td>${badge(w.status)}</td>
    <td class="${w.due_date && w.due_date < new Date().toISOString().slice(0, 10) && ['planned', 'released', 'in_progress'].includes(w.status) ? 'neg' : ''}">${esc(w.due_date)}</td><td class="right">${w.status === 'completed' ? num(w.produced_qty) : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No work orders found.</td></tr>'}
  </table></div></div>`;
  wirePager(el, pg, () => viewWorkOrders(el, null, null, pg));
  el.querySelectorAll('tr.click').forEach((r) => (r.onclick = () => (location.hash = '#/wo/' + r.dataset.id)));
  const f = $('#f');
  if (f) f.onsubmit = act(async (e) => { const r = await post('/work-orders', formData(e.target)); toast(r.number + ' created'); viewWorkOrders(el, null, null, pg); });
}

async function viewWODetail(el, id) {
  const w = await get('/work-orders/' + id);
  const short = w.materials.some((m) => m.short > 0);
  const rem = Math.max(0, w.qty - w.produced_qty - w.scrap_qty);
  const canEdit = ['planned', 'released'].includes(w.status) && can('planner');
  const reload = () => viewWODetail(el, id);
  const woNext = 'wo_' + w.status;
  el.innerHTML = `<div class="top"><h1>${esc(w.number)} ${badge(w.status)}</h1><a href="#/wo">← All work orders</a></div>
  ${stepperHtml(['planned', 'released', 'in_progress', 'completed'], w.status)}
  ${nextHint(woNext)}
  <div class="card"><p><b>${esc(w.item.sku)}</b> – ${esc(w.item.name)} · Quantity <b>${num(w.qty)} ${esc(w.item.uom)}</b>${w.due_date ? ' · Due ' + esc(w.due_date) : ''}</p>
    ${w.notes ? `<p class="muted">${esc(w.notes)}</p>` : ''}
    ${w.status === 'completed' || (w.status === 'in_progress' && w.produced_qty + w.scrap_qty > 0)
      ? `<p>${w.status === 'completed' ? 'Produced' : 'Produced so far'} <b>${num(w.produced_qty)}</b>, scrap <b>${num(w.scrap_qty)}</b>${w.lot ? ' · Lot <code>' + esc(w.lot) + '</code>' : ''}</p>` : ''}
    <div class="row" id="acts">
      ${w.status === 'planned' && can('planner') ? '<button data-a="release">Release</button>' : ''}
      ${w.status === 'released' && can('planner', 'operator') ? '<button data-a="start">Start</button>' : ''}
      ${canEdit ? '<button class="sec" id="wedit">Edit</button>' : ''}
      ${['planned', 'released', 'in_progress'].includes(w.status) && can('planner') ? '<button class="danger" data-a="cancel">Cancel</button>' : ''}
    </div>
    <div id="webox"></div>
    ${w.status === 'in_progress' && can('planner', 'operator') ? `<form id="cf" style="margin-top:12px">
      <div class="row">
        <label>Good qty produced<input name="produced_qty" type="number" min="0" step="any" value="${rem}" required style="width:130px;min-width:100px"></label>
        <label>Scrap qty<input name="scrap_qty" type="number" min="0" step="any" value="0" style="width:110px;min-width:90px"></label>
        <label>Output lot (blank = ${esc(w.number)})<input name="lot" style="width:150px;min-width:100px"></label>
      </div>
      ${w.materials.some((m) => (m.lots || []).some((l) => l.lot)) ? `<div class="row" style="margin-top:8px">
        ${w.materials.filter((m) => (m.lots || []).some((l) => l.lot)).map((m) => `<label>${esc(m.sku)} lot<select data-pick="${m.component_id}"><option value="">Auto (FIFO)</option>${m.lots.filter((l) => l.lot).map((l) => `<option value="${esc(l.lot)}">${esc(l.lot)} (${num(l.balance)} ${esc(m.uom)})</option>`).join('')}</select></label>`).join('')}
      </div>` : ''}
      <div class="row" style="margin-top:10px">
        <button>Complete &amp; close WO</button>
        <button type="button" class="sec" id="part">Record partial output</button>
        <button type="button" class="sec" id="voicewo">🎤 Speak Output</button>
      </div></form>` : ''}
  </div>
  <div class="card"><h2>Materials (BOM × quantity)</h2>${w.materials.length ? `<div class="tablewrap"><table><tr><th>Component</th><th class="right">Required</th><th class="right">${w.status === 'completed' ? 'Consumed' : 'Available'}</th><th>${w.status === 'completed' ? 'Post-production stock' : 'Availability'}</th></tr>
    ${w.materials.map((m) => `<tr><td>${esc(m.sku)} – ${esc(m.name)}</td><td class="right">${num(m.required)} ${esc(m.uom)}${w.status === 'in_progress' && m.consumed > 0 ? ` <span class="muted">(${num(m.consumed)} used)</span>` : ''}</td><td class="right">${w.status === 'completed' ? num(m.consumed || 0) : num(m.on_hand)} ${esc(m.uom)}</td><td>${w.status === 'completed' ? `${num(m.on_hand)} ${esc(m.uom)} remaining` : m.short > 0 ? `<span class="neg">short ${num(m.short)}</span>` : '<span class="pos">OK</span>'}${w.status !== 'completed' && m.held > 0 ? ` <span class="neg">· ${num(m.held)} ${esc(m.uom)} on quality hold (not usable)</span>` : ''}</td></tr>`).join('')}</table></div>
    ${short && !['completed', 'cancelled'].includes(w.status) ? '<p class="neg">Material shortage: completion will be blocked until stock is received.</p>' : ''}`
    : '<p class="muted">No BOM defined for this item; no materials will be consumed.</p>'}</div>
  ${w.bom_rollup && w.bom_rollup.length ? `<div class="card"><h2>Multi-level raw material rollup</h2>${bomRollupTable(w.bom_rollup)}</div>` : ''}
  ${w.lots_consumed.length || w.lots_produced.length ? `<div class="card"><h2>Lot traceability</h2>
    ${w.lots_consumed.length ? `<p><b>Consumed:</b> ${w.lots_consumed.map((l) => traceLink(l.item_id, l.lot, `${l.sku} ${l.lot ? 'lot ' + l.lot : '(no lot)'} × ${num(l.qty)}`)).join(' · ')}</p>` : ''}
    ${w.lots_produced.length ? `<p><b>Produced:</b> ${w.lots_produced.map((l) => traceLink(l.item_id, l.lot, `${l.sku} lot ${l.lot} × ${num(l.qty)}`)).join(' · ')}</p>` : ''}
    <p class="muted">Click a lot to see where it came from and where it went.</p></div>` : ''}
  <div class="card"><h2>Quality</h2>
    ${w.inspections.length ? `<table><tr><th>When</th><th>Type</th><th>Result</th><th>Notes</th></tr>${w.inspections.map((i) => `<tr><td>${dt(i.created_at)}</td><td>${esc(i.type)}</td><td>${badge(i.result)}</td><td>${esc(i.notes)}</td></tr>`).join('')}</table>` : '<p class="muted">No inspections recorded.</p>'}
    ${w.ncrs.length ? `<p>NCRs: ${w.ncrs.map((n) => `${esc(n.number)} ${badge(n.status)}`).join(' · ')}</p>` : ''}
    ${can('quality', 'operator') ? `<p><a href="#/quality">Record an inspection →</a></p>` : ''}</div>
  <div class="card"><h2>History</h2>${w.history.map((h) => `<div>${dt(h.created_at)} · <b>${esc(h.action)}</b> by ${esc(h.user_name)}</div>`).join('')}</div>`;
  el.querySelectorAll('[data-a]').forEach((b) => (b.onclick = act(async () => {
    const a = b.dataset.a; if (a === 'cancel' && !confirm('Cancel this work order?')) return;
    await post(`/work-orders/${id}/${a}`); reload();
  }, 'Updated')));
  if (canEdit) {
    $('#wedit').onclick = () => {
      const box = $('#webox');
      if (box.innerHTML) { box.innerHTML = ''; return; }
      box.innerHTML = `<form id="wef" class="inline" style="margin-top:12px">
        <label>Quantity<input name="qty" type="number" min="0.000001" step="any" value="${w.qty}" required style="width:110px;min-width:90px"></label>
        <label>Due date<input name="due_date" type="date" value="${esc(w.due_date || '')}"></label>
        <label>Notes<input name="notes" value="${esc(w.notes || '')}"></label>
        <button>Save</button><button type="button" class="sec" id="wec">Cancel</button></form>`;
      $('#wec', box).onclick = () => (box.innerHTML = '');
      $('#wef', box).onsubmit = act(async (e) => { await put(`/work-orders/${id}`, formData(e.target)); reload(); }, 'Work order updated');
    };
  }
  const cf = $('#cf');
  if (cf) {
    const submitRun = (endpoint, msg) => act(async () => {
      const d = formData(cf);
      const lot_picks = {};
      cf.querySelectorAll('[data-pick]').forEach((s) => { if (s.value) lot_picks[s.dataset.pick] = s.value; });
      if (Object.keys(lot_picks).length) d.lot_picks = lot_picks;
      await post(`/work-orders/${id}/${endpoint}`, d);
      toast(msg); reload();
    });
    cf.onsubmit = submitRun('complete', 'Work order completed');
    $('#part', cf).onclick = submitRun('produce', 'Production recorded');
    $('#voicewo', cf).onclick = () => openVoiceModal({
      context: 'wo_complete',
      woId: w.id,
      title: `Speak Output for ${w.number}`,
      samples: [`${w.number} completed ${rem} good 0 scrap lot ${w.number}-A`],
      onApply: (p) => {
        if (p.produced_qty != null) $('[name=produced_qty]', cf).value = p.produced_qty;
        if (p.scrap_qty != null) $('[name=scrap_qty]', cf).value = p.scrap_qty;
        if (p.lot) $('[name=lot]', cf).value = p.lot;
      },
    });
  }
}

// ---------- quality ----------
async function viewQuality(el) {
  const [items, wos, insp, ncrs, lots] = await Promise.all([get('/items'), get('/work-orders'), get('/inspections'), get('/ncrs'), get('/lots')]);
  const itemOpts = '<option value="">—</option>' + items.map((i) => `<option value="${i.id}">${esc(i.sku)} – ${esc(i.name)}</option>`).join('');
  const woOpts = '<option value="">—</option>' + wos.map((w) => `<option value="${w.id}">${esc(w.number)} (${esc(w.sku)})</option>`).join('');
  el.innerHTML = `<div class="top"><h1>Quality</h1><div class="row"><button type="button" class="sec" id="exp-insp" style="font-size:12.5px">Export Inspections CSV</button><button type="button" class="sec" id="exp-ncr" style="font-size:12.5px">Export NCRs CSV</button></div></div>
  ${guideBanner('quality')}
  ${can('quality', 'operator') ? `<div class="card"><div class="top"><h2 style="margin:0">Record inspection</h2><button type="button" class="sec" id="voiceinsp" style="font-size:12.5px">🎤 Speak Inspection</button></div><form id="fi" class="inline">
    <label>Type<select name="type"><option value="incoming">Incoming</option><option value="in_process">In-process</option><option value="final">Final</option></select></label>
    <label>Work order<select name="wo_id">${woOpts}</select></label><label>Item<select name="item_id">${itemOpts}</select></label>
    <label>Lot<input name="lot" style="width:110px;min-width:90px"></label>
    <label>Result<select name="result"><option value="pass">Pass</option><option value="fail">Fail</option></select></label>
    <label>Measurements<input name="measurements" placeholder="e.g. length 100.2 mm"></label>
    <label>Notes<input name="notes"></label>
    <label style="flex-direction:row;align-items:center;gap:6px"><input type="checkbox" name="create_ncr" style="min-width:0"> Open NCR if fail</label>
    <button>Record</button></form></div>` : ''}
  <div class="card"><h2>Open a non-conformance (NCR)</h2><form id="fn" class="inline">
    <label>Title<input name="title" required></label>
    <label>Severity<select name="severity"><option>minor</option><option>major</option><option>critical</option></select></label>
    <label>Work order<select name="wo_id">${woOpts}</select></label><label>Item<select name="item_id">${itemOpts}</select></label>
    <label>Description<input name="description" style="min-width:240px"></label><button>Open NCR</button></form></div>
  <div class="card"><h2>NCRs</h2><div class="tablewrap"><table><tr><th>No.</th><th>Title</th><th>Severity</th><th>Status</th><th>Ref</th><th>Corrective action</th><th></th></tr>
  ${ncrs.map((n) => `<tr><td>${esc(n.number)}</td><td>${esc(n.title)}<div class="muted">${esc(n.description)}</div></td><td>${badge(n.severity)}</td><td>${badge(n.status)}</td>
    <td>${esc(n.wo_number || n.sku || '')}</td><td>${esc(n.corrective_action)}</td>
    <td>${n.status === 'open' && can('quality') ? `<button class="sec" data-close="${n.id}">Close</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No NCRs.</td></tr>'}
  </table></div></div>
  <div class="card"><h2>Lot quality disposition</h2><div class="tablewrap"><table><tr><th>Item</th><th>Lot</th><th>Balance</th><th>Status</th><th></th></tr>${lots.map(l => `<tr><td>${esc(l.sku)}</td><td>${esc(l.lot)}</td><td>${num(l.balance)} ${esc(l.uom)}</td><td>${badge(l.quality_status)}${l.hold_reason && l.quality_status !== 'released' ? ` <span class="muted">${esc(l.hold_reason)}</span>` : ''}</td><td>${l.quality_status === 'on_hold' && can('quality') ? `<button class="sec" data-release="${l.item_id}" data-lot="${esc(l.lot)}">Release after re-inspection</button> <button class="danger" data-reject="${l.item_id}" data-lot="${esc(l.lot)}">Reject${l.balance > 0 ? ' &amp; scrap' : ''}</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5">No lots</td></tr>'}</table></div></div>
  <div class="card"><h2>Inspections</h2><div class="tablewrap"><table><tr><th>When</th><th>Type</th><th>Ref</th><th>Lot</th><th>Result</th><th>Measurements / notes</th><th>By</th></tr>
  ${insp.map((i) => `<tr><td>${dt(i.created_at)}</td><td>${esc(i.type)}</td><td>${esc(i.wo_number || i.sku || '')}</td><td>${esc(i.lot)}</td><td>${badge(i.result)}</td><td>${esc([i.measurements, i.notes].filter(Boolean).join(' · '))}</td><td>${esc(i.inspector)}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No inspections yet.</td></tr>'}
  </table></div></div>`;
  const fi = $('#fi');
  $('#exp-insp').onclick = act(() => exportCsv('inspections'));
  $('#exp-ncr').onclick = act(() => exportCsv('ncrs'));
  if (fi) {
    let autoLot = '';
    const woSel = $('[name=wo_id]', fi), itemSel = $('[name=item_id]', fi), lotIn = $('[name=lot]', fi);
    woSel.onchange = () => {
      const w = wos.find((x) => String(x.id) === woSel.value);
      if (w) {
        itemSel.value = String(w.item_id);
        if (!lotIn.value || lotIn.value === autoLot) { autoLot = w.lot || ''; lotIn.value = autoLot; }
      } else if (lotIn.value === autoLot) { autoLot = ''; lotIn.value = ''; }
    };
    fi.onsubmit = act(async (e) => {
      const d = formData(e.target); d.create_ncr = !!e.target.elements.namedItem('create_ncr').checked;
      const r = await post('/inspections', d); if (r.ncr) toast(r.ncr.number + ' opened'); viewQuality(el);
    }, 'Inspection recorded');
    $('#voiceinsp').onclick = () => openVoiceModal({
      context: 'inspection',
      title: 'Speak Inspection Result',
      samples: ['Final inspection pass lot LAMP-26-01 980 lm', 'Incoming inspection fail STEEL-BAR lot STL-01 scratches open NCR'],
      onApply: (p) => {
        if (p.insp_type) $('[name=type]', fi).value = p.insp_type;
        if (p.wo_id) { woSel.value = String(p.wo_id); woSel.onchange(); }
        if (p.item_id) itemSel.value = String(p.item_id);
        if (p.lot) lotIn.value = p.lot;
        if (p.result) $('[name=result]', fi).value = p.result;
        if (p.measurements) $('[name=measurements]', fi).value = p.measurements;
        if (p.notes) $('[name=notes]', fi).value = p.notes;
        fi.elements.namedItem('create_ncr').checked = Boolean(p.create_ncr);
      },
    });
  }
  $('#fn').onsubmit = act(async (e) => { await post('/ncrs', formData(e.target)); viewQuality(el); }, 'NCR opened');
  el.querySelectorAll('[data-release]').forEach((b) => (b.onclick = act(async () => { await post(`/lots/${b.dataset.release}/${encodeURIComponent(b.dataset.lot)}/release`, {}); viewQuality(el); }, 'Lot released')));
  el.querySelectorAll('[data-reject]').forEach((b) => (b.onclick = act(async () => {
    const reason = prompt(`Reject lot ${b.dataset.lot}. Its remaining stock will be scrapped. Reason:`); if (!reason) return;
    const r = await post(`/lots/${b.dataset.reject}/${encodeURIComponent(b.dataset.lot)}/reject`, { reason, scrap: true });
    toast(`Lot rejected, ${num(r.scrapped)} scrapped`); viewQuality(el);
  })));
  el.querySelectorAll('[data-close]').forEach((b) => (b.onclick = act(async () => {
    const ca = prompt('Corrective action taken:'); if (!ca) return;
    await post(`/ncrs/${b.dataset.close}/close`, { corrective_action: ca }); viewQuality(el);
  }, 'NCR closed')));
}

// ---------- traceability ----------
const traceLink = (itemId, lot, text) => `<a href="#/trace/${itemId}/${encodeURIComponent(lot ?? '')}">${esc(text)}</a>`;
const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
const lotLabel = (n) => `${esc(n.item.sku)} · ${n.lot ? 'lot ' + esc(n.lot) : '<i>no lot recorded</i>'}`;
const lotLinkHtml = (n) => `<a href="#/trace/${n.item.id}/${encodeURIComponent(n.lot ?? '')}">${lotLabel(n)}</a>`;

function nodeFacts(n) {
  const rec = n.receipts.map((r) => `received ${num(r.qty)} on ${dt(r.created_at)}${r.po_number ? ` from ${esc(r.supplier_name || '')} (${esc(r.po_number)})` : ''}${r.note ? ' (' + esc(r.note) + ')' : ''}`);
  const ships = (n.issues || []).filter((i) => i.shipment_number).map((i) => `shipped ${num(i.qty)} to ${esc(i.customer_name || '')} (${esc(i.shipment_number)})`);
  const insp = n.inspections.map((i) => `${esc(i.type.replace('_', '-'))} inspection ${badge(i.result)}`);
  return `<div class="muted">${num(n.balance)} ${esc(n.item.uom)} on hand${n.issued_total ? ` · ${num(n.issued_total)} issued out` : ''}${rec.length ? ' · ' + rec.join('; ') : ''}${ships.length ? ' · ' + ships.join('; ') : ''}</div>${insp.length ? `<div>${insp.join(' ')}</div>` : ''}`;
}
const woChip = (w) => `<a href="#/wo/${w.id}">${esc(w.number)}</a> ${badge(w.status)}`;

// forward tree: where did this lot go?
function fwdHtml(n, label = '') {
  const uses = n.used_in.map((u) => `<li>used ${num(u.qty)} in ${woChip(u.wo)}${u.outputs.length
    ? `<ul class="tree">${u.outputs.map((o) => fwdHtml(o, `made ${num(o.qty)} → `)).join('')}</ul>`
    : ' <span class="muted">(no good output)</span>'}</li>`).join('');
  return `<li>${label}${lotLinkHtml(n)}${nodeFacts(n)}${uses ? `<ul class="tree">${uses}</ul>` : ''}</li>`;
}
// backward tree: where did this lot come from?
function backHtml(n, label = '') {
  const made = n.produced_by.map((p) => `<li>made ${num(p.qty)} by ${woChip(p.wo)}${p.inspections.length ? ' · ' + p.inspections.map((i) => `${esc(i.type.replace('_', '-'))} ${badge(i.result)}`).join(' ') : ''}
    <ul class="tree">${p.inputs.map((i) => backHtml(i, `consumed ${num(i.qty)} of `)).join('') || '<li class="muted">no materials consumed</li>'}</ul></li>`).join('');
  return `<li>${label}${lotLinkHtml(n)}${nodeFacts(n)}${made ? `<ul class="tree">${made}</ul>` : ''}</li>`;
}

// flat list of every downstream lot, for a recall report
function flattenForward(n, rows = []) {
  for (const u of n.used_in) for (const o of u.outputs) {
    const shippedTo = (o.issues || []).filter((i) => i.shipment_number).map((i) => `${i.customer_name} (${i.shipment_number}: ${i.qty})`).join('; ');
    rows.push([n.item.sku, n.lot ?? '', u.wo.number, u.qty, o.item.sku, o.lot ?? '', o.qty, o.balance, o.issued_total, shippedTo]);
    flattenForward(o, rows);
  }
  return rows;
}
function downloadCsv(name, header, rows) {
  const cell = (v) => {
    if (v == null) return '""';
    let s = String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const csv = '\uFEFF' + [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function viewTrace(el, itemId, lotArg) {
  const items = await get('/items');
  const lotVal = lotArg === undefined ? '' : dec(lotArg);
  const form = `<div class="card"><h2>Trace a lot</h2><form id="tf" class="inline">
    <label>Item<select name="item_id">${items.map((i) => `<option value="${i.id}" ${String(i.id) === itemId ? 'selected' : ''}>${esc(i.sku)} – ${esc(i.name)}</option>`).join('')}</select></label>
    <label>Lot<input name="lot" value="${esc(lotVal)}" placeholder="blank = stock with no lot"></label><button>Trace</button></form></div>`;
  const wire = () => { $('#tf', el).onsubmit = (e) => { e.preventDefault(); const d = formData(e.target); location.hash = `#/trace/${d.item_id}/${encodeURIComponent(d.lot.trim())}`; }; };

  if (lotArg === undefined || !itemId) {
    const lots = await get('/lots');
    el.innerHTML = `<h1>Traceability</h1>${guideBanner('trace')}${form}
    <div class="card"><h2>Lots on file</h2><p class="muted">Receive materials with a lot number and every work order will record which lots it consumed (oldest first) and which lot it produced.</p>
    <div class="tablewrap"><table><tr><th>Item</th><th>Lot</th><th class="right">On hand</th><th>First seen</th><th></th></tr>
    ${lots.map((l) => `<tr><td>${esc(l.sku)} – ${esc(l.name)}</td><td>${esc(l.lot)}</td><td class="right">${num(l.balance)} ${esc(l.uom)}</td><td>${dt(l.first_seen)}</td><td>${traceLink(l.item_id, l.lot, 'Trace →')}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No lots yet. Receive stock with a lot number to get started.</td></tr>'}
    </table></div></div>`;
    return wire();
  }

  let t;
  try { t = await get(`/trace?item_id=${encodeURIComponent(itemId)}&lot=${encodeURIComponent(lotVal)}`); }
  catch (err) { el.innerHTML = `<h1>Traceability</h1>${form}<div class="card neg">${esc(err.message)}</div>`; return wire(); }
  const rows = flattenForward(t.forward);
  el.innerHTML = `<h1>Traceability</h1>${form}
  <div class="card"><h2>${lotLabel(t.forward)}</h2>${nodeFacts(t.forward)}</div>
  <div class="card"><div class="top"><h2>Where it came from</h2></div>
    <ul class="tree root">${backHtml(t.backward)}</ul></div>
  <div class="card"><div class="top"><h2>Where it went (recall list)</h2>
    ${rows.length ? '<button class="sec" id="csv">Download recall CSV</button>' : ''}</div>
    <ul class="tree root">${fwdHtml(t.forward)}</ul>
    ${rows.length ? `<p class="muted">${rows.length} downstream lot${rows.length === 1 ? '' : 's'} affected. "Issued out" shows what has already left stock, so you know what may need to be recalled.</p>` : ''}</div>`;
  wire();
  const c = $('#csv', el);
  if (c) c.onclick = () => downloadCsv(`recall-${t.forward.item.sku}-${lotVal || 'nolot'}.csv`,
    ['Source SKU', 'Source lot', 'Work order', 'Qty used', 'Output SKU', 'Output lot', 'Qty produced', 'Still on hand', 'Issued out', 'Shipped to'], rows);
}

// ---------- import / export ----------
const IMPORT_DEFS = [
  { kind: 'items', title: '1. Items', header: ['sku', 'name', 'uom', 'type', 'reorder_point', 'active'],
    desc: 'One row per item. New SKUs are created; existing SKUs are updated (blank cells keep the current value).',
    cols: 'sku and name are required · uom, type (raw / wip / finished), reorder_point, active (yes/no)',
    example: [['STEEL-A1', 'Steel plate 5mm', 'kg', 'raw', '50', 'yes'], ['WIDGET', 'Widget', 'pcs', 'finished', '0', 'yes']] },
  { kind: 'bom', title: '2. Bills of materials', header: ['parent_sku', 'component_sku', 'qty'],
    desc: 'One row per component. The rows for a parent item replace its current BOM. Import the items first.',
    cols: 'parent_sku, component_sku, qty (needed per 1 unit of the parent), all required',
    example: [['WIDGET', 'STEEL-A1', '2']] },
  { kind: 'stock', title: '3. Opening stock', header: ['sku', 'lot', 'qty', 'note'],
    desc: 'Each row records a receipt, so balances start from these numbers. Give each batch a lot number so it can be traced.',
    cols: 'sku and qty (positive) are required · lot, note',
    example: [['STEEL-A1', 'STEEL-A1-2026-01', '120', 'Opening stock']] },
];
const EXPORT_DEFS = [['items', 'Items'], ['bom', 'Bills of materials'], ['stock', 'Stock by lot'], ['movements', 'Stock movements'],
  ['work-orders', 'Work orders'], ['inspections', 'Inspections'], ['ncrs', 'NCRs'], ['audit', 'Audit log', true]];

async function exportCsv(kind) {
  const res = await fetch('/api/export/' + kind, { headers: { Authorization: 'Bearer ' + state.token } });
  if (!res.ok) { let m = 'Export failed'; try { m = (await res.json()).error || m; } catch {} throw new Error(m); }
  const blob = await res.blob();
  const name = ((res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/) || [])[1] || kind + '.csv';
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function importPreviewHtml(r) {
  const sum = Object.entries(r.summary).map(([k, v]) => `${esc(k.replace(/_/g, ' '))}: <b>${esc(v)}</b>`).join(' · ');
  if (!r.error_count) return `<p class="pos">All ${r.rows} row${r.rows === 1 ? '' : 's'} look good. ${sum}. Click <b>Import</b> to save them.</p>`;
  return `<p class="neg">${r.error_count} row${r.error_count === 1 ? ' has' : 's have'} problems. Nothing will be imported until they are fixed.</p>
    <div class="tablewrap"><table><tr><th>Row</th><th>Problem</th></tr>${r.errors.map((e) => `<tr><td>${e.row}</td><td>${esc(e.message)}</td></tr>`).join('')}</table></div>
    ${r.error_count > r.errors.length ? `<p class="muted">…and ${r.error_count - r.errors.length} more.</p>` : ''}
    <p class="muted">Row numbers match your spreadsheet (row 1 is the header). Fix the file and choose it again.</p>`;
}

async function viewData(el) {
  const importCards = IMPORT_DEFS.map((d) => `<div class="card" id="imp-${d.kind}"><div class="top"><h2>${d.title}</h2>
    <button class="sec" data-tpl="${d.kind}">Download template</button></div>
    <p>${esc(d.desc)}</p><p class="muted">Columns: ${esc(d.cols)}</p>
    <div class="row"><label>CSV file<input type="file" accept=".csv,text/csv"></label><button data-go disabled>Import</button></div>
    <div class="res" style="margin-top:10px"></div></div>`).join('');
  el.innerHTML = `<h1>Import / Export</h1>
  ${guideBanner('data')}
  ${can('planner') ? `<p class="muted">Import in this order: items, then bills of materials, then opening stock. Each file is checked first and nothing is saved until you click Import. If any row has a problem, nothing is imported.</p>${importCards}`
    : '<p class="muted">Importing needs the planner or admin role.</p>'}
  <div class="card"><h2>Export</h2><p class="muted">Download your data as CSV files that open in Excel.</p>
    <div class="row">${EXPORT_DEFS.filter((x) => !x[2] || isAdmin()).map(([k, t]) => `<button class="sec" data-exp="${k}">${esc(t)}</button>`).join('')}</div></div>`;

  el.querySelectorAll('[data-exp]').forEach((b) => (b.onclick = act(() => exportCsv(b.dataset.exp))));
  if (!can('planner')) return;
  IMPORT_DEFS.forEach((d) => {
    const card = $('#imp-' + d.kind, el), res = $('.res', card), go = $('[data-go]', card), file = $('input[type=file]', card);
    let csv = null;
    $('[data-tpl]', card).onclick = () => downloadCsv(d.kind + '-template.csv', d.header, d.example);
    file.onchange = act(async () => {
      csv = null; go.disabled = true; res.innerHTML = '';
      const f = file.files[0]; if (!f) return;
      if (f.size > 1.5 * 1024 * 1024) { res.innerHTML = '<p class="neg">File is too large (max 1.5 MB or 5,000 rows).</p>'; return; }
      const text = await f.text();
      let r; try { r = await post('/import/' + d.kind, { csv: text, commit: false }); }
      catch (err) { res.innerHTML = `<p class="neg">${esc(err.message)}</p>`; return; }
      res.innerHTML = importPreviewHtml(r);
      if (!r.error_count) { csv = text; go.disabled = false; }
    });
    go.onclick = act(async () => {
      if (!csv) return;
      go.disabled = true;
      const r = await post('/import/' + d.kind, { csv, commit: true });
      if (!r.committed) { res.innerHTML = importPreviewHtml(r); throw new Error('Nothing was imported. Fix the rows listed and try again'); }
      res.innerHTML = `<p class="pos">Imported ${r.rows} row${r.rows === 1 ? '' : 's'}: ${Object.entries(r.summary).map(([k, v]) => `${esc(k.replace(/_/g, ' '))} ${esc(v)}`).join(', ')}.</p>`;
      csv = null; file.value = '';
    }, 'Import complete');
  });
}

// ---------- team & audit (owner / admin) ----------
async function viewTeam(el) {
  const users = await get('/users');
  const roleOpts = isOwner() ? ['planner', 'operator', 'quality', 'admin', 'owner'] : ['planner', 'operator', 'quality'];
  const roleSel = roleOpts.map((r) => `<option value="${r}">${r[0].toUpperCase() + r.slice(1)}</option>`).join('');
  el.innerHTML = `<h1>Team</h1>
  ${guideBanner('team')}
  <div class="card"><h2>Add user</h2><form id="f" class="inline">
    <label>Name<input name="name" required></label><label>Email<input name="email" type="email" required></label>
    <label>Role<select name="role">${roleSel}</select></label>
    <label>Temp password<input name="password" type="password" minlength="8" required></label><button>Add</button></form>
    <p class="muted">Planner: items, BOMs, work orders, stock · Operator: run work orders, stock, inspections · Quality: inspections and NCRs${isOwner() ? ' · Admin: operations/team without Owner Insights' : ''}.</p></div>
  <div id="resetbox" style="display:none" class="guide"></div>
  <div class="card"><div class="tablewrap"><table><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th></th></tr>
  ${users.map((u) => {
    const canEditRow = u.id !== state.user.id && (isOwner() || !['owner', 'admin'].includes(u.role));
    return `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${canEditRow ? `<select data-role="${u.id}">${roleOpts.map((r) => `<option ${r === u.role ? 'selected' : ''}>${r}</option>`).join('')}</select>` : badge(u.role)}</td>
      <td>${u.active ? 'Active' : '<span class="muted">Disabled</span>'}${u.reset_requested ? ` <span class="badge b-in_progress">Reset requested</span>` : ''}</td>
      <td style="white-space:nowrap">${canEditRow ? `${u.active ? `<button type="button" class="sec" data-rlink="${u.id}" style="margin-right:6px">Reset link</button>` : ''}<button class="sec" data-tog="${u.id}" data-act="${u.active ? 0 : 1}">${u.active ? 'Disable' : 'Enable'}</button>` : ''}</td></tr>`;
  }).join('')}</table></div></div>`;
  $('#f').onsubmit = act(async (e) => { await post('/users', formData(e.target)); viewTeam(el); }, 'User added');
  el.querySelectorAll('[data-role]').forEach((s) => (s.onchange = act(async () => { await put('/users/' + s.dataset.role, { role: s.value }); }, 'Role updated')));
  el.querySelectorAll('[data-tog]').forEach((b) => (b.onclick = act(async () => { await put('/users/' + b.dataset.tog, { active: b.dataset.act === '1' }); viewTeam(el); })));
  el.querySelectorAll('[data-rlink]').forEach((b) => (b.onclick = act(async () => {
    const res = await post('/users/' + b.dataset.rlink + '/reset-link', {});
    const box = $('#resetbox');
    box.style.display = 'flex';
    box.innerHTML = `<div style="min-width:220px"><b>1-time reset link (30 min):</b><br><input id="rlinkval" readonly value="${esc(res.url)}" style="width:100%;margin-top:4px"></div><button type="button" class="sec" id="copyrlink">Copy link</button>`;
    $('#copyrlink').onclick = async () => {
      try { await navigator.clipboard.writeText(res.url); toast('Reset link copied'); } catch { $('#rlinkval').select(); toast('Copy from the box above'); }
    };
  })));
}

async function viewAudit(el, _, __, pg = { q: '', page: 0 }) {
  const { rows, hasMore } = await fetchPage('/audit', { q: pg.q }, pg.page);
  el.innerHTML = `<h1>Audit log</h1>
  ${guideBanner('audit')}
  <div class="card">${pagerHtml(pg.q, pg.page, hasMore, 'Search entity, action or user…')}<div class="tablewrap"><table><tr><th>When</th><th>User</th><th>Entity</th><th>Action</th><th>Detail</th></tr>
  ${rows.map((r) => `<tr><td>${dt(r.created_at)}</td><td>${esc(r.user_name)}</td><td>${esc(r.entity)} #${r.entity_id ?? ''}</td><td>${esc(r.action)}</td><td class="muted" style="word-break:break-all">${esc(r.detail)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No audit entries found.</td></tr>'}</table></div></div>`;
  wirePager(el, pg, () => viewAudit(el, null, null, pg));
}

// ---------- purchasing (suppliers & POs) ----------
async function viewPurchasing(el, arg, _, pg = { q: '', status: '', page: 0 }) {
  if (arg) return viewPODetail(el, arg);
  const [suppliers, items, { rows: pos, hasMore }] = await Promise.all([
    get('/suppliers?limit=500'), get('/items?limit=1000'), fetchPage('/purchase-orders', { q: pg.q, status: pg.status }, pg.page),
  ]);
  const activeSups = suppliers.filter((s) => s.active), activeItems = items.filter((i) => i.active);
  const stOpts = ['', 'draft', 'ordered', 'partial', 'received', 'cancelled'].map((s) => `<option value="${s}" ${s === pg.status ? 'selected' : ''}>${s || 'All statuses'}</option>`).join('');
  el.innerHTML = `<h1>Purchasing</h1>
  ${guideBanner('po')}
  ${can('planner') ? `<div class="card"><div class="top"><h2 style="margin:0">New purchase order</h2><button type="button" class="sec" id="scanpo" style="font-size:12.5px">📷 Scan Supplier Bill (AI)</button></div>
    <input type="file" id="scanpofile" accept="image/*" capture="environment" style="display:none">
    <div id="scanpores" style="margin-bottom:8px"></div>
    <form id="fpo">
    <div class="row">
      <label>Supplier<select name="supplier_id" required>${activeSups.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>
      <label>Expected date<input name="expected_date" type="date"></label>
      <label>Notes<input name="notes"></label>
    </div>
    <div id="polines" style="margin-top:10px"></div>
    <div class="row" style="margin-top:8px"><button type="button" class="sec" id="addpol">+ Add line</button><button ${activeSups.length && activeItems.length ? '' : 'disabled'}>Create PO</button></div>
    ${activeSups.length ? '' : '<p class="muted">Add a supplier below first.</p>'}</form></div>` : ''}
  <div class="card"><h2>Purchase orders</h2>${pagerHtml(pg.q, pg.page, hasMore, 'Search PO# or supplier…', `<select name="status">${stOpts}</select>`)}
    <div class="tablewrap"><table><tr><th>Number</th><th>Supplier</th><th>Status</th><th>Expected</th><th class="right">Lines</th><th class="right">Total</th></tr>
    ${pos.map((p) => `<tr class="click" data-id="${p.id}"><td><b>${esc(p.number)}</b></td><td>${esc(p.supplier_name)}</td><td>${badge(p.status)}</td><td>${esc(p.expected_date)}</td><td class="right">${p.line_count}</td><td class="right">${num(p.total_cost)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No purchase orders found.</td></tr>'}
    </table></div></div>
  <div class="card"><h2>Suppliers</h2>
    ${can('planner') ? `<form id="fsup" class="inline" style="margin-bottom:12px">
      <label>Name<input name="name" required></label><label>Code<input name="code" style="width:100px;min-width:80px"></label>
      <label>Email<input name="email" type="email"></label><label>Phone<input name="phone"></label><button>Add supplier</button></form>` : ''}
    <div class="tablewrap"><table><tr><th>Name</th><th>Code</th><th>Email</th><th>Phone</th><th>Status</th><th></th></tr>
    ${suppliers.map((s) => `<tr><td>${esc(s.name)}</td><td>${esc(s.code)}</td><td>${esc(s.email)}</td><td>${esc(s.phone)}</td>
      <td>${s.active ? 'Active' : '<span class="muted">Inactive</span>'}</td>
      <td>${can('planner') ? `<button class="sec" data-stog="${s.id}" data-act="${s.active ? 0 : 1}">${s.active ? 'Disable' : 'Enable'}</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No suppliers yet.</td></tr>'}
    </table></div></div>`;
  wirePager(el, pg, () => viewPurchasing(el, null, null, pg));
  el.querySelectorAll('tr.click').forEach((r) => (r.onclick = () => (location.hash = '#/po/' + r.dataset.id)));
  const pol = $('#polines');
  if (pol) {
    const lineHtml = (itemId = '', qty = 1, cost = 0) => `<div class="row" style="margin-bottom:6px">
      <label>Item<select name="i">${activeItems.map((i) => `<option value="${i.id}" ${String(i.id) === String(itemId) ? 'selected' : ''}>${esc(i.sku)} – ${esc(i.name)}</option>`).join('')}</select></label>
      <label>Qty<input name="q" type="number" min="0.000001" step="any" value="${qty}" required style="width:100px;min-width:80px"></label>
      <label>Unit cost<input name="c" type="number" min="0" step="any" value="${cost}" style="width:100px;min-width:80px"></label>
      <button type="button" class="danger" data-rm>Remove</button></div>`;
    const wireRm = () => pol.querySelectorAll('[data-rm]').forEach((b) => (b.onclick = () => b.parentElement.remove()));
    if (activeItems.length) { pol.innerHTML = lineHtml(); wireRm(); }
    $('#addpol').onclick = () => { if (!activeItems.length) return toast('Add items first', true); pol.insertAdjacentHTML('beforeend', lineHtml()); wireRm(); };
    const scanPoIn = $('#scanpofile');
    $('#scanpo').onclick = () => scanPoIn.click();
    scanPoIn.onchange = act(async () => {
      const file = scanPoIn.files[0]; if (!file) return;
      const box = $('#scanpores');
      box.innerHTML = '<div class="guide"><div>Reading supplier bill photo with Gemini AI…</div></div>';
      try {
        const img = await compressBillImage(file);
        const r = await post('/ai/scan-bill', img);
        const b = r.bill || {};
        const form = $('#fpo');
        if (b.supplier_id) $('[name=supplier_id]', form).value = String(b.supplier_id);
        if (b.bill_date && !$('[name=expected_date]', form).value) $('[name=expected_date]', form).value = b.bill_date;
        const billNote = [b.bill_number ? `Bill #${b.bill_number}` : '', b.notes || ''].filter(Boolean).join(' · ');
        if (billNote) $('[name=notes]', form).value = billNote;
        const lines = b.lines || [];
        if (lines.length && activeItems.length) {
          pol.innerHTML = lines.map((l) => lineHtml(l.item_id || '', l.qty || 1, l.unit_cost || 0)).join('');
          wireRm();
        }
        const unmatched = lines.filter((l) => !l.item_id);
        box.innerHTML = `<div class="guide" style="flex-direction:column;align-items:stretch">
          <div><b>Scanned ${esc(b.supplier_name || 'Supplier Bill')}</b>${b.bill_number ? ` (#${esc(b.bill_number)})` : ''} · ${lines.length} line(s) extracted (${esc(r.model || 'Gemini')})</div>
          ${!b.supplier_id && b.supplier_name ? `<div class="muted" style="font-size:12px">Supplier "${esc(b.supplier_name)}" not in list yet — add below or pick an existing supplier.</div>` : ''}
          ${unmatched.length ? `<div class="muted" style="font-size:12px">Unmatched item(s): ${unmatched.map((u) => `${esc(u.raw_name)} (${num(u.qty)} @ ₹${num(u.unit_cost)})`).join('; ')} — select closest SKU in lines below.</div>` : ''}
        </div>`;
        toast('Supplier bill extracted');
      } catch (err) {
        box.innerHTML = `<p class="neg">${esc(err.message)}</p>`;
      } finally { scanPoIn.value = ''; }
    });
    $('#fpo').onsubmit = act(async (e) => {
      const d = formData(e.target);
      const lines = [...pol.children].map((r) => ({ item_id: Number($('[name=i]', r).value), qty: Number($('[name=q]', r).value), unit_cost: Number($('[name=c]', r).value || 0) }));
      const r = await post('/purchase-orders', { supplier_id: Number(d.supplier_id), expected_date: d.expected_date, notes: d.notes, lines });
      toast(r.number + ' created'); location.hash = '#/po/' + r.id;
    });
  }
  const fsup = $('#fsup');
  if (fsup) fsup.onsubmit = act(async (e) => { await post('/suppliers', formData(e.target)); viewPurchasing(el, null, null, pg); }, 'Supplier added');
  el.querySelectorAll('[data-stog]').forEach((b) => (b.onclick = act(async () => { await put('/suppliers/' + b.dataset.stog, { active: b.dataset.act === '1' }); viewPurchasing(el, null, null, pg); })));
}

async function viewPODetail(el, id) {
  const po = await get('/purchase-orders/' + id);
  const reload = () => viewPODetail(el, id);
  const openLines = po.lines.filter((l) => l.received_qty < l.qty - 1e-9);
  const poStage = po.status === 'partial' ? 'ordered' : po.status;
  const poNext = 'po_' + poStage;
  el.innerHTML = `<div class="top"><h1>${esc(po.number)} ${badge(po.status)}</h1><a href="#/po">← All purchase orders</a></div>
  ${stepperHtml(['draft', 'ordered', 'received'], poStage)}
  ${nextHint(poNext)}
  <div class="card"><p>Supplier: <b>${esc(po.supplier.name)}</b>${po.expected_date ? ' · Expected ' + esc(po.expected_date) : ''}</p>
    ${po.notes ? `<p class="muted">${esc(po.notes)}</p>` : ''}
    <div class="row">
      ${po.status === 'draft' && can('planner') ? '<button data-pa="order">Place order</button>' : ''}
      ${['draft', 'ordered'].includes(po.status) && can('planner') ? '<button class="danger" data-pa="cancel">Cancel</button>' : ''}
    </div></div>
  <div class="card"><h2>Lines</h2><div class="tablewrap"><table><tr><th>Item</th><th class="right">Ordered</th><th class="right">Received</th><th class="right">Remaining</th><th class="right">Unit cost</th></tr>
    ${po.lines.map((l) => `<tr><td>${esc(l.sku)} – ${esc(l.name)}</td><td class="right">${num(l.qty)} ${esc(l.uom)}</td><td class="right">${num(l.received_qty)}</td>
      <td class="right">${num(Math.max(0, l.qty - l.received_qty))}</td><td class="right">${num(l.unit_cost)}</td></tr>`).join('')}</table></div></div>
  ${['ordered', 'partial'].includes(po.status) && openLines.length && can('planner', 'operator') ? `<div class="card"><h2>Receive goods</h2><form id="rf">
    ${openLines.map((l) => `<div class="row" style="margin-bottom:8px" data-line="${l.id}">
      <div style="min-width:170px"><b>${esc(l.sku)}</b> <span class="muted">(${num(l.qty - l.received_qty)} ${esc(l.uom)} left)</span></div>
      <label>Receive qty<input name="qty" type="number" min="0" max="${l.qty - l.received_qty}" step="any" value="${l.qty - l.received_qty}" style="width:110px;min-width:90px"></label>
      <label>Lot<input name="lot" placeholder="Supplier batch/lot" style="width:160px;min-width:100px"></label></div>`).join('')}
    <button>Record receipt</button></form></div>` : ''}
  ${po.receipts.length ? `<div class="card"><h2>Receipts</h2><div class="tablewrap"><table><tr><th>When</th><th>Item</th><th class="right">Qty</th><th>Lot</th><th>By</th></tr>
    ${po.receipts.map((r) => `<tr><td>${dt(r.created_at)}</td><td>${esc(r.sku)}</td><td class="right pos">+${num(r.qty)}</td><td>${r.lot ? traceLink(r.item_id, r.lot, r.lot) : ''}</td><td>${esc(r.user_name)}</td></tr>`).join('')}</table></div></div>` : ''}`;
  el.querySelectorAll('[data-pa]').forEach((b) => (b.onclick = act(async () => {
    if (b.dataset.pa === 'cancel' && !confirm('Cancel this purchase order?')) return;
    await post(`/purchase-orders/${id}/${b.dataset.pa}`); reload();
  }, 'Updated')));
  const rf = $('#rf');
  if (rf) rf.onsubmit = act(async () => {
    const lines = [...rf.querySelectorAll('[data-line]')].map((row) => ({
      line_id: Number(row.dataset.line), qty: Number($('[name=qty]', row).value || 0), lot: $('[name=lot]', row).value.trim(),
    })).filter((l) => l.qty > 0);
    if (!lines.length) throw new Error('Enter at least one quantity to receive');
    await post(`/purchase-orders/${id}/receive`, { lines }); reload();
  }, 'Goods received');
}

// ---------- customers & shipments ----------
async function viewShipments(el, arg, _, pg = { q: '', status: '', page: 0 }) {
  if (arg) return viewShipmentDetail(el, arg);
  const [customers, items, { rows: ships, hasMore }] = await Promise.all([
    get('/customers?limit=500'), get('/items?limit=1000'), fetchPage('/shipments', { q: pg.q, status: pg.status }, pg.page),
  ]);
  const activeCusts = customers.filter((c) => c.active), activeItems = items.filter((i) => i.active);
  const priceMap = Object.fromEntries(activeItems.map((i) => [String(i.id), Number(i.unit_price || 0)]));
  const stOpts = ['', 'draft', 'shipped', 'cancelled'].map((s) => `<option value="${s}" ${s === pg.status ? 'selected' : ''}>${s || 'All statuses'}</option>`).join('');
  el.innerHTML = `<h1>Shipments &amp; Billing</h1>
  ${guideBanner('ship')}
  ${can('planner') ? `<div class="card"><h2>New shipment &amp; bill</h2><form id="fsh">
    <div class="row">
      <label>Customer<select name="customer_id" required>${activeCusts.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></label>
      <label>Ship date<input name="ship_date" type="date"></label>
      <label>Tracking<input name="tracking"></label>
      <label>Payment terms<input name="payment_terms" placeholder="e.g. Net 15 / Due on receipt"></label>
      <label>Shipping charge (₹)<input name="shipping_charge" type="number" min="0" step="any" value="0" style="width:110px;min-width:90px"></label>
      <label>Tax label<input name="tax_label" value="GST" style="width:85px;min-width:70px"></label>
      <label>Notes<input name="notes"></label>
    </div>
    <div id="shlines" style="margin-top:10px"></div>
    <div class="row" style="margin-top:8px"><button type="button" class="sec" id="addshl">+ Add line</button><button ${activeCusts.length && activeItems.length ? '' : 'disabled'}>Create shipment &amp; bill</button></div>
    ${activeCusts.length ? '' : '<p class="muted">Add a customer below first.</p>'}</form></div>` : ''}
  <div class="card"><h2>Shipments</h2>${pagerHtml(pg.q, pg.page, hasMore, 'Search SHP#, INV#, customer or tracking…', `<select name="status">${stOpts}</select>`)}
    <div class="tablewrap"><table><tr><th>Shipment #</th><th>Invoice #</th><th>Customer</th><th>Status</th><th>Ship date</th><th>Tracking</th><th class="right">Bill total</th><th></th></tr>
    ${ships.map((s) => `<tr class="click" data-id="${s.id}"><td><b>${esc(s.number)}</b></td><td><code>${esc(s.invoice_number || '')}</code></td><td>${esc(s.customer_name)}</td><td>${badge(s.status)}</td><td>${esc(s.ship_date)}</td><td>${esc(s.tracking)}</td><td class="right">${s.grand_total > 0 ? inr(s.grand_total) : '<span class="muted">—</span>'}</td>
      <td class="right" style="white-space:nowrap">${s.status !== 'cancelled' ? `<button type="button" class="sec" data-pbtn="${s.id}" style="padding:4px 10px;font-size:12px">Print Bill</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No shipments found.</td></tr>'}
    </table></div></div>
  <div class="card"><h2>Customers</h2>
    ${can('planner') ? `<form id="fcust" class="inline" style="margin-bottom:12px">
      <label>Name<input name="name" required></label><label>Code<input name="code" style="width:90px;min-width:75px"></label>
      <label>GSTIN / Tax ID<input name="gstin" placeholder="Optional" style="width:140px;min-width:110px"></label>
      <label>Email<input name="email" type="email"></label><label>Phone<input name="phone"></label>
      <label>Address<input name="address" style="min-width:200px"></label><button>Add customer</button></form>` : ''}
    <div class="tablewrap"><table><tr><th>Name</th><th>Code</th><th>GSTIN / Tax ID</th><th>Contact</th><th>Address</th><th>Status</th><th></th></tr>
    ${customers.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.code)}</td><td>${esc(c.gstin)}</td>
      <td>${esc([c.email, c.phone].filter(Boolean).join(' · '))}</td><td class="muted">${esc(c.address)}</td>
      <td>${c.active ? 'Active' : '<span class="muted">Inactive</span>'}</td>
      <td style="white-space:nowrap">${can('planner') ? `<button class="sec" data-cedit="${c.id}" style="margin-right:6px">Edit</button><button class="sec" data-ctog="${c.id}" data-act="${c.active ? 0 : 1}">${c.active ? 'Disable' : 'Enable'}</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No customers yet.</td></tr>'}
    </table></div><div id="ceditbox"></div></div>`;
  wirePager(el, pg, () => viewShipments(el, null, null, pg));
  el.querySelectorAll('tr.click').forEach((r) => (r.onclick = () => (location.hash = '#/ship/' + r.dataset.id)));
  el.querySelectorAll('[data-pbtn]').forEach((b) => (b.onclick = (e) => {
    e.stopPropagation();
    location.hash = '#/ship/' + b.dataset.pbtn + '?print=1';
  }));
  const shl = $('#shlines');
  if (shl) {
    const firstPrice = activeItems.length ? priceMap[String(activeItems[0].id)] || 0 : 0;
    const lineHtml = () => `<div class="row" style="margin-bottom:6px">
      <label>Item<select name="i">${activeItems.map((i) => `<option value="${i.id}">${esc(i.sku)} – ${esc(i.name)}</option>`).join('')}</select></label>
      <label>Qty<input name="q" type="number" min="0.000001" step="any" value="1" required style="width:85px;min-width:70px"></label>
      <label>Unit price (₹)<input name="up" type="number" min="0" step="any" value="${firstPrice}" style="width:105px;min-width:85px"></label>
      <label>Disc %<input name="dp" type="number" min="0" max="100" step="any" value="0" style="width:75px;min-width:65px"></label>
      <label>Tax %<input name="tx" type="number" min="0" max="100" step="any" value="18" style="width:75px;min-width:65px"></label>
      <label>Lot (blank = FIFO)<input name="l" style="width:120px;min-width:85px"></label>
      <button type="button" class="danger" data-rm>Remove</button></div>`;
    const wireLineRow = (row) => {
      const sel = $('[name=i]', row), up = $('[name=up]', row);
      sel.onchange = () => { up.value = priceMap[sel.value] ?? 0; };
      $('[data-rm]', row).onclick = () => row.remove();
    };
    if (activeItems.length) { shl.innerHTML = lineHtml(); wireLineRow(shl.lastElementChild); }
    $('#addshl').onclick = () => {
      if (!activeItems.length) return toast('Add items first', true);
      shl.insertAdjacentHTML('beforeend', lineHtml());
      wireLineRow(shl.lastElementChild);
    };
    $('#fsh').onsubmit = act(async (e) => {
      const d = formData(e.target);
      const lines = [...shl.children].map((r) => ({
        item_id: Number($('[name=i]', r).value),
        qty: Number($('[name=q]', r).value),
        unit_price: Number($('[name=up]', r).value || 0),
        discount_pct: Number($('[name=dp]', r).value || 0),
        tax_rate: Number($('[name=tx]', r).value || 0),
        lot: $('[name=l]', r).value.trim() || null,
      }));
      const r = await post('/shipments', {
        customer_id: Number(d.customer_id), ship_date: d.ship_date, tracking: d.tracking, notes: d.notes,
        payment_terms: d.payment_terms, shipping_charge: Number(d.shipping_charge || 0), tax_label: d.tax_label, lines,
      });
      toast(r.number + ' created'); location.hash = '#/ship/' + r.id;
    });
  }
  const fcust = $('#fcust');
  if (fcust) fcust.onsubmit = act(async (e) => { await post('/customers', formData(e.target)); viewShipments(el, null, null, pg); }, 'Customer added');
  el.querySelectorAll('[data-ctog]').forEach((b) => (b.onclick = act(async () => { await put('/customers/' + b.dataset.ctog, { active: b.dataset.act === '1' }); viewShipments(el, null, null, pg); })));
  el.querySelectorAll('[data-cedit]').forEach((b) => (b.onclick = () => {
    const c = customers.find((x) => x.id === Number(b.dataset.cedit));
    const box = $('#ceditbox', el);
    box.innerHTML = `<div class="card" style="margin-top:12px;background:#f8fafc"><h2>Edit customer: ${esc(c.name)}</h2><form id="ceform" class="inline">
      <label>Name<input name="name" value="${esc(c.name)}" required></label><label>Code<input name="code" value="${esc(c.code || '')}"></label>
      <label>GSTIN / Tax ID<input name="gstin" value="${esc(c.gstin || '')}"></label><label>Email<input name="email" type="email" value="${esc(c.email || '')}"></label>
      <label>Phone<input name="phone" value="${esc(c.phone || '')}"></label><label>Address<input name="address" value="${esc(c.address || '')}" style="min-width:220px"></label>
      <button>Save</button><button type="button" class="sec" id="cecancel">Cancel</button></form></div>`;
    $('#cecancel', box).onclick = () => (box.innerHTML = '');
    $('#ceform', box).onsubmit = act(async (e) => { await put('/customers/' + c.id, formData(e.target)); viewShipments(el, null, null, pg); }, 'Customer updated');
  }));
}

async function viewShipmentDetail(el, rawId) {
  const [id, qs = ''] = String(rawId).split('?');
  const autoPrint = new URLSearchParams(qs).get('print') === '1';
  const sh = await get('/shipments/' + id);
  const reload = () => viewShipmentDetail(el, id);
  const shNext = 'ship_' + sh.status;
  const org = sh.org || state.orgBilling || { name: state.org || '' };
  const cust = sh.customer || {};
  const bill = sh.bill || { invoice_number: sh.invoice_number || sh.number, invoice_date: sh.ship_date || '', payment_terms: '', tax_label: 'GST', subtotal: 0, discount_total: 0, taxable_total: 0, tax_total: 0, shipping_charge: 0, grand_total: 0 };
  const canEditBill = sh.status !== 'cancelled' && can('planner');

  el.innerHTML = `<div class="top no-print"><h1>${esc(sh.number)} ${badge(sh.status)}</h1><div class="row"><button type="button" id="printbill">Print Bill</button>${canEditBill ? '<button type="button" class="sec" id="editbillbtn">Edit Bill &amp; Prices</button>' : ''}<a href="#/ship"><button type="button" class="sec">← All shipments</button></a></div></div>
  ${stepperHtml(['draft', 'shipped'], sh.status)}
  ${nextHint(shNext)}
  <div class="card no-print"><p>Customer: <b>${esc(cust.name)}</b> · Invoice: <code>${esc(bill.invoice_number)}</code> · Total: <b>${inr(bill.grand_total)}</b>${sh.ship_date ? ' · Ship date ' + esc(sh.ship_date) : ''}${sh.tracking ? ' · Tracking <code>' + esc(sh.tracking) + '</code>' : ''}</p>
    ${sh.notes ? `<p class="muted">${esc(sh.notes)}</p>` : ''}
    <div class="row">
      ${sh.status === 'draft' && can('planner', 'operator') ? '<button data-sa="ship">Ship &amp; deduct stock</button>' : ''}
      ${sh.status === 'draft' && can('planner') ? '<button class="danger" data-sa="cancel">Cancel</button>' : ''}
    </div></div>

  ${canEditBill ? `<div id="inv-edit-box" class="card no-print" style="display:none"><h2>Edit Bill &amp; Line Pricing</h2><form id="binvf">
    <div class="row" style="margin-bottom:10px">
      <label>Invoice #<input name="invoice_number" value="${esc(bill.invoice_number)}" required></label>
      <label>Invoice date<input name="invoice_date" type="date" value="${esc(bill.invoice_date || '')}"></label>
      <label>Payment terms<input name="payment_terms" value="${esc(bill.payment_terms || '')}" placeholder="Net 15 / Advance"></label>
      <label>Tax label<input name="tax_label" value="${esc(bill.tax_label || 'GST')}" style="width:90px;min-width:75px"></label>
      <label>Shipping charge (₹)<input name="shipping_charge" type="number" min="0" step="any" value="${bill.shipping_charge || 0}" style="width:115px;min-width:90px"></label>
      <label>Notes<input name="notes" value="${esc(sh.notes || '')}" style="min-width:200px"></label>
    </div>
    <div class="tablewrap"><table><tr><th>Item</th><th class="right">Qty</th><th>Unit price (₹)</th><th>Disc %</th><th>Tax %</th></tr>
    ${sh.lines.map((l) => `<tr data-blid="${l.id}"><td><b>${esc(l.sku)}</b> – ${esc(l.name)}</td><td class="right">${num(l.qty)} ${esc(l.uom)}</td>
      <td><input data-up type="number" min="0" step="any" value="${l.unit_price || 0}" style="width:105px;min-width:85px"></td>
      <td><input data-dp type="number" min="0" max="100" step="any" value="${l.discount_pct || 0}" style="width:75px;min-width:65px"></td>
      <td><input data-tx type="number" min="0" max="100" step="any" value="${l.tax_rate || 0}" style="width:75px;min-width:65px"></td></tr>`).join('')}
    </table></div>
    <div class="row" style="margin-top:12px"><button>Save bill</button><button type="button" class="sec" id="cancelbinv">Cancel</button></div>
  </form></div>` : ''}

  <div id="invwrap"><div class="inv-sheet">
    <div class="no-print" style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px">
      <span class="muted" style="font-size:12px">Detailed Customer Bill Preview</span>
      <button type="button" class="sec" id="printbill2" style="padding:4px 12px;font-size:12.5px">Print Bill / Save PDF</button>
    </div>
    <div class="inv-head">
      <div>
        <div style="font-size:11px;font-weight:700;letter-spacing:.8px;color:var(--muted);text-transform:uppercase">Tax Invoice / Detailed Bill</div>
        <h2 style="font-size:20px;margin:2px 0 4px">${esc(org.name || state.org || '')}</h2>
        ${org.address ? `<div class="muted" style="font-size:12.5px">${esc(org.address)}</div>` : (isAdmin() ? `<div class="muted no-print" style="font-size:12px"><a href="#/account">Add seller address &amp; GSTIN in Account →</a></div>` : '')}
        <div class="muted" style="font-size:12.5px">${[org.gstin ? `GSTIN / Tax ID: ${org.gstin}` : '', org.phone ? `Tel: ${org.phone}` : ''].filter(Boolean).map(esc).join(' · ')}</div>
      </div>
      <div style="text-align:right;font-size:13px;line-height:1.6">
        <div><b>Invoice #:</b> ${esc(bill.invoice_number)}</div>
        <div><b>Invoice Date:</b> ${esc(bill.invoice_date || '—')}</div>
        <div><b>Shipment #:</b> ${esc(sh.number)} (${esc(sh.status)})</div>
        ${sh.ship_date ? `<div><b>Ship Date:</b> ${esc(sh.ship_date)}</div>` : ''}
        ${bill.payment_terms ? `<div><b>Terms:</b> ${esc(bill.payment_terms)}</div>` : ''}
        ${sh.tracking ? `<div><b>Tracking:</b> ${esc(sh.tracking)}</div>` : ''}
      </div>
    </div>

    <div class="inv-parties">
      <div class="inv-box">
        <div style="font-size:11px;font-weight:700;text-transform:uppercase;color:var(--muted);margin-bottom:4px">Bill To (Customer)</div>
        <div><b>${esc(cust.name)}</b>${cust.code ? ` <span class="muted">(${esc(cust.code)})</span>` : ''}</div>
        ${cust.address ? `<div>${esc(cust.address)}</div>` : ''}
        ${cust.gstin ? `<div>GSTIN / Tax ID: <b>${esc(cust.gstin)}</b></div>` : ''}
        ${cust.phone || cust.email ? `<div class="muted">${esc([cust.phone, cust.email].filter(Boolean).join(' · '))}</div>` : ''}
      </div>
      <div class="inv-box">
        <div style="font-size:11px;font-weight:700;text-transform:uppercase;color:var(--muted);margin-bottom:4px">Dispatch &amp; Summary</div>
        <div><b>Line items:</b> ${sh.lines.length}</div>
        <div><b>Tax scheme:</b> ${esc(bill.tax_label || 'GST')}</div>
        <div><b>Amount due:</b> <b>${inr(bill.grand_total)}</b></div>
        ${sh.notes ? `<div class="muted" style="margin-top:4px">Note: ${esc(sh.notes)}</div>` : ''}
      </div>
    </div>

    <div class="tablewrap"><table>
      <tr><th>#</th><th>Item &amp; Description</th><th>Lot / Batch</th><th class="right">Qty</th><th class="right">Rate</th><th class="right">Disc %</th><th class="right">Taxable</th><th class="right">${esc(bill.tax_label)}</th><th class="right">Total</th></tr>
      ${sh.lines.map((l, idx) => `<tr>
        <td>${idx + 1}</td>
        <td><b>${esc(l.sku)}</b><div class="muted" style="font-size:12px">${esc(l.name)}</div></td>
        <td>${l.dispatched_lots && l.dispatched_lots.length ? esc(l.dispatched_lots.join(', ')) : '<span class="muted">FIFO</span>'}</td>
        <td class="right">${num(l.qty)} ${esc(l.uom)}</td>
        <td class="right">${inr(l.unit_price)}</td>
        <td class="right">${l.discount_pct ? num(l.discount_pct) + '%' : '—'}</td>
        <td class="right">${inr(l.taxable_amount)}</td>
        <td class="right">${l.tax_rate ? `${num(l.tax_rate)}%<div class="muted" style="font-size:11.5px">${inr(l.tax_amount)}</div>` : inr(0)}</td>
        <td class="right"><b>${inr(l.line_total)}</b></td>
      </tr>`).join('')}
    </table></div>

    <div style="display:flex;justify-content:space-between;align-items:flex-end;gap:20px;flex-wrap:wrap;margin-top:16px">
      <div class="muted" style="font-size:12px;max-width:340px">
        Computer-generated commercial invoice from MES-Lite.<br>
        Lot / batch traceability recorded at dispatch.
      </div>
      <div class="inv-totals">
        <div><span>Gross Subtotal</span><span>${inr(bill.subtotal)}</span></div>
        ${bill.discount_total > 0 ? `<div><span>Discount</span><span>-${inr(bill.discount_total)}</span></div>` : ''}
        <div><span>Taxable Value</span><span>${inr(bill.taxable_total)}</span></div>
        <div><span>${esc(bill.tax_label)} Total</span><span>${inr(bill.tax_total)}</span></div>
        ${bill.shipping_charge > 0 ? `<div><span>Shipping / Freight</span><span>${inr(bill.shipping_charge)}</span></div>` : ''}
        <div class="grand"><span>Grand Total</span><span>${inr(bill.grand_total)}</span></div>
      </div>
    </div>
  </div></div>

  ${sh.movements.length ? `<div class="card no-print"><h2>Shipped lots (traceability)</h2><div class="tablewrap"><table><tr><th>When</th><th>Item</th><th class="right">Qty</th><th>Lot</th><th>By</th></tr>
    ${sh.movements.map((m) => `<tr><td>${dt(m.created_at)}</td><td>${esc(m.sku)}</td><td class="right">${num(m.qty)}</td><td>${m.lot ? traceLink(m.item_id, m.lot, m.lot) : '<span class="muted">(no lot)</span>'}</td><td>${esc(m.user_name)}</td></tr>`).join('')}</table></div></div>` : ''}`;

  const triggerPrint = () => {
    document.body.classList.add('printing-invoice');
    window.print();
    setTimeout(() => document.body.classList.remove('printing-invoice'), 500);
  };
  $('#printbill').onclick = triggerPrint;
  $('#printbill2').onclick = triggerPrint;
  if (autoPrint) {
    history.replaceState(null, '', '#/ship/' + id);
    setTimeout(triggerPrint, 120);
  }
  const editBtn = $('#editbillbtn');
  if (editBtn) {
    const box = $('#inv-edit-box');
    editBtn.onclick = () => { box.style.display = box.style.display === 'none' ? 'block' : 'none'; };
    $('#cancelbinv').onclick = () => { box.style.display = 'none'; };
    $('#binvf').onsubmit = act(async (e) => {
      const d = formData(e.target);
      const lineUpdates = [...box.querySelectorAll('[data-blid]')].map((tr) => ({
        id: Number(tr.dataset.blid),
        unit_price: Number($('[data-up]', tr).value || 0),
        discount_pct: Number($('[data-dp]', tr).value || 0),
        tax_rate: Number($('[data-tx]', tr).value || 0),
      }));
      await put(`/shipments/${id}/invoice`, {
        invoice_number: d.invoice_number, invoice_date: d.invoice_date, payment_terms: d.payment_terms,
        tax_label: d.tax_label, shipping_charge: Number(d.shipping_charge || 0), notes: d.notes, lines: lineUpdates,
      });
      reload();
    }, 'Invoice updated');
  }
  el.querySelectorAll('[data-sa]').forEach((b) => (b.onclick = act(async () => {
    if (b.dataset.sa === 'cancel' && !confirm('Cancel this shipment?')) return;
    await post(`/shipments/${id}/${b.dataset.sa}`); reload();
  }, b.dataset.sa === 'ship' ? 'Shipment dispatched' : 'Cancelled')));
}

function viewAccount(el) {
  const ob = state.orgBilling || { name: state.org || '', gstin: '', address: '', phone: '' };
  el.innerHTML = `<h1>Account</h1>
  ${isAdmin() ? `<div class="card" style="max-width:520px"><h2>Company Billing Profile (Seller on Invoices)</h2><form id="orgbf">
    <label>Company name<input name="name" value="${esc(ob.name || '')}" required></label>
    <label style="margin-top:10px">GSTIN / Tax ID<input name="gstin" value="${esc(ob.gstin || '')}" placeholder="e.g. 27ABCDE1234F1Z5"></label>
    <label style="margin-top:10px">Phone<input name="phone" value="${esc(ob.phone || '')}" placeholder="e.g. +91-98200-00000"></label>
    <label style="margin-top:10px">Address<input name="address" value="${esc(ob.address || '')}" placeholder="Factory / registered billing address"></label>
    <button style="margin-top:12px">Save billing profile</button></form></div>` : ''}
  <div class="card" style="max-width:440px"><h2>Change password</h2><form id="pf">
    <label>Current password<input name="current_password" type="password" required autocomplete="current-password"></label>
    <label style="margin-top:10px">New password (min 8 chars)<input name="new_password" type="password" minlength="8" required autocomplete="new-password"></label>
    <button style="margin-top:12px">Update password</button></form></div>
  <div class="card" style="max-width:440px"><h2>Sessions</h2><p class="muted">Revoke all active sessions across devices.</p>
    <button type="button" class="danger" id="lall">Log out everywhere</button></div>`;
  const orgbf = $('#orgbf');
  if (orgbf) {
    orgbf.onsubmit = act(async (e) => {
      const r = await put('/org/billing', formData(e.target));
      state.orgBilling = r.org_billing; state.org = r.org_billing.name;
      render();
    }, 'Billing profile saved');
  }
  $('#pf').onsubmit = act(async (e) => {
    const r = await post('/auth/change-password', formData(e.target));
    if (r.token) { state.token = r.token; localStorage.setItem('token', r.token); }
    e.target.reset();
  }, 'Password updated');
  $('#lall').onclick = act(async () => { await post('/auth/logout-all', {}); logout(); }, 'Logged out of all sessions');
}

const mdText = (s) => esc(s).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');

function copilotHtml() {
  const prompts = [
    'Give me an executive summary',
    'Suggest company targets and goals',
    'What actions should we take right now?',
    'What are our biggest bottlenecks?',
    'Analyze supplier spend and open POs',
  ];
  const msgs = state.chatHistory.length
    ? state.chatHistory.map((m) => `<div class="msg ${m.role === 'user' ? 'u' : 'a'}">${m.role === 'user' ? esc(m.text) : mdText(m.text)}</div>`).join('')
    : '<div class="msg a">Ask anything across production, goals, targets, bottlenecks, spend, quality, or shipments—or ask me what actions to take next.</div>';
  return `<button type="button" class="ai-fab" id="aifab">AI Copilot</button>
  <div class="ai-drawer ${state.chatOpen ? 'open' : ''}" id="aidraw">
    <div class="ai-head"><span>MES-Lite AI Copilot</span><button type="button" class="sec" id="aiclose" style="padding:2px 8px;font-size:12px">×</button></div>
    <div style="padding:10px 12px 0;display:flex;flex-wrap:wrap;gap:6px">
      ${prompts.map((p) => `<button type="button" class="sec" data-aiq="${esc(p)}" style="font-size:11.5px;padding:4px 8px">${esc(p)}</button>`).join('')}
    </div>
    <div style="padding:10px 12px">
      <div class="chatbox" id="aichat" style="height:260px">${msgs}</div>
      <form id="aicf" class="row"><input name="question" placeholder="Ask AI or request targets/actions…" required style="flex:1;min-width:140px"><button>Ask AI</button></form>
    </div>
  </div>`;
}

function wireCopilot() {
  const draw = $('#aidraw'), chat = $('#aichat'), form = $('#aicf');
  if (!draw) return;
  $('#aifab').onclick = () => { state.chatOpen = !state.chatOpen; draw.classList.toggle('open', state.chatOpen); chat.scrollTop = chat.scrollHeight; };
  $('#aiclose').onclick = () => { state.chatOpen = false; draw.classList.remove('open'); };
  const ask = async (q) => {
    state.chatOpen = true; draw.classList.add('open');
    chat.insertAdjacentHTML('beforeend', `<div class="msg u">${esc(q)}</div>`);
    const wait = document.createElement('div');
    wait.className = 'msg a muted'; wait.textContent = 'Analyzing live factory data…';
    chat.appendChild(wait); chat.scrollTop = chat.scrollHeight;
    try {
      const r = await post('/insights/chat', { question: q, history: state.chatHistory, lang: getLang() });
      const actBtns = (r.suggested_actions || []).slice(0, 2).map((a) => `<button type="button" class="sec" data-aiact="${esc(a.type)}" style="margin-top:6px;margin-right:6px;font-size:11.5px;padding:4px 8px">${esc(a.button)}</button>`).join('');
      const goalBtns = (r.suggested_goals || []).slice(0, 2).map((g) => `<button type="button" class="sec" data-aigoal='${esc(JSON.stringify(g))}' style="margin-top:6px;margin-right:6px;font-size:11.5px;padding:4px 8px">+ ${esc(g.title)}</button>`).join('');
      wait.className = 'msg a';
      const modeHint = r.mode === 'built_in_fallback'
        ? `<div class="muted" style="font-size:11px;margin-top:6px">Built-in analyst fallback${r.warning ? ` (${esc(r.warning)})` : ''}</div>`
        : (r.mode === 'gemini' || r.mode === 'openai'
          ? `<div class="muted" style="font-size:11px;margin-top:6px">Live AI (${esc(r.model || r.mode)})</div>`
          : '');
      wait.innerHTML = mdText(r.answer) + (actBtns || goalBtns ? `<div style="margin-top:4px">${actBtns}${goalBtns}</div>` : '') + modeHint;
      state.chatHistory.push({ role: 'user', text: q }, { role: 'assistant', text: r.answer });
      wait.querySelectorAll('[data-aiact]').forEach((b) => (b.onclick = act(async () => {
        const res = await post('/insights/act', { type: b.dataset.aiact });
        toast(res.summary); render();
      })));
      wait.querySelectorAll('[data-aigoal]').forEach((b) => (b.onclick = act(async () => {
        const g = JSON.parse(b.dataset.aigoal);
        await post('/insights/goals', g);
        toast('Goal adopted: ' + g.title); render();
      })));
    } catch (err) {
      wait.className = 'msg a neg'; wait.textContent = err.message;
    }
    chat.scrollTop = chat.scrollHeight;
  };
  draw.querySelectorAll('[data-aiq]').forEach((b) => (b.onclick = () => ask(b.dataset.aiq)));
  form.onsubmit = (e) => {
    e.preventDefault();
    const inp = $('[name=question]', form);
    const q = inp.value.trim();
    if (!q) return;
    inp.value = '';
    ask(q);
  };
}

async function viewOwnerDashboard(el) {
  const [d, a] = await Promise.all([get('/dashboard'), get('/insights')]);
  const k = a.kpis;
  const inr = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });

  el.innerHTML = `<div class="top"><h1>Dashboard</h1><a href="#/insights" class="badge" style="text-decoration:none;background:#e0ecff;color:#1849a9">Owner Insights &amp; Goals →</a></div>
  ${setupChecklistHtml(d.setup)}
  ${guideBanner('ownerDashboard')}
  <div class="grid">
    <div class="stat"><div class="n">${k.work_orders.released + k.work_orders.in_progress}</div><div class="l">Active work orders (${k.work_orders.in_progress} running · ${k.work_orders.planned} planned)</div></div>
    <div class="stat"><div class="n ${k.blocked_wos || k.overdue_wos ? 'neg' : ''}">${k.blocked_wos} / ${k.overdue_wos}</div><div class="l">Blocked / Overdue WOs</div></div>
    <div class="stat"><div class="n">${num(k.produced_30d)}</div><div class="l">Units produced (30d) · ${k.scrap_rate_30d ?? 0}% scrap</div></div>
    <div class="stat"><div class="n">${k.inspection_pass_rate_30d == null ? '–' : k.inspection_pass_rate_30d + '%'}</div><div class="l">Inspection pass rate (30d)</div></div>
    <div class="stat"><div class="n">${inr(k.po_spend_30d)}</div><div class="l">PO spend (30d)</div></div>
    <div class="stat"><div class="n">${inr(k.open_po_value)}</div><div class="l">Open PO value (${k.open_pos} open)</div></div>
    <div class="stat"><div class="n ${k.held_lots_count || k.open_ncrs ? 'neg' : ''}">${k.held_lots_count} / ${k.open_ncrs}</div><div class="l">Held lots / Open NCRs</div></div>
    <div class="stat"><div class="n">${k.draft_shipments}</div><div class="l">Draft shipments ready</div></div>
  </div>

  ${a.recommendations.length ? `<div class="card" style="margin-top:16px"><div class="top"><h2>Priority Alerts</h2><a href="#/insights">Take action in Owner Insights →</a></div>
    ${a.recommendations.map((r) => `<div style="margin-top:6px;font-size:13px">${badge(r.priority === 'high' ? 'critical' : r.priority === 'medium' ? 'major' : 'minor')} ${esc(r.text)} <a href="${r.link}">Open →</a></div>`).join('')}
  </div>` : ''}

  ${a.overdue_wos.length || a.blocked_wos.length ? `<div class="card" style="margin-top:16px"><h2>Work Order Exceptions</h2><div class="tablewrap"><table><tr><th>WO #</th><th>SKU</th><th>Issue</th><th></th></tr>
    ${a.overdue_wos.map((w) => `<tr><td><b>${esc(w.number)}</b></td><td>${esc(w.sku)}</td><td class="neg">Overdue (due ${esc(w.due_date)})</td><td><a href="#/wo/${w.id}">Open →</a></td></tr>`).join('')}
    ${a.blocked_wos.map((w) => `<tr><td><b>${esc(w.number)}</b></td><td>${esc(w.sku)}</td><td class="neg">Material shortage (${w.shortages.map((s) => `${s.sku}: -${num(s.short)}`).join(', ')})</td><td><a href="#/wo/${w.id}">Open →</a></td></tr>`).join('')}
  </table></div></div>` : ''}

  ${d.held_lots.length ? `<div class="card" style="margin-top:16px"><h2>Lots on quality hold</h2><div class="tablewrap"><table><tr><th>SKU</th><th>Lot</th><th class="right">Quantity held</th><th>Reason</th><th></th></tr>
    ${d.held_lots.map((l) => `<tr><td>${esc(l.sku)}</td><td>${esc(l.lot)}</td><td class="right neg">${num(l.balance)} ${esc(l.uom)}</td><td>${esc(l.hold_reason)}</td><td><a href="#/quality">Review →</a></td></tr>`).join('')}</table></div></div>` : ''}

  ${a.open_ncrs.length ? `<div class="card" style="margin-top:16px"><h2>Open NCRs</h2><div class="tablewrap"><table><tr><th>NCR #</th><th>Severity</th><th>SKU / WO</th><th>Title</th><th></th></tr>
    ${a.open_ncrs.map((n) => `<tr><td><b>${esc(n.number)}</b></td><td>${badge(n.severity)}</td><td>${esc(n.sku || n.wo_number || '—')}</td><td>${esc(n.title)}</td><td><a href="#/quality">Open →</a></td></tr>`).join('')}</table></div></div>` : ''}

  <div class="card" style="margin-top:16px"><h2>Low stock (at or below reorder point)</h2>
    ${d.low_stock.length ? `<div class="tablewrap"><table><tr><th>SKU</th><th>Name</th><th class="right">On hand</th><th class="right">Reorder point</th></tr>
      ${d.low_stock.map((i) => `<tr><td>${esc(i.sku)}</td><td>${esc(i.name)}</td><td class="right neg">${num(i.on_hand)} ${esc(i.uom)}</td><td class="right">${num(i.reorder_point)}</td></tr>`).join('')}</table></div>`
      : '<p class="muted">Nothing is low right now.</p>'}</div>`;
  wireSetupChecklist(el, () => viewOwnerDashboard(el));
}

async function viewInsights(el) {
  const a = await get('/insights');
  const inr = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const maxSpend = Math.max(1, ...a.suppliers.map((s) => s.total_spend || 0));
  const maxProd = Math.max(1, ...a.production_30d.map((p) => (p.produced || 0) + (p.scrap || 0)));

  el.innerHTML = `<div class="top"><h1>Owner Insights &amp; Data Analysis</h1><span class="badge">${a.ai_provider === 'built_in' ? 'Owner Analytics + Built-in AI' : esc(a.ai_provider.toUpperCase()) + ' AI Active'}</span></div>
  ${guideBanner('insights')}

  <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(min(340px,100%),1fr))">
    <div class="card"><h2>Recommended Business Actions</h2>
      ${a.suggested_actions.length ? a.suggested_actions.map((actItem) => `<div class="top" style="padding:8px 0;border-bottom:1px solid var(--line)">
        <div style="flex:1"><b>${esc(actItem.title)}</b><div class="muted" style="font-size:12.5px">${esc(actItem.detail)}</div></div>
        <button type="button" data-exec="${esc(actItem.type)}">${esc(actItem.button)}</button></div>`).join('')
        : '<p class="pos">Operations look clear—no automated actions needed right now.</p>'}
    </div>

    <div class="card"><h2>Company Goals &amp; Targets</h2>
      ${a.goals.length ? a.goals.map((g) => `<div style="margin-bottom:10px">
        <div class="top"><span><b>${esc(g.title)}</b> ${badge(g.status)}</span>
          <span class="muted">${num(g.actual_value)} / ${num(g.target_value)} ${esc(g.unit)} <button type="button" class="danger" data-delgoal="${g.id}" style="padding:1px 6px;font-size:11px;margin-left:6px">×</button></span></div>
        <div class="barbg"><div class="barfg" style="width:${g.progress_pct}%;background:${g.status === 'achieved' ? 'var(--ok)' : (g.status === 'at_risk' ? 'var(--bad)' : 'var(--brand)')}"></div></div>
      </div>`).join('') : '<p class="muted">No targets set yet. Adopt an AI suggestion below or set a custom target.</p>'}
      <form id="gf" class="row" style="margin-top:10px">
        <label>Metric<select name="metric">
          <option value="produced_30d">30d Output (units)</option>
          <option value="max_scrap_rate">Max Scrap Rate (%)</option>
          <option value="min_pass_rate">Min Pass Rate (%)</option>
          <option value="max_overdue_wos">Max Overdue WOs</option>
          <option value="max_po_spend_30d">30d PO Budget (₹)</option>
        </select></label>
        <label>Target<input name="target_value" type="number" min="0" step="any" required style="width:95px;min-width:80px"></label>
        <button class="sec">Set Target</button>
      </form>
      ${a.suggested_goals.length ? `<div style="margin-top:12px;border-top:1px solid var(--line);padding-top:10px"><div class="muted" style="font-size:12px;margin-bottom:6px"><b>AI Suggested Targets</b></div>
        ${a.suggested_goals.slice(0, 3).map((sg) => `<div class="top" style="margin-bottom:6px;font-size:12.5px"><div><b>${esc(sg.title)}</b><div class="muted">${esc(sg.rationale)}</div></div>
          <button type="button" class="sec" data-adopt='${esc(JSON.stringify(sg))}' style="padding:4px 9px;font-size:12px">Adopt Target</button></div>`).join('')}
      </div>` : ''}
    </div>
  </div>

  ${a.shortage_totals.length ? `<div class="card"><h2>Material Shortages Across Open WOs</h2><div class="tablewrap"><table><tr><th>SKU</th><th>Component</th><th class="right">Shortage</th><th class="right">Available</th><th class="right">On Hold</th></tr>
    ${a.shortage_totals.map((s) => `<tr><td><b>${esc(s.sku)}</b></td><td>${esc(s.name)}</td><td class="right neg">${num(s.total_short)} ${esc(s.uom)}</td><td class="right">${num(s.available)} ${esc(s.uom)}</td><td class="right ${s.held > 0 ? 'neg' : 'muted'}">${num(s.held)} ${esc(s.uom)}</td></tr>`).join('')}
  </table></div></div>` : ''}

  <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(min(420px,100%),1fr))">
    <div class="card"><h2>Production &amp; scrap by SKU (30d)</h2>
      ${a.production_30d.length ? `<div class="tablewrap"><table><tr><th>SKU</th><th class="right">Good</th><th class="right">Scrap</th><th class="right">Scrap %</th></tr>
        ${a.production_30d.map((p) => `<tr><td><b>${esc(p.sku)}</b><div class="barbg"><div class="barfg" style="width:${Math.round(100 * (p.produced + p.scrap) / maxProd)}%"></div></div></td>
          <td class="right">${num(p.produced)}</td><td class="right ${p.scrap > 0 ? 'neg' : ''}">${num(p.scrap)}</td><td class="right">${p.scrap_rate}%</td></tr>`).join('')}</table></div>` : '<p class="muted">No production recorded in the last 30 days.</p>'}</div>
    <div class="card"><h2>Supplier spend &amp; pending POs</h2>
      ${a.suppliers.length ? `<div class="tablewrap"><table><tr><th>Supplier</th><th class="right">POs</th><th class="right">Total spend</th><th class="right">Pending</th></tr>
        ${a.suppliers.map((s) => `<tr><td><b>${esc(s.name)}</b><div class="barbg"><div class="barfg" style="width:${Math.round(100 * s.total_spend / maxSpend)}%"></div></div></td>
          <td class="right">${s.po_count}</td><td class="right">${inr(s.total_spend)}</td><td class="right">${inr(s.pending_value)}</td></tr>`).join('')}</table></div>` : '<p class="muted">No suppliers yet.</p>'}</div>
    <div class="card"><h2>Quality inspections by SKU (30d)</h2>
      ${a.quality_30d.length ? `<div class="tablewrap"><table><tr><th>SKU</th><th class="right">Pass</th><th class="right">Fail</th><th class="right">Pass rate</th></tr>
        ${a.quality_30d.map((q) => `<tr><td>${esc(q.sku)}</td><td class="right pos">${q.pass_count}</td><td class="right ${q.fail_count ? 'neg' : ''}">${q.fail_count}</td><td class="right">${q.pass_rate == null ? '–' : q.pass_rate + '%'}</td></tr>`).join('')}</table></div>` : '<p class="muted">No inspections in the last 30 days.</p>'}</div>
    <div class="card"><h2>Customer fulfillment</h2>
      ${a.customers.length ? `<div class="tablewrap"><table><tr><th>Customer</th><th class="right">Shipments</th><th class="right">Units shipped</th><th class="right">Drafts</th></tr>
        ${a.customers.map((c) => `<tr><td>${esc(c.name)}</td><td class="right">${c.shipment_count}</td><td class="right">${num(c.shipped_units)}</td><td class="right">${c.draft_shipments}</td></tr>`).join('')}</table></div>` : '<p class="muted">No customers yet.</p>'}</div>
  </div>`;

  el.querySelectorAll('[data-exec]').forEach((b) => (b.onclick = act(async () => {
    const r = await post('/insights/act', { type: b.dataset.exec });
    toast(r.summary); viewInsights(el);
  })));
  el.querySelectorAll('[data-adopt]').forEach((b) => (b.onclick = act(async () => {
    await post('/insights/goals', JSON.parse(b.dataset.adopt));
    viewInsights(el);
  }, 'Target adopted')));
  el.querySelectorAll('[data-delgoal]').forEach((b) => (b.onclick = act(async () => {
    await api('DELETE', '/insights/goals/' + b.dataset.delgoal);
    viewInsights(el);
  }, 'Target removed')));
  $('#gf', el).onsubmit = act(async (e) => {
    await post('/insights/goals', formData(e.target));
    viewInsights(el);
  }, 'Target saved');
}

render();
