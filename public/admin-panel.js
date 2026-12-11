/* SUMO X DRACO AI — session persistence + admin login tab + admin panel (dashboard) */
(function () {
  'use strict';
  var SS = window.sessionStorage, LS = window.localStorage;
  var TOK = 'ra_session_token', DAT = 'ra_session_data';

  /* ---------- 1. keep the user logged in (PWA friendly) ---------- */
  try {
    if (!SS.getItem(TOK) && LS.getItem('sx_tok')) {
      var d0 = JSON.parse(LS.getItem('sx_dat') || 'null');
      if (d0 && d0.expiresAt && Date.parse(d0.expiresAt) > Date.now()) { SS.setItem(TOK, LS.getItem('sx_tok')); SS.setItem(DAT, JSON.stringify(d0)); }
      else { LS.removeItem('sx_tok'); LS.removeItem('sx_dat'); }
    }
  } catch (e) {}
  var _set = Storage.prototype.setItem, _rem = Storage.prototype.removeItem;
  Storage.prototype.setItem = function (k, v) { _set.call(this, k, v); try { if (this === SS) { if (k === TOK) LS.setItem('sx_tok', v); if (k === DAT) LS.setItem('sx_dat', v); } } catch (e) {} };
  Storage.prototype.removeItem = function (k) { _rem.call(this, k); try { if (this === SS && k === TOK) { LS.removeItem('sx_tok'); LS.removeItem('sx_dat'); } } catch (e) {} };
  window.sxDevice = function () { var d = LS.getItem('sx_device'); if (!d) { d = Date.now().toString(36) + Math.random().toString(36).slice(2, 10); LS.setItem('sx_device', d); } return d; };
  function token() { return SS.getItem(TOK) || ''; }
  function sessionData() { try { return JSON.parse(SS.getItem(DAT) || 'null'); } catch (e) { return null; } }
  function isAdmin() { var s = sessionData(); return !!(token() && s && s.role === 'ADMIN'); }
  function forceLogout() { try { SS.removeItem(TOK); SS.removeItem(DAT); LS.removeItem('sx_tok'); LS.removeItem('sx_dat'); } catch (e) {} if (!window.__sxReloading) { window.__sxReloading = true; location.reload(); } }
  /* any 401 from a protected endpoint = session is no longer valid on the server */
  var _fetch = window.fetch;
  window.fetch = function (input, init) {
    return _fetch.apply(this, arguments).then(function (r) {
      try { var u = typeof input === 'string' ? input : (input && input.url) || ''; if (r.status === 401 && u.indexOf('/api/') >= 0 && !/\/api\/(auth\/|admin\/login)/.test(u) && token()) forceLogout(); } catch (e) {}
      return r;
    });
  };

  /* ---------- helpers ---------- */
  function h(tag, props) {
    var e = document.createElement(tag); props = props || {};
    Object.keys(props).forEach(function (k) {
      if (k === 'class') e.className = props[k]; else if (k === 'text') e.textContent = props[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), props[k]); else if (k === 'style') e.style.cssText = props[k]; else e.setAttribute(k, props[k]);
    });
    (function add(list) { list.forEach(function (c) { if (c == null || c === false) return; if (Array.isArray(c)) return add(c); e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); }); })(Array.prototype.slice.call(arguments, 2));
    return e;
  }
  function adminApi(op, body) {
    return _fetch('/api/admin/' + op, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().catch(function () { return { error: 'Server not responding' }; }).then(function (j) { if (r.status === 401) forceLogout(); if (!r.ok || j.error) throw new Error(j.error || ('Error ' + r.status)); return j; }); });
  }
  function copyText(t) {
    function fb() { var a = document.createElement('textarea'); a.value = t; a.style.cssText = 'position:fixed;left:-9999px;opacity:0'; document.body.appendChild(a); a.select(); try { document.execCommand('copy'); } catch (e) {} a.remove(); return Promise.resolve(); }
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t).catch(fb); return fb();
  }
  var toastEl;
  function toast(msg, bad) {
    if (toastEl) toastEl.remove(); toastEl = h('div', { class: 'sxa-toast' + (bad ? ' bad' : ''), text: msg }); document.body.appendChild(toastEl);
    setTimeout(function () { if (toastEl) toastEl.remove(); }, 2600);
  }
  function fmtDate(ms) { return ms ? new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—'; }
  function fmtAgo(ms) { if (!ms) return 'never'; var s = Math.floor((Date.now() - ms) / 1000); if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + ' min ago'; if (s < 86400) return Math.floor(s / 3600) + ' h ago'; return Math.floor(s / 86400) + ' d ago'; }

  /* ---------- styles ---------- */
  var css = '' +
  '.sxa-root{position:fixed;inset:0;z-index:100000;overflow-y:auto;-webkit-overflow-scrolling:touch;background:radial-gradient(circle at 50% -10%,#611ab1 0%,#3a1b5d 45%,#30164d 100%);color:#f4f4f5;font-family:"Plus Jakarta Sans",system-ui,sans-serif;padding:max(14px,env(safe-area-inset-top)) 14px 40px}' +
  '.sxa-wrap{max-width:560px;margin:0 auto}' +
  '.sxa-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px}' +
  '.sxa-title{font-family:"Barlow Condensed",system-ui,sans-serif;font-weight:800;font-size:26px;letter-spacing:.06em;line-height:1}.sxa-title span{color:#9a56e8}' +
  '.sxa-sub{font-size:11px;color:#a1a1aa;letter-spacing:.14em;text-transform:uppercase;margin-top:3px}' +
  '.sxa-x{width:42px;height:42px;border-radius:14px;border:1px solid #9a56e866;background:#9a56e822;color:#e4cffc;font-size:20px;cursor:pointer}' +
  '.sxa-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:14px}' +
  '.sxa-stat{border:1px solid #ffffff14;background:#2a144366;border-radius:14px;padding:10px 6px;text-align:center}.sxa-stat b{display:block;font-size:20px;font-family:"JetBrains Mono",monospace}.sxa-stat i{font-style:normal;font-size:9px;letter-spacing:.1em;color:#a1a1aa;text-transform:uppercase}' +
  '.sxa-tabs{display:flex;gap:6px;background:#2a144366;border:1px solid #ffffff14;border-radius:16px;padding:5px;margin-bottom:14px}' +
  '.sxa-tab{flex:1;height:42px;border-radius:12px;border:0;background:transparent;color:#a1a1aa;font-weight:800;font-size:12px;letter-spacing:.1em;cursor:pointer}.sxa-tab.on{background:linear-gradient(180deg,#8138d5,#7932ca);color:#fff;box-shadow:0 0 18px #8138d555}' +
  '.sxa-card{border:1px solid #9a56e833;background:linear-gradient(180deg,#ffffff0d,#ffffff04);border-radius:20px;padding:16px;margin-bottom:12px;box-shadow:0 10px 30px #2a144366}' +
  '.sxa-lbl{display:block;font-size:11px;font-weight:700;letter-spacing:.08em;color:#d3b3f8;text-transform:uppercase;margin:12px 0 6px}.sxa-lbl small{display:block;font-weight:500;letter-spacing:0;text-transform:none;color:#a1a1aa;font-size:11px;margin-top:1px}' +
  '.sxa-in{width:100%;height:48px;border-radius:14px;border:1px solid #ffffff2a;background:#2a1443aa;color:#fff;padding:0 14px;font-size:16px;box-sizing:border-box;outline:none}.sxa-in:focus{border-color:#9a56e8;box-shadow:0 0 0 3px #9a56e822}' +
  '.sxa-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}.sxa-chip{padding:7px 12px;border-radius:999px;border:1px solid #ffffff22;background:#ffffff0a;color:#e4e4e7;font-size:12px;font-weight:700;cursor:pointer}.sxa-chip.on{border-color:#9a56e8;background:#9a56e833;color:#fff}' +
  '.sxa-btn{width:100%;min-height:50px;border-radius:15px;border:1px solid #d3b3f877;background:linear-gradient(180deg,#7e2fd9,#7932ca);color:#fff;font-weight:800;font-size:14px;letter-spacing:.1em;cursor:pointer;margin-top:14px;box-shadow:0 6px 0 #4f2580,0 12px 26px #8138d544}.sxa-btn:active{transform:translateY(3px);box-shadow:0 3px 0 #4f2580}.sxa-btn:disabled{opacity:.6}' +
  '.sxa-btn.dark{background:linear-gradient(180deg,#27272a,#3d1c62);border-color:#ffffff22;box-shadow:0 4px 0 #2a1443}' +
  '.sxa-mini{height:36px;padding:0 12px;border-radius:11px;border:1px solid #ffffff2a;background:#ffffff0d;color:#f4f4f5;font-size:11px;font-weight:800;letter-spacing:.06em;cursor:pointer}.sxa-mini.red{border-color:#9a56e877;background:#9a56e833;color:#e4cffc}.sxa-mini.warn{border-color:#f59e0b77;background:#f59e0b22;color:#fde68a}.sxa-mini.ok{border-color:#10b98177;background:#10b98122;color:#a7f3d0}' +
  '.sxa-key{font-family:"JetBrains Mono",monospace;font-size:20px;font-weight:700;letter-spacing:.06em;text-align:center;padding:16px 8px;border-radius:16px;border:1px dashed #b681f2aa;background:#2a1443aa;color:#fde68a;user-select:all;word-break:break-all}' +
  '.sxa-row{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.sxa-row>*{flex:1 1 auto}' +
  '.sxa-badge{display:inline-block;padding:3px 9px;border-radius:999px;font-size:10px;font-weight:800;letter-spacing:.1em}.sxa-badge.DELETED{background:#71717a44;color:#d4d4d8}.sxa-badge.ACTIVE{background:#10b98133;color:#6ee7b7}.sxa-badge.UNUSED{background:#38bdf833;color:#7dd3fc}.sxa-badge.BLOCKED{background:#9a56e844;color:#d3b3f8}.sxa-badge.EXPIRED{background:#71717a44;color:#d4d4d8}' +
  '.sxa-meta{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:10px;font-size:12px;color:#d4d4d8}.sxa-meta div{background:#2a144366;border:1px solid #ffffff10;border-radius:12px;padding:8px 10px}.sxa-meta small{display:block;color:#a1a1aa;font-size:10px;letter-spacing:.08em;text-transform:uppercase}' +
  '.sxa-bar{height:6px;border-radius:99px;background:#ffffff14;overflow:hidden;margin-top:6px}.sxa-bar i{display:block;height:100%;background:linear-gradient(90deg,#9a56e8,#f59e0b)}' +
  '.sxa-name{font-weight:800;font-size:16px}.sxa-empty{text-align:center;color:#a1a1aa;padding:26px 10px;font-size:13px}' +
  '.sxa-toast{position:fixed;left:50%;bottom:calc(env(safe-area-inset-bottom) + 26px);transform:translateX(-50%);z-index:100001;background:#45206f;color:#a7f3d0;border:1px solid #10b981aa;padding:11px 18px;border-radius:14px;font-weight:700;font-size:13px;box-shadow:0 10px 30px #000a}.sxa-toast.bad{background:#4e257e;color:#e4cffc;border-color:#9a56e8aa}' +
  '.sxa-fab{position:fixed;right:12px;bottom:calc(env(safe-area-inset-bottom) + 92px);z-index:9999;height:46px;padding:0 16px;border-radius:15px;border:1px solid #d3b3f877;background:linear-gradient(180deg,#7e2fd9,#7932ca);color:#fff;font-weight:800;font-size:12px;letter-spacing:.1em;cursor:pointer;box-shadow:0 5px 0 #4f2580,0 10px 24px #8138d555}' +
  '.sxa-dash{border:1px solid #9a56e877;background:linear-gradient(135deg,#7932ca99,#391a5b);border-radius:22px;padding:16px;margin-bottom:16px;display:flex;align-items:center;justify-content:space-between;gap:12px;box-shadow:0 0 28px #8138d533}.sxa-dash b{font-family:"Barlow Condensed",sans-serif;font-size:20px;letter-spacing:.06em;display:block}.sxa-dash span{font-size:11px;color:#d3b3f8}.sxa-dash button{flex-shrink:0;height:44px;padding:0 16px;border-radius:13px;border:1px solid #d3b3f877;background:linear-gradient(180deg,#7e2fd9,#7932ca);color:#fff;font-weight:800;font-size:12px;letter-spacing:.08em;cursor:pointer}' +
  '.sxl-tabs{display:flex;gap:6px;background:#2a144377;border:1px solid #9a56e833;border-radius:16px;padding:5px}.sxl-tab{flex:1;height:42px;border-radius:12px;border:0;background:transparent;color:#a1a1aa;font-weight:800;font-size:12px;letter-spacing:.08em;cursor:pointer}.sxl-tab.on{background:linear-gradient(180deg,#8138d5,#7932ca);color:#fff}' +
  '.sxl-admin label{display:block;font-size:12px;font-weight:600;color:#d4d4d8;margin-bottom:8px}.sxl-pw{position:relative}.sxl-pw input{width:100%;height:48px;border-radius:12px;border:1px solid #9a56e859;background:#391a5bd9;color:#fff;padding:0 46px 0 14px;font-size:16px;box-sizing:border-box;outline:none}.sxl-pw input:focus{border-color:#9a56e8;box-shadow:0 0 0 3px #9a56e833}.sxl-pw button{position:absolute;right:6px;top:6px;width:36px;height:36px;border-radius:10px;border:0;background:transparent;color:#a1a1aa;font-size:16px;cursor:pointer}' +
  '.sxl-go{width:100%;height:48px;margin-top:14px;border-radius:12px;border:1px solid #d3b3f877;background:linear-gradient(180deg,#7e2fd9,#7932ca);color:#fff;font-weight:800;font-size:14px;letter-spacing:.1em;cursor:pointer;box-shadow:0 5px 0 #4f2580}.sxl-go:disabled{opacity:.65}.sxl-err{min-height:18px;margin-top:10px;font-size:12px;color:#d3b2f9;text-align:center}';
  document.head.appendChild(h('style', { text: css }));

  /* ---------- 2. admin login tab on the login page ---------- */
  function mountLogin() {
    var input = document.getElementById('ra-access-key-input'); if (!input) return;
    var form = input.closest('form'); if (!form || document.getElementById('sxl-tabs')) return;
    var card = form.parentElement;
    var admin = h('div', { id: 'sxl-admin', class: 'sxl-admin', style: 'display:none' });
    var pw = h('input', { type: 'password', placeholder: 'Enter admin password', autocomplete: 'current-password', autocapitalize: 'off', spellcheck: 'false', id: 'sx-admin-pw' });
    var eye = h('button', { type: 'button', 'aria-label': 'Show password', text: '👁', onclick: function () { pw.type = pw.type === 'password' ? 'text' : 'password'; } });
    var err = h('div', { class: 'sxl-err' });
    var go = h('button', { type: 'button', class: 'sxl-go', text: '🛡 LOGIN AS ADMIN' });
    function doLogin() {
      var v = pw.value; if (!v.trim()) { err.textContent = 'Please enter the admin password.'; return; }
      go.disabled = true; go.textContent = 'VERIFYING...'; err.textContent = '';
      _fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: v }) })
        .then(function (r) { return r.json().then(function (j) { if (!r.ok || j.error) throw new Error(j.error || 'Login failed'); return j; }); })
        .then(function (j) { SS.setItem(TOK, j.token); SS.setItem(DAT, JSON.stringify(j.session)); location.reload(); })
        .catch(function (e) { err.textContent = (e && e.message === 'Failed to fetch') ? 'Server not reachable. Is it running?' : e.message; go.disabled = false; go.textContent = '🛡 LOGIN AS ADMIN'; });
    }
    go.addEventListener('click', doLogin); pw.addEventListener('keydown', function (e) { if (e.key === 'Enter') doLogin(); });
    admin.append(h('label', { for: 'sx-admin-pw', text: 'Admin Password' }), h('div', { class: 'sxl-pw' }, pw, eye), go, err);
    var tKey = h('button', { type: 'button', class: 'sxl-tab on', text: '🔑 LICENSE KEY' }), tAdm = h('button', { type: 'button', class: 'sxl-tab', text: '🛡 ADMIN LOGIN' });
    function show(a) { tKey.classList.toggle('on', !a); tAdm.classList.toggle('on', a); form.style.display = a ? 'none' : ''; admin.style.display = a ? '' : 'none'; if (a) setTimeout(function () { pw.focus(); }, 50); }
    tKey.onclick = function () { show(false); }; tAdm.onclick = function () { show(true); };
    var tabs = h('div', { id: 'sxl-tabs', class: 'sxl-tabs' }, tKey, tAdm);
    card.insertBefore(tabs, card.firstChild.nextSibling || form); card.appendChild(admin);
    if (location.hash === '#admin') show(true);
  }

  /* ---------- 3. admin panel ---------- */
  var root = null, state = { tab: 'create', keys: [], stats: null, filter: 'ALL', q: '', created: null, form: { name: '', days: 30, devices: 1, signals: 100 } };
  function closePanel() { if (root) { root.remove(); root = null; } }
  function chips(opts, current, onPick, suffix) { var w = h('div', { class: 'sxa-chips' }); opts.forEach(function (o) { w.appendChild(h('button', { type: 'button', class: 'sxa-chip' + (String(o) === String(current()) ? ' on' : ''), text: o + (suffix || ''), onclick: function () { onPick(o); render(); } })); }); return w; }
  function load(silent) {
    return adminApi('list').then(function (j) { state.keys = j.keys; state.stats = j.stats; if (root) render(); }).catch(function (e) { if (!silent) toast(e.message, true); });
  }
  function act(op, id, extra, okMsg) {
    return adminApi(op, Object.assign({ id: id }, extra || {})).then(function (j) { state.keys = j.keys; state.stats = j.stats; render(); if (okMsg) toast(okMsg); }).catch(function (e) { toast(e.message, true); });
  }
  function shareText(k) { return 'SUMO X DRACO AI\nLicense Key: ' + k.key + '\nUser: ' + k.name + '\nValidity: ' + k.days + ' days (starts on first login)\nDevices: ' + k.maxDevices + '\nSignals: ' + k.signalLimit; }
  function createView() {
    var f = state.form, box = h('div');
    var name = h('input', { class: 'sxa-in', placeholder: 'e.g. Rahim', value: f.name, maxlength: '40', oninput: function () { f.name = name.value; } });
    var days = h('input', { class: 'sxa-in', type: 'number', inputmode: 'numeric', min: '1', max: '3650', value: f.days, oninput: function () { f.days = days.value; } });
    var dev = h('input', { class: 'sxa-in', type: 'number', inputmode: 'numeric', min: '1', max: '100', value: f.devices, oninput: function () { f.devices = dev.value; } });
    var sig = h('input', { class: 'sxa-in', type: 'number', inputmode: 'numeric', min: '1', max: '1000000', value: f.signals, oninput: function () { f.signals = sig.value; } });
    var go = h('button', { type: 'button', class: 'sxa-btn', text: '⚡ GENERATE LICENSE KEY' });
    go.onclick = function () {
      go.disabled = true; go.textContent = 'GENERATING...';
      adminApi('create', { name: f.name || 'User', days: f.days, devices: f.devices, signals: f.signals }).then(function (j) { state.keys = j.keys; state.stats = j.stats; state.created = j.created; f.name = ''; render(); toast('License key created'); })
        .catch(function (e) { toast(e.message, true); go.disabled = false; go.textContent = '⚡ GENERATE LICENSE KEY'; });
    };
    function setC(prop) { return function (v) { f[prop] = v; }; }
    box.append(h('div', { class: 'sxa-card' },
      h('label', { class: 'sxa-lbl' }, 'User Name', h('small', { text: 'ইউজারের নাম' })), name,
      h('label', { class: 'sxa-lbl' }, 'Validity (days)', h('small', { text: 'কতদিন ব্যবহার করতে পারবে — প্রথম লগইন থেকে গণনা শুরু' })), days, chips([7, 30, 90, 180, 365], function () { return f.days; }, setC('days'), 'd'),
      h('label', { class: 'sxa-lbl' }, 'Device Limit', h('small', { text: 'কয়টি ডিভাইসে একসাথে কাজ করবে' })), dev, chips([1, 2, 3, 5], function () { return f.devices; }, setC('devices')),
      h('label', { class: 'sxa-lbl' }, 'Signal Limit', h('small', { text: 'এই কী দিয়ে মোট কতগুলো সিগন্যাল নেওয়া যাবে' })), sig, chips([50, 100, 500, 1000, 5000], function () { return f.signals; }, setC('signals')), go));
    if (state.created) {
      var k = state.created;
      box.append(h('div', { class: 'sxa-card', style: 'border-color:#10b98199' },
        h('div', { class: 'sxa-sub', style: 'color:#6ee7b7;margin:0 0 8px', text: '✔ New license key · ' + k.name }), h('div', { class: 'sxa-key', text: k.key }),
        h('div', { class: 'sxa-meta' }, h('div', null, h('small', { text: 'Validity' }), k.days + ' days'), h('div', null, h('small', { text: 'Devices' }), String(k.maxDevices)), h('div', null, h('small', { text: 'Signals' }), String(k.signalLimit)), h('div', null, h('small', { text: 'Starts' }), 'On first login')),
        h('div', { class: 'sxa-row' }, h('button', { class: 'sxa-mini ok', text: 'COPY KEY', onclick: function () { copyText(k.key).then(function () { toast('Key copied'); }); } }), h('button', { class: 'sxa-mini', text: 'COPY DETAILS', onclick: function () { copyText(shareText(k)).then(function () { toast('Details copied'); }); } }))));
    }
    return box;
  }
  function keysView() {
    var box = h('div'); var q = h('input', { class: 'sxa-in', placeholder: 'Search name or key...', value: state.q, oninput: function () { state.q = q.value; drawList(); } });
    var fl = h('div', { class: 'sxa-chips', style: 'margin:10px 0 12px' }); ['ALL', 'ACTIVE', 'UNUSED', 'EXPIRED', 'REVOKED', 'DELETED'].forEach(function (s) { fl.appendChild(h('button', { class: 'sxa-chip' + (state.filter === s ? ' on' : ''), text: s, onclick: function () { state.filter = s; render(); } })); });
    var list = h('div'); box.append(q, fl, list);
    function drawList() {
      list.replaceChildren(); var term = state.q.trim().toLowerCase();
      var arr = state.keys.filter(function (k) { return ((state.filter === 'ALL' && k.status !== 'DELETED') || k.status === state.filter || (state.filter === 'REVOKED' && k.status === 'BLOCKED')) && (!term || (k.name + ' ' + k.key).toLowerCase().indexOf(term) >= 0); });
      if (!arr.length) { list.appendChild(h('div', { class: 'sxa-empty', text: state.keys.length ? 'No keys match this filter.' : 'No license keys yet. Create the first one in the CREATE tab.' })); return; }
      arr.forEach(function (k) {
        var pct = Math.min(100, Math.round((k.used / k.signalLimit) * 100)); var del = h('button', { class: 'sxa-mini red', text: 'DELETE' }); var armed = false;
        del.onclick = function () { if (!armed) { armed = true; del.textContent = 'CONFIRM?'; setTimeout(function () { armed = false; del.textContent = k.status === 'DELETED' ? 'PURGE FOREVER' : 'DELETE'; }, 3000); } else act(k.status === 'DELETED' ? 'purge' : 'delete', k.id, null, k.status === 'DELETED' ? 'Key removed forever' : 'Key moved to DELETED (can be restored)'); };
        if (k.status === 'DELETED') del.textContent = 'PURGE FOREVER';
        var btns = [h('button', { class: 'sxa-mini ok', text: 'COPY', onclick: function () { copyText(shareText(k)).then(function () { toast('Details copied'); }); } })];
        if (k.status === 'DELETED') btns.push(h('button', { class: 'sxa-mini ok', text: 'RESTORE', onclick: function () { act('restore', k.id, null, 'Key restored'); } }));
        else {
          btns.push(h('button', { class: 'sxa-mini warn', text: k.blocked ? 'RESTORE' : 'REVOKE', onclick: function () { act('block', k.id, null, k.blocked ? 'Key restored' : 'Key revoked'); } }));
          btns.push(h('button', { class: 'sxa-mini', text: 'RESET DEVICES', onclick: function () { act('reset-devices', k.id, null, 'Devices reset'); } }));
          btns.push(h('button', { class: 'sxa-mini', text: 'RESET USAGE', onclick: function () { act('reset', k.id, null, 'Usage & devices reset'); } }));
          btns.push(h('button', { class: 'sxa-mini', text: '+30 DAYS', onclick: function () { act('extend', k.id, { days: 30 }, '30 days added'); } }));
        }
        btns.push(del);
        list.appendChild(h('div', { class: 'sxa-card' },
          h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px' }, h('div', { class: 'sxa-name', text: k.name }), h('span', { class: 'sxa-badge ' + k.status, text: k.status === 'BLOCKED' ? 'REVOKED' : k.status })),
          h('div', { class: 'sxa-key', style: 'font-size:16px;padding:10px 6px;margin-top:10px;cursor:pointer', text: k.key, onclick: function () { copyText(k.key).then(function () { toast('Key copied'); }); } }),
          h('div', { class: 'sxa-meta' },
            h('div', null, h('small', { text: 'Validity' }), k.expires ? (k.remainingDays + ' days left · ' + fmtDate(k.expires)) : (k.days + ' days · starts on 1st login')),
            h('div', null, h('small', { text: 'Devices' }), k.devices.length + ' / ' + k.maxDevices),
            h('div', null, h('small', { text: 'Signals used' }), k.used + ' / ' + k.signalLimit, h('div', { class: 'sxa-bar' }, h('i', { style: 'width:' + pct + '%' }))),
            h('div', null, h('small', { text: 'Last login' }), fmtAgo(k.lastLogin))),
          h('div', { class: 'sxa-row' }, ...btns)));
      });
    }
    drawList(); return box;
  }
  function serverView() {
    var box = h('div'), card = h('div', { class: 'sxa-card' }, h('div', { class: 'sxa-sub', text: 'Loading server status...' })); box.append(card);
    _fetch('/api/market/status', { headers: { Authorization: 'Bearer ' + token() } }).then(function (r) { return r.json(); }).then(function (s) {
      card.replaceChildren(h('div', { class: 'sxa-name', text: 'Live data & AI' }),
        h('div', { class: 'sxa-meta' }, h('div', null, h('small', { text: 'Market feed' }), s.status || '—'), h('div', null, h('small', { text: 'Primary' }), s.primarySource || '—'), h('div', null, h('small', { text: 'Twelve Data key' }), s.keys && s.keys.key1 && s.keys.key1.configured ? 'SET' : 'not set (optional)'),
          h('div', null, h('small', { text: 'Gemini / OpenAI' }), (s.ai && s.ai.gemini ? 'Gemini ✔ ' : 'Gemini – ') + (s.ai && s.ai.openai ? 'OpenAI ✔' : 'OpenAI –'))),
        h('p', { style: 'font-size:12px;color:#a1a1aa;line-height:1.6;margin-top:12px', text: 'Forex, Gold and Crypto data works without any key (Yahoo Finance + Binance/Kraken/Coinbase fallback). Optional server variables: TWELVE_DATA_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, ADMIN_PASSWORD, DB_FILE.' }));
    }).catch(function () { card.replaceChildren(h('div', { class: 'sxa-empty', text: 'Could not read server status.' })); });
    box.append(h('button', { class: 'sxa-btn dark', text: '⎋ ADMIN LOGOUT', onclick: function () { forceLogout(); } }));
    return box;
  }
  function render() {
    if (!root) return; var s = state.stats || {}; var scroll = root.scrollTop; root.replaceChildren();
    var wrap = h('div', { class: 'sxa-wrap' });
    wrap.append(h('div', { class: 'sxa-head' }, h('div', null, h('div', { class: 'sxa-title' }, 'ADMIN ', h('span', { text: 'PANEL' })), h('div', { class: 'sxa-sub', text: 'License key manager' })), h('button', { class: 'sxa-x', 'aria-label': 'Close', text: '✕', onclick: closePanel })));
    wrap.append(h('div', { class: 'sxa-stats' }, [['totalKeys', 'Keys'], ['activeKeys', 'Active'], ['unusedKeys', 'Unused'], ['totalSignals', 'Signals']].map(function (p) { return h('div', { class: 'sxa-stat' }, h('b', { text: String(s[p[0]] == null ? '–' : s[p[0]]) }), h('i', { text: p[1] })); })));
    var tabs = h('div', { class: 'sxa-tabs' }); [['create', '+ CREATE'], ['keys', 'ALL KEYS'], ['server', 'SERVER']].forEach(function (t) { tabs.appendChild(h('button', { class: 'sxa-tab' + (state.tab === t[0] ? ' on' : ''), text: t[1], onclick: function () { state.tab = t[0]; render(); } })); });
    wrap.append(tabs, state.tab === 'create' ? createView() : state.tab === 'keys' ? keysView() : serverView());
    wrap.append(h('button', { class: 'sxa-btn dark', text: '← BACK TO DASHBOARD', onclick: closePanel }));
    root.append(wrap); root.scrollTop = scroll;
  }
  function openPanel() { if (root) return; root = h('div', { class: 'sxa-root', id: 'sxa-root' }); document.body.appendChild(root); render(); load(); }

  /* ---------- 4. dashboard card + floating button ---------- */
  function mountAdmin() {
    var inLogin = !!document.getElementById('ra-access-key-input'); var fab = document.getElementById('sx-fab'); var dash = document.getElementById('sx-dash');
    if (!isAdmin() || inLogin) { if (fab) fab.remove(); if (dash) dash.remove(); return; }
    if (!fab) { fab = h('button', { id: 'sx-fab', class: 'sxa-fab', text: '🛡 ADMIN', onclick: openPanel }); document.body.appendChild(fab); }
    var hero = Array.prototype.find.call(document.querySelectorAll('h2'), function (e) { return /REAL MARKET SIGNAL GENERATOR/.test(e.textContent); });
    var rootDash = hero && hero.closest('section') && hero.closest('section').parentElement && hero.closest('section').parentElement.parentElement;
    if (rootDash && !dash) { dash = h('div', { id: 'sx-dash', class: 'sxa-dash' }, h('div', null, h('b', { text: '🛡 ADMIN CONTROL' }), h('span', { text: 'Create & manage license keys · ইউজার, মেয়াদ, ডিভাইস, সিগন্যাল' })), h('button', { text: 'OPEN PANEL', onclick: openPanel })); rootDash.insertBefore(dash, rootDash.firstChild); }
    else if (!rootDash && dash) dash.remove();
  }
  function mount() { if (!document.body) return; try { mountLogin(); mountAdmin(); } catch (e) { console.error('[sx]', e); } }
  new MutationObserver(function () { clearTimeout(mount._t); mount._t = setTimeout(mount, 60); }).observe(document.documentElement, { childList: true, subtree: true });
  mount();
})();
