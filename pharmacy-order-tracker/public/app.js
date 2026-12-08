// Pharmacy Order Tracker screens. All data is written with textContent and DOM nodes (never parsed as HTML),
// so anything typed by users or stored in the database is shown as plain text.
'use strict';

const root = document.getElementById('app');
let session = null; // { user, csrf, mfa }
let flash = null; // { kind, text } shown once on the next screen

// ---------- small helpers ----------
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return e;
}
const TZ = 'Africa/Johannesburg';
const fmtDateTime = (ms) => new Intl.DateTimeFormat('en-ZA', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(ms);
const fmtDate = (iso) => (iso ? new Intl.DateTimeFormat('en-ZA', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(`${iso}T00:00:00Z`)) : '—');
function fmtDur(min) {
  if (min == null) return '—';
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
}
const pill = (status, label) => el('span', { class: `pill s-${status}` }, label);
const STATUS_KEY = { 'To prepare': 'to_prepare', Preparing: 'preparing', 'Ready for collection': 'ready', 'Not collected': 'not_collected', Collected: 'collected', Cancelled: 'cancelled' };
const message = (m) => (m ? el('div', { class: `msg ${m.kind}`, role: m.kind === 'err' ? 'alert' : 'status' }, m.text) : null);

class ApiError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
async function api(method, url, body) {
  const headers = { Accept: 'application/json' };
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    if (session?.csrf) headers['X-CSRF-Token'] = session.csrf;
  }
  const res = await fetch(url, { method, headers, credentials: 'same-origin', body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && !url.startsWith('/api/login')) {
    session = null;
    flash = { kind: 'warn', text: data.error || 'Please sign in.' };
    go('#/login');
    throw new ApiError(401, data.error);
  }
  if (!res.ok) throw new ApiError(res.status, data.error || 'Something went wrong.');
  return data;
}

// Navigation uses the address bar's #hash. The browser-only demo supplies window.APP_NAV to keep the
// current screen in memory instead (shared page links cannot carry #/paths).
const nav = window.APP_NAV || {
  hash: () => location.hash,
  set: (h) => { location.hash = h; },
  onChange: (fn) => window.addEventListener('hashchange', fn),
  back: () => { if (history.length > 1) { history.back(); return true; } return false; },
};
function parseHash() {
  const raw = nav.hash().replace(/^#/, '') || '/dashboard';
  const [path, qs] = raw.split('?');
  return { path, params: new URLSearchParams(qs || '') };
}
function go(hash) {
  if (nav.hash() === hash) render();
  else nav.set(hash);
}
const hrefWith = (path, params) => `#${path}?${new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString()}`;

// ---------- layout ----------
function shell(active, ...content) {
  const role = session.user.role;
  const link = (hash, label, key) => el('a', { class: `nav${active === key ? ' on' : ''}`, href: hash, 'aria-current': active === key ? 'page' : null }, label);
  return el('div', { class: 'shell' },
    el('nav', { class: 'side', 'aria-label': 'Main' },
      el('div', { class: 'brand' }, el('span', { class: 'logo', 'aria-hidden': 'true' }, 'OT'), el('span', {}, 'Pharmacy Order Tracker')),
      el('div', { class: 'navh' }, 'WORK'),
      link('#/dashboard', 'Dashboard', 'dashboard'),
      link('#/delayed', 'Delayed orders', 'delayed'),
      link('#/orders', 'Active orders', 'orders'),
      role !== 'staff' && el('div', { class: 'navh' }, 'MANAGE'),
      role !== 'staff' && link('#/settings', 'Settings', 'settings'),
      role !== 'staff' && link('#/audit', 'Audit log', 'audit'),
      role === 'admin' && link('#/users', 'Users', 'users'),
      el('div', { class: 'who' },
        el('b', {}, session.user.name), el('span', { class: 'muted' }, role[0].toUpperCase() + role.slice(1)),
        el('div', { class: 'row', style: null },
          el('a', { class: 'btn link', href: '#/account' }, 'My account'),
          el('button', { class: 'btn link', type: 'button', onclick: logout }, 'Sign out')))),
    el('main', { class: 'main', id: 'main' }, message(takeFlash()), ...content));
}
function takeFlash() { const f = flash; flash = null; return f; }
function mount(node) {
  root.replaceChildren(node);
  decorateTitles(root);
}

// ---------- card titles: green icon badge + short green underline ----------
// Small white line icons (16 x 16) drawn on the green badge; picked from the title's words.
const TITLE_ICONS = [
  [/change status/i, ['M3 5.5h9.5', 'M10 3l2.5 2.5L10 8', 'M13 10.5H3.5', 'M6 8l-2.5 2.5L6 13']],
  [/quickly/i, ['M3 13.5V10', 'M8 13.5V6.5', 'M13 13.5V3']],
  [/processing time/i, ['circle:8,8,6', 'M8 4.6V8l2.3 1.5']],
  [/status|open orders/i, ['circle:8,8,6', 'M8 8V2', 'M8 8l5.2 3']],
  [/improving|trend/i, ['M2 5l4 4 3-2 5 5', 'M10 12h4V8']],
  [/target/i, ['M4 14.5V2', 'M4 2.5h8l-2 3 2 3H4']],
  [/working hours/i, ['M2.5 4h11v9.5h-11z', 'M2.5 7h11', 'M5.5 2.5v3', 'M10.5 2.5v3']],
  [/history/i, ['M5 4h8', 'M5 8h8', 'M5 12h8', 'circle:2.5,4,.6', 'circle:2.5,8,.6', 'circle:2.5,12,.6']],
  [/reason/i, ['M3 13l.8-3.2L10.5 3 13 5.5 6.2 12.2z', 'M9 4.5L11.5 7']],
  [/user/i, ['circle:8,5.5,2.6', 'M3 14c.6-3 2.6-4.4 5-4.4s4.4 1.4 5 4.4']],
  [/password|two-step/i, ['M4 7.5h8v6.5H4z', 'M5.8 7.5V5.3a2.2 2.2 0 0 1 4.4 0v2.2']],
];
const DEFAULT_ICON = ['circle:8,8,2.6', 'M8 2v2', 'M8 12v2', 'M2 8h2', 'M12 8h2'];

function titleIcon(text) {
  const paths = (TITLE_ICONS.find(([re]) => re.test(text)) || [null, DEFAULT_ICON])[1];
  const svg = svgEl('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: '#ffffff', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  for (const p of paths) {
    if (p.startsWith('circle:')) {
      const [cx, cy, r] = p.slice(7).split(',');
      svg.append(svgEl('circle', { cx, cy, r }));
    } else svg.append(svgEl('path', { d: p }));
  }
  return svg;
}

/** Gives every card title (and the processing card's label) a green icon badge and a short green underline. */
function decorateTitles(scope) {
  for (const t of scope.querySelectorAll('.card h2:not(.section), .card > .eyebrow')) {
    if (t.parentElement.classList.contains('ctitle')) continue;
    const wrap = el('div', { class: 'ctitle' }, el('span', { class: 'cbadge' }, titleIcon(t.textContent)));
    t.replaceWith(wrap);
    wrap.append(t);
  }
}

async function logout() {
  try { await api('POST', '/api/logout'); } catch { /* already signed out */ }
  session = null;
  flash = { kind: 'ok', text: 'You are signed out.' };
  go('#/login');
}

// ---------- sign-in ----------
function viewLogin() {
  let err = null;
  const user = el('input', { type: 'text', id: 'username', autocomplete: 'username', required: true, maxlength: 40 });
  const pass = el('input', { type: 'password', id: 'password', autocomplete: 'current-password', required: true, maxlength: 200 });
  const box = el('div');
  const form = el('form', { class: 'card login', onsubmit: async (e) => {
    e.preventDefault();
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/login', { username: user.value, password: pass.value });
      await loadSession();
      go(r.mfa === 'code' ? '#/code' : r.mfa === 'setup' ? '#/setup-2step' : '#/dashboard');
    } catch (ex) {
      err = ex.message;
      box.replaceChildren(message({ kind: 'err', text: err }));
      pass.value = '';
      btn.disabled = false;
    }
  } },
  el('div', { class: 'brand' }, el('span', { class: 'logo' }, 'OT'), el('span', {}, 'Pharmacy Order Tracker')),
  el('h1', {}, 'Sign in'), message(takeFlash()), box,
  el('label', { class: 'f', for: 'username' }, 'Username', user),
  el('div', { style: null }, ' '),
  el('label', { class: 'f', for: 'password' }, 'Password', pass),
  el('p', {}, ''));
  const btn = el('button', { class: 'btn pri', type: 'submit' }, 'Sign in');
  form.append(btn, el('p', { class: 'muted' }, 'Use your own account only. Everything you do is recorded against your name.'));
  mount(el('div', { class: 'center' }, form));
  user.focus();
}

function viewCode() {
  const code = el('input', { type: 'text', id: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxlength: 6, required: true });
  const box = el('div');
  const btn = el('button', { class: 'btn pri', type: 'submit' }, 'Continue');
  mount(el('div', { class: 'center' }, el('form', { class: 'card login', onsubmit: async (e) => {
    e.preventDefault();
    btn.disabled = true;
    try {
      await api('POST', '/api/login/code', { code: code.value.trim() });
      await loadSession();
      go('#/dashboard');
    } catch (ex) {
      if (ex.status === 401 || ex.status === 429) {
        session = null;
        flash = { kind: 'err', text: ex.message };
        go('#/login');
        return;
      }
      box.replaceChildren(message({ kind: 'err', text: ex.message }));
      code.value = '';
      btn.disabled = false;
    }
  } },
  el('h1', {}, 'Two-step sign-in'),
  el('p', { class: 'sub' }, 'Open your authenticator app and type the 6-digit code for Pharmacy Order Tracker.'),
  box, el('label', { class: 'f', for: 'code' }, '6-digit code', code), el('p'), btn,
  el('button', { class: 'btn link', type: 'button', onclick: logout }, 'Cancel'))));
  code.focus();
}

async function viewSetup2Step(required) {
  const data = await api('GET', '/api/mfa/setup');
  const code = el('input', { type: 'text', id: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true });
  const box = el('div');
  const btn = el('button', { class: 'btn pri', type: 'submit' }, 'Turn on two-step sign-in');
  const form = el('form', { class: 'card', style: null, onsubmit: async (e) => {
    e.preventDefault();
    btn.disabled = true;
    try {
      await api('POST', '/api/mfa/enable', { code: code.value.trim() });
      await loadSession();
      flash = { kind: 'ok', text: 'Two-step sign-in is on. You will need a code from your app every time you sign in.' };
      go(required ? '#/dashboard' : '#/account');
    } catch (ex) {
      box.replaceChildren(message({ kind: 'err', text: ex.message }));
      btn.disabled = false;
    }
  } },
  el('h1', {}, 'Set up two-step sign-in'),
  el('p', { class: 'sub' }, required
    ? 'Managers and admins must use a code from an authenticator app (for example Microsoft Authenticator or Google Authenticator) as well as their password.'
    : 'Add a code from an authenticator app to your sign-in for extra protection.'),
  el('ol', {},
    el('li', {}, 'In your authenticator app, choose ', el('b', {}, 'Add account'), ', then ', el('b', {}, 'Enter a setup key'), '.'),
    el('li', {}, 'Account name: ', el('b', {}, 'Pharmacy Order Tracker'), '. Key:'),
  ),
  el('p', { class: 'secret mono' }, data.secret.replace(/(.{4})/g, '$1 ').trim()),
  el('ol', { start: 3 }, el('li', {}, 'Type the 6-digit code the app shows.')),
  box, el('label', { class: 'f', for: 'code' }, '6-digit code', code), el('p'), btn,
  required && el('button', { class: 'btn link', type: 'button', onclick: logout }, 'Cancel and sign out'),
  el('p', { class: 'muted' }, 'Keep this key private. Anyone with it can make codes for your account.'));
  mount(required ? el('div', { class: 'center' }, el('div', { style: null }, form)) : shell('account', form));
  code.focus();
}

// ---------- pie chart: open orders by status ----------
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}
function statusPie(breakdown) {
  const total = breakdown.reduce((n, s) => n + s.count, 0);
  const card = el('section', { class: 'card', 'aria-labelledby': 'pie-title' },
    el('h2', { id: 'pie-title' }, 'Open orders by status'),
    el('p', { class: 'muted' }, `${total} open ${total === 1 ? 'order' : 'orders'} right now. "Delayed" means past the processing target, whatever day the order was received; those orders are not counted again under To prepare or Preparing.`));
  if (!total) {
    card.append(el('p', { class: 'empty' }, 'No open orders.'));
    return card;
  }
  const pct = (n) => Math.round((n / total) * 100);
  const R = 110, C = 120;
  const svg = svgEl('svg', { viewBox: '0 0 240 240', width: 240, height: 240, role: 'img',
    'aria-label': breakdown.filter((s) => s.count).map((s) => `${s.label}: ${s.count}`).join(', ') });
  const wrap = el('div', { class: 'pie' }, svg);
  const tip = el('div', { class: 'tip', role: 'tooltip', hidden: true });
  wrap.append(tip);
  const legendItems = new Map();
  const show = (s, evt) => {
    tip.replaceChildren(el('b', {}, s.label), el('br'), `${s.count} ${s.count === 1 ? 'order' : 'orders'} · ${pct(s.count)}%`);
    tip.hidden = false;
    const box = wrap.getBoundingClientRect();
    tip.style.left = `${Math.min(evt.clientX - box.left + 14, box.width - 150)}px`;
    tip.style.top = `${evt.clientY - box.top + 14}px`;
    wrap.classList.add('focus');
    for (const [k, li] of legendItems) li.classList.toggle('on', k === s.key);
  };
  const hide = () => {
    tip.hidden = true;
    wrap.classList.remove('focus');
    for (const li of legendItems.values()) li.classList.remove('on');
  };
  let angle = -Math.PI / 2;
  for (const s of breakdown) {
    if (!s.count) continue;
    let shape;
    if (s.count === total) {
      shape = svgEl('circle', { cx: C, cy: C, r: R });
    } else {
      const a1 = angle + (s.count / total) * Math.PI * 2;
      const p = (a) => `${(C + R * Math.cos(a)).toFixed(2)} ${(C + R * Math.sin(a)).toFixed(2)}`;
      shape = svgEl('path', { d: `M ${C} ${C} L ${p(angle)} A ${R} ${R} 0 ${a1 - angle > Math.PI ? 1 : 0} 1 ${p(a1)} Z` });
      angle = a1;
    }
    shape.setAttribute('class', `slice c-${s.key}`);
    shape.addEventListener('mousemove', (e) => show(s, e));
    shape.addEventListener('mouseleave', hide);
    svg.append(shape);
  }
  const legend = el('ul', { class: 'legend' }, breakdown.map((s) => {
    const li = el('li', {},
      el('span', { class: `swatch c-${s.key}`, 'aria-hidden': 'true' }),
      el('span', { class: 'lname' }, s.key === 'delayed' ? '⚠ Delayed' : s.label),
      el('span', { class: 'lnum' }, s.count),
      el('span', { class: 'lpct' }, `${pct(s.count)}%`));
    legendItems.set(s.key, li);
    return li;
  }));
  card.append(el('div', { class: 'piewrap' }, wrap, legend));
  return card;
}

// ---------- processing time: average card + time groups ----------
// Zone of a time against the target: on target, a little over (up to 1.5x), well over.
function zoneOf(min, target) {
  if (target == null) return 'none';
  return min <= target ? 'ok' : min <= target * 1.5 ? 'warn' : 'bad';
}

/** Dot timeline: a track from Received to past the target, coloured green → amber → red. */
function dotTimeline(p) {
  const target = p.targetMinutes;
  const avg = p.averageMinutes;
  const med = p.medianMinutes;
  const W = 560, L = 18, R = 540, Y = 62;
  const span = target != null ? Math.max(target * 2, avg * 1.1, med * 1.1) : Math.max(avg, med, 1) * 1.3;
  const x = (v) => L + Math.min(v / span, 1) * (R - L);
  const tFrac = target != null ? Math.min(target / span, 1) : null;
  const zone = zoneOf(avg, target);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} 132`, width: '100%', class: 'timeline', role: 'img',
    'aria-label': `Average ${fmtDur(avg)}, median ${fmtDur(med)}${target != null ? `, target ${fmtDur(target)}` : ''}.` });

  // Track with a colour gradient: green up to the target, then amber, then red.
  const defs = svgEl('defs', {});
  const gradId = `tl-grad-${++dotTimeline.n}`;
  const grad = svgEl('linearGradient', { id: gradId, x1: 0, x2: 1, y1: 0, y2: 0 });
  const stops = tFrac == null
    ? [[0, '#9ec5f4'], [1, '#2a78d6']]
    : [[0, '#3ccf91'], [tFrac * 0.92, '#21b07a'], [tFrac, '#f5c044'], [Math.min(1, tFrac * 1.5), '#f08a4b'], [1, '#d63a2f']];
  for (const [o, c] of stops) grad.append(svgEl('stop', { offset: o, 'stop-color': c }));
  defs.append(grad);
  svg.append(defs);
  svg.append(svgEl('rect', { x: L, y: Y - 7, width: R - L, height: 14, rx: 7, fill: `url(#${gradId})` }));
  // Soft hour ticks along the track
  if (target != null) {
    for (let m = 60; m < span; m += 60) {
      const tx = x(m);
      svg.append(svgEl('line', { x1: tx, y1: Y - 4, x2: tx, y2: Y + 4, stroke: '#ffffff', 'stroke-width': 1.5, 'stroke-opacity': 0.75, 'stroke-linecap': 'round' }));
    }
  }
  // Start point
  svg.append(svgEl('circle', { cx: L, cy: Y, r: 6, fill: '#ffffff', stroke: '#5d6873', 'stroke-width': 2.5 }));
  const label = (tx, ty, text, anchor, cls) => {
    const t = svgEl('text', { x: tx, y: ty, 'text-anchor': anchor, class: cls });
    t.textContent = text;
    return t;
  };
  svg.append(label(L - 4, Y + 30, 'Received', 'start', 'tl-small'));

  // Target flag
  if (target != null) {
    const fx = x(target);
    svg.append(svgEl('line', { x1: fx, y1: Y - 22, x2: fx, y2: Y + 12, stroke: '#17212b', 'stroke-width': 2.5, 'stroke-linecap': 'round' }));
    svg.append(svgEl('path', { d: `M ${fx} ${Y - 22} L ${fx + 15} ${Y - 17} L ${fx} ${Y - 12} Z`, fill: '#17212b' }));
    const anchor = fx > R - 50 ? 'end' : 'middle';
    svg.append(label(fx, Y + 30, `Target ${fmtDur(target)}`, anchor, 'tl-strong'));
  }

  // Median: small diamond on the track, labelled underneath
  const mx = x(med);
  svg.append(svgEl('rect', { x: mx - 6, y: Y - 6, width: 12, height: 12, rx: 2, transform: `rotate(45 ${mx} ${Y})`, fill: '#ffffff', stroke: '#17212b', 'stroke-width': 2.5 }));
  const mAnchor = mx < L + 50 ? 'start' : mx > R - 50 ? 'end' : 'middle';
  svg.append(label(mx, Y + 50, `◆ Median ${fmtDur(med)}`, mAnchor, 'tl-small'));

  // Average: big dot with a soft pulse and a speech-bubble label
  const ax = x(avg);
  const dotColor = { ok: '#0e8a5f', warn: '#c27c00', bad: '#c0281c', none: '#2a78d6' }[zone];
  svg.append(svgEl('circle', { cx: ax, cy: Y, r: 13, fill: dotColor, class: 'tl-pulse' }));
  svg.append(svgEl('circle', { cx: ax, cy: Y, r: 12, fill: dotColor, stroke: '#ffffff', 'stroke-width': 4 }));
  const text = `Average ${fmtDur(avg)}`;
  const bw = text.length * 7.4 + 22;
  const bx = Math.max(2, Math.min(W - bw - 2, ax - bw / 2));
  svg.append(svgEl('rect', { x: bx, y: 4, width: bw, height: 28, rx: 14, fill: dotColor }));
  svg.append(svgEl('path', { d: `M ${ax - 7} 31 L ${ax} 40 L ${ax + 7} 31 Z`, fill: dotColor }));
  svg.append(label(bx + bw / 2, 23, text, 'middle', 'tl-bubble'));
  return svg;
}

dotTimeline.n = 0;

/**
 * Change against the previous period. kind: 'time' (lower is better), 'pct' (higher is better), 'count' (neutral).
 */
function deltaChip(cur, prev, kind, prevName, compact = false) {
  if (cur == null) return null;
  if (prev == null) return el('span', { class: 'delta none' }, `no data for ${prevName}`);
  const diff = cur - prev;
  if (diff === 0) return el('span', { class: 'delta same' }, `= same as ${prevName}`);
  const up = diff > 0;
  const good = kind === 'time' ? !up : kind === 'pct' ? up : null;
  const amount = kind === 'time' ? fmtDur(Math.abs(diff)) : kind === 'pct' ? `${Math.abs(diff)} pts` : Math.abs(diff);
  const words = kind === 'time' ? (up ? 'slower' : 'faster') : (up ? 'more' : 'fewer');
  const text = kind === 'pct' || compact ? `${up ? '▲' : '▼'} ${amount} vs ${prevName}` : `${up ? '▲' : '▼'} ${amount} ${words} than ${prevName}`;
  return el('span', { class: `delta ${good == null ? 'neutral' : good ? 'good' : 'bad'}` }, text);
}

function processingCard(p, ctx) {
  let status = null;
  const zone = p.count ? zoneOf(p.averageMinutes, p.targetMinutes) : 'none';
  if (p.count && p.targetMinutes != null) {
    const diff = Math.abs(p.averageMinutes - p.targetMinutes);
    status = el('span', { class: `status z-${zone}` },
      zone === 'ok' ? `✓ ${diff ? `${fmtDur(diff)} under target` : 'Right on target'}` : `⚠ ${fmtDur(diff)} over target`);
  }
  const prev = ctx.previous;
  const stat = (value, label, chip, title) => el('div', { title }, el('b', {}, value), el('span', {}, label), chip);
  return el('section', { class: `card proc z-${zone}`, 'aria-labelledby': 'proc-title' },
    el('div', { class: 'eyebrow', id: 'proc-title' }, `AVERAGE ORDER PROCESSING TIME · ${ctx.title.toUpperCase()}`),
    el('div', { class: 'procgrid' },
      el('div', { class: 'procleft' },
        p.count
          ? el('div', { class: 'hero' }, el('span', { class: 'heronum' }, fmtDur(p.averageMinutes)), status)
          : el('div', { class: 'hero' }, el('span', { class: 'heronum muted' }, '—')),
        p.count ? deltaChip(p.averageMinutes, prev.averageMinutes, 'time', ctx.prevName) : null,
        el('p', { class: 'muted' }, p.count
          ? 'From order received to Ready for collection, in working time.'
          : `No orders reached Ready for collection ${ctx.periodWord}${ctx.isCurrent ? ' yet' : ''}.`),
        p.count && el('div', { class: 'procstats four' },
          stat(fmtDur(p.medianMinutes), 'Median', deltaChip(p.medianMinutes, prev.medianMinutes, 'time', ctx.prevShort, true), `Half of the orders ${ctx.periodWord} were faster than this`),
          stat(p.onTimePct == null ? '—' : `${p.onTimePct}%`, 'On time', deltaChip(p.onTimePct, prev.onTimePct, 'pct', ctx.prevShort, true), 'Share of completed orders that were ready within the target'),
          stat(p.count, 'Completed', deltaChip(p.count, prev.count, 'count', ctx.prevShort, true)),
          stat(p.targetMinutes == null ? 'Not set' : fmtDur(p.targetMinutes), 'Target'))),
      p.count && el('div', { class: 'procright' },
        dotTimeline(p),
        p.targetMinutes != null && el('div', { class: 'zones', 'aria-hidden': 'true' },
          el('span', { class: 'zk ok' }, 'On target'), el('span', { class: 'zk warn' }, 'A little over (up to 1½× target)'), el('span', { class: 'zk bad' }, 'Well over')),
        el('p', { class: 'muted small' }, p.medianMinutes < p.averageMinutes
          ? 'The median (half the orders were faster) is lower than the average, so a few slow orders are pulling the average up.'
          : 'The median is the time half of the orders beat.'))));
}

// Fast -> slow: teal, green, yellow, orange, red. Each group also has its own label, so colour is never the only cue.
const SPEED_COLOURS = ['#12b886', '#40c057', '#f2b705', '#fd7e14', '#e03131'];
/** Mixes a #rrggbb colour with white (amount 0 = unchanged, 1 = white). */
function tint(hex, amount) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c + (255 - c) * amount).toString(16).padStart(2, '0');
  return `#${mix(n >> 16)}${mix((n >> 8) & 255)}${mix(n & 255)}`;
}

/** "How quickly are we processing orders?": one two-tone medicine capsule per time group. */
function processingBars(p, ctx) {
  const card = el('section', { class: 'card speed', 'aria-labelledby': 'dist-title' },
    el('div', { class: 'speedhead' },
      el('h2', { id: 'dist-title' }, 'How quickly are we processing orders?'),
      el('span', { class: 'muted' }, p.count ? `${p.count} ${p.count === 1 ? 'order' : 'orders'} completed ${ctx.periodWord}` : '')));
  if (!p.count) {
    card.append(el('p', { class: 'empty' }, `No orders reached Ready for collection ${ctx.periodWord}${ctx.isCurrent ? ' yet' : ''}.`));
    return card;
  }
  const labels = ['0–15 min', '16–30 min', '31–60 min', '61–120 min', 'Over 120 min'];
  const list = el('div', { class: 'pills', role: 'list' });
  p.buckets.forEach((b, i) => {
    const pct = Math.round((b.count / p.count) * 100);
    const pill = el('div', { class: 'pill-cap', 'aria-hidden': 'true' });
    pill.style.borderColor = SPEED_COLOURS[i];
    const fill = el('div', { class: 'pill-fill' });
    fill.style.width = `${b.count ? Math.max(4, (b.count / p.count) * 100) : 0}%`;
    // Same colour, shaded: a soft tint on the left deepening to the full colour on the right.
    fill.style.background = `linear-gradient(90deg, ${tint(SPEED_COLOURS[i], 0.5)}, ${SPEED_COLOURS[i]})`;
    if (b.count === p.count) fill.classList.add('full');
    pill.append(fill);
    list.append(el('div', { class: 'pillrow', role: 'listitem', title: `${b.label}: ${b.count} ${b.count === 1 ? 'order' : 'orders'} (${pct}%)` },
      el('span', { class: 'pilllabel' }, labels[i]),
      pill,
      el('span', { class: 'pillval' }, el('b', {}, `${pct}%`), el('small', {}, `${b.count}`))));
  });
  card.append(list);
  card.append(el('p', { class: 'muted small speedfoot' }, 'Working time from received to Ready for collection. Fast groups are teal and green, slow groups orange and red.'));
  return card;
}

/** Smooth curve through points (Catmull-Rom as cubic Béziers), y kept inside [minY, maxY]. */
function smoothPath(pts, minY, maxY) {
  if (pts.length === 1) return `M ${pts[0][0]} ${pts[0][1]}`;
  const clampY = (y) => Math.min(maxY, Math.max(minY, y));
  let d = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] ?? p2;
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, clampY(p1[1] + (p2[1] - p0[1]) / 6)];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, clampY(p2[1] - (p3[1] - p1[1]) / 6)];
    d += ` C ${c1[0].toFixed(1)} ${c1[1].toFixed(1)}, ${c2[0].toFixed(1)} ${c2[1].toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  return d;
}

/** "Are we improving?": a soft curve of the average under a pale "over target" band. */
function trendCard(a, ctx) {
  const rows = a.trend;
  const target = a.current.targetMinutes;
  const vals = rows.map((r) => r.averageMinutes).filter((v) => v != null);
  const unit = a.period === 'week' ? 'weeks' : 'months';
  // Badge: the chosen period against the earliest period on the chart that has data
  const sel = rows.find((r) => r.offset === a.offset);
  const first = rows.find((r) => r.averageMinutes != null);
  let badge = null;
  if (sel?.averageMinutes != null && first && first !== sel) {
    const diff = sel.averageMinutes - first.averageMinutes;
    badge = el('span', { class: `trendbadge ${diff < 0 ? 'good' : diff > 0 ? 'bad' : 'flat'}` },
      diff === 0 ? `= same as ${first.short}` : `${diff < 0 ? '▼' : '▲'} ${fmtDur(Math.abs(diff))} ${diff < 0 ? 'faster' : 'slower'} than ${first.short}`);
  }
  const card = el('section', { class: 'card trendcard', 'aria-labelledby': 'trend-title' },
    el('div', { class: 'trendhead' },
      el('div', {}, el('h2', { id: 'trend-title' }, 'Are we improving?'),
        el('p', { class: 'muted' }, `Average processing time, last ${rows.length} ${unit}. Lower is better. Click a point to open that period.`)),
      badge));
  if (!vals.length) {
    card.append(el('p', { class: 'empty' }, 'No completed orders in these periods yet.'));
    return card;
  }
  const W = 640, H = 220, L = 24, R = 24, T = 18, B = 34;
  const yMax = Math.max(...vals, target ?? 0) * 1.3 || 60;
  const xs = (i) => L + (rows.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (rows.length - 1));
  const ys = (v) => T + (1 - v / yMax) * (H - T - B);
  const base = ys(0);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', class: 'trend', role: 'img',
    'aria-label': rows.map((r) => `${r.label}: ${r.averageMinutes == null ? 'no orders' : fmtDur(r.averageMinutes)}`).join('; ') });
  const text = (x, y, str, anchor, cls) => { const t = svgEl('text', { x, y, 'text-anchor': anchor, class: cls }); t.textContent = str; return t; };

  const defs = svgEl('defs', {});
  const gid = `trend-area-${++dotTimeline.n}`;
  const g = svgEl('linearGradient', { id: gid, x1: 0, x2: 0, y1: 0, y2: 1 });
  g.append(svgEl('stop', { offset: 0, 'stop-color': '#1d9e75', 'stop-opacity': 0.28 }), svgEl('stop', { offset: 1, 'stop-color': '#1d9e75', 'stop-opacity': 0.02 }));
  defs.append(g);
  svg.append(defs);

  // Pale "over target" band from the top of the chart down to the target line
  if (target != null) {
    const ty = ys(target);
    svg.append(svgEl('rect', { x: L - 10, y: T - 8, width: W - L - R + 20, height: Math.max(0, ty - T + 8), rx: 12, fill: '#fdeeee' }));
    svg.append(text(L - 2, T + 8, 'Over target', 'start', 'tr-over'));
    svg.append(svgEl('line', { x1: L - 10, x2: W - R + 10, y1: ty, y2: ty, stroke: '#888780', 'stroke-width': 1.2, 'stroke-dasharray': '5 5' }));
    svg.append(text(W - R + 6, ty - 7, `Target ${fmtDur(target)}`, 'end', 'tr-target'));
  }
  svg.append(svgEl('line', { x1: L - 10, x2: W - R + 10, y1: base, y2: base, stroke: '#e3e7ea', 'stroke-width': 1 }));

  // Curve and soft area, broken where a period has no completed orders
  const runs = [];
  let run = [];
  rows.forEach((r, i) => {
    if (r.averageMinutes == null) { if (run.length) runs.push(run); run = []; return; }
    run.push([xs(i), ys(r.averageMinutes)]);
  });
  if (run.length) runs.push(run);
  for (const pts of runs) {
    const line = smoothPath(pts, T, base);
    if (pts.length > 1) {
      svg.append(svgEl('path', { d: `${line} L ${pts.at(-1)[0].toFixed(1)} ${base} L ${pts[0][0].toFixed(1)} ${base} Z`, fill: `url(#${gid})` }));
    }
    svg.append(svgEl('path', { d: line, class: 'trend-line', fill: 'none', stroke: '#1d9e75', 'stroke-width': 3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  }

  const wrap = el('div', { class: 'trendwrap' }, svg);
  const tip = el('div', { class: 'tip', role: 'tooltip', hidden: true });
  wrap.append(tip);
  const zoneFill = { ok: '#1d9e75', warn: '#c27c00', bad: '#c0281c', none: '#2a78d6' };
  const zoneDark = { ok: '#0f6e56', warn: '#9a6200', bad: '#a3200f', none: '#22407a' };
  rows.forEach((r, i) => {
    const isSel = r.offset === a.offset;
    svg.append(text(xs(i), H - 8, r.short, 'middle', isSel ? 'tr-x sel' : 'tr-x'));
    if (r.averageMinutes == null) {
      svg.append(svgEl('circle', { cx: xs(i), cy: base, r: 3.5, fill: '#ffffff', stroke: '#c3cbd0', 'stroke-width': 1.5 }));
    } else {
      const z = zoneOf(r.averageMinutes, target);
      const cy = ys(r.averageMinutes);
      if (isSel) {
        svg.append(svgEl('circle', { cx: xs(i), cy, r: 9, fill: zoneDark[z], stroke: '#ffffff', 'stroke-width': 3 }));
        const label = fmtDur(r.averageMinutes);
        const bw = label.length * 7.2 + 22;
        const below = cy + 40 < base;
        const by = below ? cy + 14 : cy - 38;
        const bx = Math.max(2, Math.min(W - bw - 2, xs(i) - bw / 2));
        svg.append(svgEl('rect', { x: bx, y: by, width: bw, height: 24, rx: 12, fill: zoneDark[z] }));
        svg.append(text(bx + bw / 2, by + 16.5, label, 'middle', 'tr-pill'));
      } else {
        svg.append(svgEl('circle', { cx: xs(i), cy, r: 5, fill: zoneFill[z], stroke: '#ffffff', 'stroke-width': 2 }));
      }
    }
    // Large invisible hit area: hover for details, click to open that period
    const hit = svgEl('rect', { x: xs(i) - 24, y: 0, width: 48, height: H, fill: 'transparent', class: 'tr-hit' });
    hit.addEventListener('mousemove', (e) => {
      tip.replaceChildren(el('b', {}, r.label), el('br'),
        r.averageMinutes == null ? 'No completed orders' : `Average ${fmtDur(r.averageMinutes)} · median ${fmtDur(r.medianMinutes)}`,
        r.averageMinutes == null ? '' : el('br'), r.averageMinutes == null ? '' : `${r.count} completed${r.onTimePct == null ? '' : ` · ${r.onTimePct}% on time`}`);
      tip.hidden = false;
      const box = wrap.getBoundingClientRect();
      tip.style.left = `${Math.min(e.clientX - box.left + 14, box.width - 190)}px`;
      tip.style.top = `${e.clientY - box.top + 14}px`;
    });
    hit.addEventListener('mouseleave', () => { tip.hidden = true; });
    hit.addEventListener('click', () => go(hrefWith('/dashboard', { p: a.period, o: r.offset || null })));
    svg.append(hit);
  });
  card.append(wrap);
  // The same figures as a table (newest first)
  card.append(el('div', { class: 'tablewrap trendtable' }, el('table', {},
    el('thead', {}, el('tr', {}, [a.period === 'week' ? 'Week' : 'Month', 'Average', 'Median', 'On time', 'Completed'].map((h) => el('th', { scope: 'col' }, h)))),
    el('tbody', {}, [...rows].reverse().map((r) => el('tr', { class: r.offset === a.offset ? 'sel' : null },
      el('td', {}, el('a', { href: hrefWith('/dashboard', { p: a.period, o: r.offset || null }) }, r.label)),
      el('td', { class: `num z-${r.averageMinutes == null ? 'none' : zoneOf(r.averageMinutes, target)}` }, r.averageMinutes == null ? '—' : fmtDur(r.averageMinutes)),
      el('td', { class: 'num' }, r.medianMinutes == null ? '—' : fmtDur(r.medianMinutes)),
      el('td', { class: 'num' }, r.onTimePct == null ? '—' : `${r.onTimePct}%`),
      el('td', { class: 'num' }, r.count)))))));
  return card;
}

/** Period switcher: week or month, step back and forward. */
function periodBar(a) {
  const isWeek = a.period === 'week';
  const to = (p, o) => go(hrefWith('/dashboard', { p, o: o || null }));
  return el('div', { class: 'card periodbar' },
    el('div', { class: 'seg', role: 'group', 'aria-label': 'Period' },
      el('button', { type: 'button', 'aria-pressed': String(isWeek), onclick: () => to('week', 0) }, 'Week'),
      el('button', { type: 'button', 'aria-pressed': String(!isWeek), onclick: () => to('month', 0) }, 'Month')),
    el('div', { class: 'pnav' },
      el('button', { class: 'btn out sm', type: 'button', disabled: a.offset >= a.maxOffset, onclick: () => to(a.period, a.offset + 1), 'aria-label': `Earlier ${a.period}` }, '◀ Earlier'),
      el('div', { class: 'plabel' }, el('b', {}, periodTitle(a)), el('span', {}, a.label + (a.isCurrent ? ' · so far' : ''))),
      el('button', { class: 'btn out sm', type: 'button', disabled: a.isCurrent, onclick: () => to(a.period, a.offset - 1), 'aria-label': `Later ${a.period}` }, 'Later ▶')),
    !a.isCurrent && el('button', { class: 'btn link', type: 'button', onclick: () => to(a.period, 0) }, `Back to this ${a.period}`),
    el('span', { class: 'muted pcompare' }, `Compared with ${prevName(a)} (${a.previous.label})`));
}
function periodTitle(a) {
  if (a.offset === 0) return `This ${a.period}`;
  if (a.offset === 1) return `Last ${a.period}`;
  return a.period === 'week' ? `Week of ${a.label}` : a.label;
}
function prevName(a) {
  if (a.offset === 0) return `last ${a.period}`;
  return `the ${a.period} before`;
}

// ---------- "Right now": big numbers, one simple shape per step ----------
// The shapes fill up as an order moves along: empty square -> half circle -> full circle.
// Only "Delayed" is solid red, so it is the one thing the eye goes to first.
function nowShape(kind) {
  const svg = svgEl('svg', { viewBox: '0 0 36 36', width: 36, height: 36, class: 'nshape', 'aria-hidden': 'true' });
  if (kind === 'delayed') {
    svg.append(svgEl('circle', { cx: 18, cy: 18, r: 17, fill: '#d03b3b' }));
    svg.append(svgEl('path', { d: 'M18 10v10', stroke: '#ffffff', 'stroke-width': 3.2, 'stroke-linecap': 'round' }));
    svg.append(svgEl('circle', { cx: 18, cy: 26, r: 2, fill: '#ffffff' }));
  } else if (kind === 'to_prepare') {
    svg.append(svgEl('rect', { x: 3, y: 3, width: 30, height: 30, rx: 7, fill: 'none', stroke: '#2a78d6', 'stroke-width': 3 }));
  } else if (kind === 'preparing') {
    svg.append(svgEl('path', { d: 'M18 3 A15 15 0 0 1 18 33 Z', fill: '#e39a0b' }));
    svg.append(svgEl('circle', { cx: 18, cy: 18, r: 15, fill: 'none', stroke: '#e39a0b', 'stroke-width': 3 }));
  } else if (kind === 'shelf') {
    svg.append(svgEl('circle', { cx: 18, cy: 18, r: 16.5, fill: '#0e8a5f' }));
  } else if (kind === 'cancelled') {
    // Neutral grey "stopped" circle: red stays reserved for delays
    svg.append(svgEl('circle', { cx: 18, cy: 18, r: 15, fill: 'none', stroke: '#6b7780', 'stroke-width': 3 }));
    svg.append(svgEl('path', { d: 'M8.5 27.5 L27.5 8.5', stroke: '#6b7780', 'stroke-width': 3, 'stroke-linecap': 'round' }));
  } else {
    svg.append(svgEl('path', { d: 'M18 3.5 L33 31.5 L3 31.5 Z', fill: '#6c5ce7', 'stroke-linejoin': 'round' }));
  }
  return svg;
}

function nowSection(d) {
  const dl = d.delayed;
  const delayedAll = d.breakdown.find((s) => s.key === 'delayed')?.count ?? 0;
  const cell = (kind, n, label, sub, href, extra = '') => el(href ? 'a' : 'div', { class: `ncell n-${kind}${extra}`, href },
    nowShape(kind),
    el('div', { class: 'nnum' }, n),
    el('div', { class: 'nlabel' }, label),
    el('div', { class: 'nsub' }, sub));
  const delayed = dl.configured
    ? cell('delayed', dl.today, 'Delayed today', delayedAll === 1 ? '1 delayed in total →' : `${delayedAll} delayed in total →`, '#/delayed', dl.today ? ' hot' : '')
    : cell('delayed', '—', 'Delayed', 'Set a processing target first', session.user.role === 'staff' ? '#/delayed' : '#/settings');
  return el('section', { class: 'nowrow', 'aria-label': 'Right now' },
    delayed,
    cell('to_prepare', d.toPrepare, 'To prepare', 'Recorded, not started', hrefWith('/orders', { status: 'to_prepare' })),
    cell('preparing', d.preparing, 'Preparing', 'Being prepared now', hrefWith('/orders', { status: 'preparing' })),
    d.shelfOverdue
      ? cell('shelf', d.onShelf, 'On the shelf', `${d.shelfOverdue} over ${d.shelfHoldDays} days →`, hrefWith('/orders', { status: 'uncollected' }), ' overdue')
      : cell('shelf', d.onShelf, 'On the shelf', `None over ${d.shelfHoldDays} days`, hrefWith('/orders', { status: 'ready' })),
    cell('collected', d.collectedToday, 'Collected today', 'Handed over today', null),
    cell('cancelled', d.cancelled.today, 'Cancelled today', `${d.cancelled.thisWeek} this week →`, hrefWith('/orders', { status: 'cancelled' })));
}

// ---------- dashboard ----------
async function viewDashboard(params) {
  const period = params.get('p') === 'month' ? 'month' : 'week';
  const offset = Math.max(0, parseInt(params.get('o') || '0', 10) || 0);
  const [d, a] = await Promise.all([api('GET', '/api/dashboard'), api('GET', `/api/analytics?period=${period}&offset=${offset}`)]);
  const ctx = {
    title: periodTitle(a),
    periodWord: a.offset === 0 ? `this ${a.period}` : a.offset === 1 ? `last ${a.period}` : `in ${a.label}`,
    isCurrent: a.isCurrent,
    previous: a.previous,
    prevName: prevName(a),
    prevShort: a.period === 'week' ? 'prev. wk' : 'prev. mth',
  };
  return renderDashboard(d, a, ctx);
}

function renderDashboard(d, a, ctx) {
  const dl = d.delayed;
  mount(shell('dashboard',
    el('h1', {}, 'Pharmacy Dashboard'),
    el('h2', { class: 'section' }, 'Right now'),
    nowSection(d),
    statusPie(d.breakdown),
    dl.configured && dl.last30 > dl.today && el('p', {}, el('a', { href: hrefWith('/delayed', { range: '30d' }) }, `${dl.last30} delayed orders received in the last 30 days →`)),
    el('h2', { class: 'section' }, 'Performance'),
    periodBar(a),
    processingCard(a.current, ctx),
    trendCard(a, ctx),
    processingBars(a.current, ctx),
    el('p', { class: 'muted small' }, 'Performance figures count orders when they reach Ready for collection, in working time. "On time" uses the processing target set now.')));
}

// ---------- delayed orders ----------
async function viewDelayed(params) {
  const q = {
    range: params.get('range') || 'today',
    from: params.get('from') || '',
    to: params.get('to') || '',
    q: params.get('q') || '',
    sort: params.get('sort') || 'oldest',
    page: params.get('page') || '1',
  };
  let data = null, err = null;
  if (q.range !== 'custom' || (q.from && q.to)) {
    try { data = await api('GET', `/api/delayed?${new URLSearchParams(Object.entries(q).filter(([, v]) => v)).toString()}`); }
    catch (ex) { if (ex.status === 401) return; err = ex.message; }
  }
  const set = (changes) => go(hrefWith('/delayed', { ...q, page: null, ...changes }));

  const rangeBtn = (value, label) => el('button', { type: 'button', 'aria-pressed': String(q.range === value), onclick: () => set({ range: value, from: value === 'custom' ? q.from : null, to: value === 'custom' ? q.to : null }) }, label);
  const fromI = el('input', { type: 'date', id: 'from', value: q.from });
  const toI = el('input', { type: 'date', id: 'to', value: q.to });
  const search = el('input', { type: 'text', id: 'refsearch', value: q.q, maxlength: 6, placeholder: 'e.g. K7Q2MX', autocomplete: 'off', class: 'mono' });
  const sortSel = el('select', { id: 'sort', onchange: () => set({ sort: sortSel.value }) },
    [['oldest', 'Oldest first'], ['overdue', 'Most overdue first'], ['newest', 'Newest first']].map(([v, l]) => el('option', { value: v, selected: q.sort === v }, l)));

  const filters = el('div', { class: 'card' },
    el('div', { class: 'filters' },
      el('div', {}, el('div', { class: 'f muted', style: null }, el('b', {}, 'Date received')),
        el('div', { class: 'seg', role: 'group', 'aria-label': 'Date received' },
          rangeBtn('today', 'Today'), rangeBtn('7d', 'Last 7 days'), rangeBtn('30d', 'Last 30 days'), rangeBtn('custom', 'Custom range'))),
      q.range === 'custom' && el('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); set({ range: 'custom', from: fromI.value, to: toI.value }); } },
        el('label', { class: 'f', for: 'from' }, 'From', fromI), el('label', { class: 'f', for: 'to' }, 'To', toI),
        el('button', { class: 'btn out', type: 'submit' }, 'Apply')),
      el('form', { class: 'row', role: 'search', onsubmit: (e) => { e.preventDefault(); set({ q: search.value.trim().toUpperCase() }); } },
        el('label', { class: 'f', for: 'refsearch' }, 'Search by order reference', search),
        el('button', { class: 'btn out', type: 'submit' }, 'Search'),
        q.q && el('button', { class: 'btn link', type: 'button', onclick: () => set({ q: null }) }, 'Clear')),
      el('label', { class: 'f', for: 'sort' }, 'Sort', sortSel)));

  let body;
  if (err) body = message({ kind: 'err', text: err });
  else if (!data) body = el('p', { class: 'muted' }, 'Choose a start and end date, then press Apply.');
  else if (!data.configured) body = message({ kind: 'warn', text: 'No processing target has been set, so no order can be counted as delayed. A manager or admin sets it in Settings.' });
  else {
    const rangeText = data.range.from === data.range.to ? fmtDate(data.range.from) : `${fmtDate(data.range.from)} to ${fmtDate(data.range.to)}`;
    body = el('div', {},
      el('p', { class: 'count' }, el('b', {}, data.total), ` delayed ${data.total === 1 ? 'order' : 'orders'} received ${rangeText}${q.q ? `, reference starting "${q.q}"` : ''}`),
      el('div', { class: 'tablewrap' },
        el('table', {},
          el('thead', {}, el('tr', {}, ['Order ref', 'Patient', 'Received', 'Status', 'Time since received', 'Over target', 'Reason for delay', ''].map((h) => el('th', { scope: 'col' }, h)))),
          el('tbody', {}, data.rows.length ? data.rows.map((r) => el('tr', {},
            el('td', { class: 'mono' }, el('b', {}, r.reference)),
            el('td', { class: 'num' }, r.patient),
            el('td', { class: 'num' }, fmtDateTime(r.receivedAt)),
            el('td', {}, pill(STATUS_KEY[r.status], r.status)),
            el('td', { class: 'num' }, fmtDur(r.elapsedMinutes)),
            el('td', { class: 'num over' }, `+${fmtDur(r.overMinutes)}`),
            el('td', {}, r.delayReason || el('span', { class: 'muted' }, 'Not recorded')),
            el('td', {}, el('a', { class: 'btn out sm', href: `#/order/${r.reference}` }, 'View'))))
            : el('tr', {}, el('td', { colspan: 8, class: 'empty' }, 'No delayed orders for this filter.'))))),
      data.pages > 1 && el('div', { class: 'pager' },
        el('button', { class: 'btn out sm', type: 'button', disabled: data.page <= 1, onclick: () => go(hrefWith('/delayed', { ...q, page: data.page - 1 })) }, '← Previous'),
        el('span', {}, `Page ${data.page} of ${data.pages}`),
        el('button', { class: 'btn out sm', type: 'button', disabled: data.page >= data.pages, onclick: () => go(hrefWith('/delayed', { ...q, page: data.page + 1 })) }, 'Next →')));
  }

  mount(shell('delayed',
    el('h1', {}, 'Delayed Orders – Action Required'),
    el('p', { class: 'sub' }, data?.configured
      ? `Orders not yet ready for collection that have taken longer than the processing target of ${fmtDur(data.targetMinutes)} of working time. Times count working hours only.`
      : 'Orders not yet ready for collection that have taken longer than the processing target.'),
    filters, body));
}

// ---------- sliding tables: more detail columns, scrolled left and right ----------
function slideTable(table) {
  table.classList.add('wide');
  const box = el('div', { class: 'tablewrap slide', tabindex: '0', 'aria-label': 'Table, slide left and right for more details' }, table);
  const left = el('button', { class: 'slidebtn', type: 'button', 'aria-label': 'Slide table left', onclick: () => box.scrollBy({ left: -340, behavior: 'smooth' }) }, '◀');
  const right = el('button', { class: 'slidebtn', type: 'button', 'aria-label': 'Slide table right', onclick: () => box.scrollBy({ left: 340, behavior: 'smooth' }) }, '▶');
  const bar = el('div', { class: 'slidebar' }, el('span', { class: 'muted' }, 'Slide for more details'), left, right);
  const update = () => {
    const max = box.scrollWidth - box.clientWidth;
    bar.hidden = max <= 2;
    left.disabled = box.scrollLeft <= 2;
    right.disabled = box.scrollLeft >= max - 2;
  };
  box.addEventListener('scroll', update, { passive: true });
  window.addEventListener('resize', update);
  requestAnimationFrame(update);
  return el('div', { class: 'slider' }, bar, box);
}

// Date helpers in South African time, as YYYY-MM-DD
const sastToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(Date.now());
const addDaysIso = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
function monthBounds(ym) {
  const [y, m] = ym.split('-').map(Number);
  return { from: `${ym}-01`, to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) };
}
/** Cancelled-date filter -> { from, to } (or nothing for "All"). */
function cancelledRange(q) {
  const today = sastToday();
  switch (q.cr) {
    case 'all': return {};
    case 'week': { const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); return { from: addDaysIso(today, -((dow + 6) % 7)), to: today }; }
    case 'lastmonth': { const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1); return monthBounds(d.toISOString().slice(0, 7)); }
    case 'pick': return q.m ? monthBounds(q.m) : null;
    case 'custom': return q.from && q.to ? { from: q.from, to: q.to } : null;
    default: return { from: `${today.slice(0, 7)}-01`, to: today }; // this month
  }
}

// ---------- active and cancelled orders ----------
async function viewOrders(params) {
  const q = { status: params.get('status') || '', q: params.get('q') || '', page: params.get('page') || '1',
    cr: params.get('cr') || '', m: params.get('m') || '', from: params.get('from') || '', to: params.get('to') || '' };
  const cancelled = q.status === 'cancelled';
  const uncollected = q.status === 'uncollected';
  const range = cancelled ? cancelledRange(q) : {};
  let data = null;
  if (range) {
    const query = { status: q.status, q: q.q, page: q.page, from: range.from, to: range.to };
    data = await api('GET', `/api/orders?${new URLSearchParams(Object.entries(query).filter(([, v]) => v)).toString()}`);
  }
  const set = (c) => go(hrefWith('/orders', { ...q, page: null, ...c }));
  const tab = (v, l) => el('button', { type: 'button', 'aria-pressed': String(q.status === v), onclick: () => set({ status: v || null, cr: null, m: null, from: null, to: null }) }, l);
  const search = el('input', { type: 'text', id: 'refsearch', value: q.q, maxlength: 6, class: 'mono', autocomplete: 'off' });

  // Cancelled-date filter (only on the Cancelled tab)
  let dateFilter = null;
  if (cancelled) {
    const cr = q.cr || 'month';
    const rb = (v, l) => el('button', { type: 'button', 'aria-pressed': String(cr === v), onclick: () => set({ cr: v, m: null, from: null, to: null }) }, l);
    const month = el('input', { type: 'month', id: 'cmonth', value: q.m || sastToday().slice(0, 7), max: sastToday().slice(0, 7) });
    const fromI = el('input', { type: 'date', id: 'cfrom', value: q.from });
    const toI = el('input', { type: 'date', id: 'cto', value: q.to });
    dateFilter = el('div', { class: 'filters', style: null },
      el('div', {}, el('div', { class: 'f muted' }, el('b', {}, 'Cancelled')),
        el('div', { class: 'seg', role: 'group', 'aria-label': 'Cancelled date' },
          rb('week', 'This week'), rb('month', 'This month'), rb('lastmonth', 'Last month'), rb('pick', 'Pick a month'), rb('custom', 'Custom range'), rb('all', 'All'))),
      cr === 'pick' && el('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); set({ cr: 'pick', m: month.value }); } },
        el('label', { class: 'f', for: 'cmonth' }, 'Month', month), el('button', { class: 'btn out', type: 'submit' }, 'Show')),
      cr === 'custom' && el('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); set({ cr: 'custom', from: fromI.value, to: toI.value }); } },
        el('label', { class: 'f', for: 'cfrom' }, 'From', fromI), el('label', { class: 'f', for: 'cto' }, 'To', toI),
        el('button', { class: 'btn out', type: 'submit' }, 'Apply')));
  }

  const heads = cancelled
    ? ['Order ref', 'Patient', 'Received', 'Cancelled on', 'Cancelled by', 'Reason cancelled', 'Service area', '']
    : uncollected
      ? ['Order ref', 'Patient', 'Received', 'Ready since', 'Days on the shelf', 'Status', 'Collection date', 'Service area', '']
      : ['Order ref', 'Patient', 'Received', 'Status', 'Working time so far', 'Collection date', 'Service area', 'Reason for delay', ''];
  const row = (r) => el('tr', {},
    el('td', { class: 'mono' }, el('b', {}, r.reference)),
    el('td', { class: 'num' }, r.patient),
    el('td', { class: 'num' }, fmtDateTime(r.receivedAt)),
    ...(uncollected
      ? [el('td', { class: 'num' }, r.readyAt ? fmtDateTime(r.readyAt) : '—'),
        el('td', { class: 'num over' }, r.daysOnShelf == null ? '—' : `${r.daysOnShelf} days`),
        el('td', {}, pill(r.status, r.statusLabel)), el('td', { class: 'num' }, fmtDate(r.collectionDate)), el('td', {}, r.serviceArea || '—')]
      : cancelled
      ? [el('td', { class: 'num' }, r.cancelledAt ? fmtDateTime(r.cancelledAt) : '—'), el('td', {}, r.cancelledBy || '—'),
        el('td', { class: 'wrapcell' }, r.cancelReason || '—'), el('td', {}, r.serviceArea || '—')]
      : [el('td', {}, pill(r.status, r.statusLabel)), el('td', { class: 'num' }, r.elapsedMinutes == null ? '—' : fmtDur(r.elapsedMinutes)),
        el('td', { class: 'num' }, fmtDate(r.collectionDate)), el('td', {}, r.serviceArea || '—'),
        el('td', { class: 'wrapcell' }, r.delayReason || el('span', { class: 'muted' }, '—'))]),
    el('td', {}, el('a', { class: 'btn out sm', href: `#/order/${r.reference}` }, 'Open')));
  const rangeText = cancelled && range && range.from
    ? ` cancelled ${range.from === range.to ? fmtDate(range.from) : `${fmtDate(range.from)} to ${fmtDate(range.to)}`}`
    : '';

  mount(shell('orders',
    el('h1', {}, cancelled ? 'Cancelled orders' : uncollected ? 'Not collected' : 'Active orders'),
    el('p', { class: 'sub' }, cancelled
      ? 'Most recently cancelled first. Filter by date or month, and open an order to see the full history.'
      : uncollected
        ? 'Orders on the shelf for more than 14 days since they were marked ready, longest first. Cancel them or take them off the shelf.'
        : 'Orders that are not collected or cancelled yet, oldest first. Open an order to change its status.'),
    el('div', { class: 'card filters' },
      el('div', { class: 'seg', role: 'group', 'aria-label': 'Status' }, tab('', 'All active'), tab('to_prepare', 'To prepare'), tab('preparing', 'Preparing'), tab('ready', 'Ready'), tab('uncollected', 'Not collected (14+ days)'), tab('cancelled', 'Cancelled')),
      el('form', { class: 'row', role: 'search', onsubmit: (e) => { e.preventDefault(); set({ q: search.value.trim().toUpperCase() }); } },
        el('label', { class: 'f', for: 'refsearch' }, 'Order reference', search), el('button', { class: 'btn out', type: 'submit' }, 'Search'))),
    dateFilter && el('div', { class: 'card' }, dateFilter),
    !data
      ? el('p', { class: 'muted' }, q.cr === 'pick' ? 'Choose a month, then press Show.' : 'Choose a start and end date, then press Apply.')
      : el('div', {},
        el('p', { class: 'count' }, el('b', { style: null }, data.total), ` ${cancelled ? 'cancelled ' : ''}${data.total === 1 ? 'order' : 'orders'}${rangeText}`),
        slideTable(el('table', {},
          el('thead', {}, el('tr', {}, heads.map((h) => el('th', { scope: 'col' }, h)))),
          el('tbody', {}, data.rows.length ? data.rows.map(row)
            : el('tr', {}, el('td', { colspan: heads.length, class: 'empty' }, cancelled ? 'No cancelled orders for this period.' : uncollected ? 'Nothing has been on the shelf for more than 14 days.' : 'No orders here.'))))),
        data.pages > 1 && el('div', { class: 'pager' },
          el('button', { class: 'btn out sm', type: 'button', disabled: data.page <= 1, onclick: () => go(hrefWith('/orders', { ...q, page: data.page - 1 })) }, '← Previous'),
          el('span', {}, `Page ${data.page} of ${data.pages}`),
          el('button', { class: 'btn out sm', type: 'button', disabled: data.page >= data.pages, onclick: () => go(hrefWith('/orders', { ...q, page: data.page + 1 })) }, 'Next →')))));
}

// ---------- order details ----------
async function viewOrder(ref) {
  let o;
  try { o = await api('GET', `/api/orders/${encodeURIComponent(ref)}`); }
  catch (ex) {
    if (ex.status === 401) return;
    mount(shell('orders', el('h1', {}, 'Order not found'), message({ kind: 'err', text: ex.message }), el('a', { href: '#/orders' }, '← Back to active orders')));
    return;
  }
  const box = el('div');
  const reasonInput = el('textarea', { id: 'reason', maxlength: 300 }, o.delayReason || '');
  const cancelReason = el('input', { type: 'text', id: 'cancelReason', maxlength: 200, placeholder: 'Why is it being cancelled?' });
  async function move(to) {
    try {
      if (to === 'cancelled' && cancelReason.value.trim().length < 3) throw new Error('Type the reason for cancelling first.');
      await api('POST', `/api/orders/${o.reference}/status`, { from: o.status, to, reason: to === 'cancelled' ? cancelReason.value.trim() : undefined });
      flash = { kind: 'ok', text: `Order ${o.reference} is now: ${o.nextStatuses.find((s) => s.status === to).label}.` };
      render();
    } catch (ex) { if (ex.status !== 401) box.replaceChildren(message({ kind: 'err', text: ex.message })); }
  }
  const closed = ['collected', 'cancelled'].includes(o.status);
  mount(shell('orders',
    el('p', {}, el('a', { href: '#/orders', onclick: (e) => { e.preventDefault(); if (!nav.back()) go('#/orders'); } }, '← Back')),
    el('h1', {}, 'Order ', el('span', { class: 'mono' }, o.reference), ' ', pill(o.status, o.statusLabel)),
    box,
    o.delayed && message({ kind: 'err', text: `Delayed: ${fmtDur(o.elapsedMinutes)} of working time since it was received, ${fmtDur(o.overMinutes)} over the ${fmtDur(o.targetMinutes)} target.` }),
    el('div', { class: 'card' }, el('div', { class: 'facts' },
      el('div', {}, el('span', {}, 'Patient'), el('b', {}, o.patient.name)),
      el('div', {}, el('span', {}, 'Date of birth'), el('b', {}, fmtDate(o.patient.dob))),
      el('div', {}, el('span', {}, 'File number'), el('b', {}, o.patient.fileNumber || '—')),
      el('div', {}, el('span', {}, 'Cellphone'), el('b', {}, o.patient.cellphone || '—')),
      el('div', {}, el('span', {}, 'Received (server time)'), el('b', {}, fmtDateTime(o.receivedAt))),
      el('div', {}, el('span', {}, 'Working time since received'), el('b', {}, o.elapsedMinutes == null ? 'Stopped (ready, collected or cancelled)' : fmtDur(o.elapsedMinutes))),
      el('div', {}, el('span', {}, 'Collection date'), el('b', {}, fmtDate(o.collectionDate))),
      el('div', {}, el('span', {}, 'Service area'), el('b', {}, o.serviceArea || '—')),
      o.cancelReason && el('div', {}, el('span', {}, 'Reason cancelled'), el('b', {}, o.cancelReason)))),
    !closed && el('div', { class: 'card' },
      el('h2', {}, 'Change status'),
      el('div', { class: 'actions' }, o.nextStatuses.filter((s) => s.status !== 'cancelled').map((s) =>
        el('button', { class: 'btn pri', type: 'button', onclick: () => move(s.status) }, `Move to: ${s.label}`))),
      o.nextStatuses.some((s) => s.status === 'cancelled') && el('div', { class: 'row', style: null },
        el('label', { class: 'f', for: 'cancelReason', style: null }, 'Cancel this order', cancelReason),
        el('button', { class: 'btn danger', type: 'button', onclick: () => move('cancelled') }, 'Cancel order'))),
    !closed && el('form', { class: 'card', onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api('POST', `/api/orders/${o.reference}/delay-reason`, { reason: reasonInput.value.trim() });
        flash = { kind: 'ok', text: 'Reason for delay saved.' };
        render();
      } catch (ex) { if (ex.status !== 401) box.replaceChildren(message({ kind: 'err', text: ex.message })); }
    } },
    el('h2', {}, 'Reason for delay'),
    el('label', { class: 'f', for: 'reason' }, 'What is holding this order up? Do not write medicine names.', reasonInput),
    el('p'), el('button', { class: 'btn out', type: 'submit' }, 'Save reason')),
    !closed ? null : o.delayReason && el('div', { class: 'card' }, el('h2', {}, 'Reason for delay'), el('p', {}, o.delayReason)),
    el('h2', {}, 'History'),
    el('div', { class: 'tablewrap' }, el('table', {},
      el('thead', {}, el('tr', {}, ['When (server time)', 'What happened', 'By', 'Note'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, o.history.map((h) => el('tr', {},
        el('td', { class: 'num' }, fmtDateTime(h.at)), el('td', {}, h.action), el('td', {}, h.by), el('td', {}, h.note || ''))))))));
}

// ---------- settings ----------
async function viewSettings() {
  const s = await api('GET', '/api/settings');
  const can = s.canEdit;
  const target = el('input', { type: 'number', id: 'target', min: 0.5, max: 720, step: 0.5, value: s.targetMinutes ? s.targetMinutes / 60 : '', required: true, disabled: !can });
  const open = el('input', { type: 'time', id: 'open', value: s.open, required: true, disabled: !can });
  const close = el('input', { type: 'time', id: 'close', value: s.close, required: true, disabled: !can });
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const dayBoxes = [1, 2, 3, 4, 5, 6, 0].map((d) => el('input', { type: 'checkbox', id: `d${d}`, value: d, checked: s.workDays.includes(d), disabled: !can }));
  const box = el('div');
  mount(shell('settings',
    el('h1', {}, 'Settings'),
    el('p', { class: 'sub' }, can ? 'Only managers and admins can change these. Every change is recorded in the audit log.' : 'Only managers and admins can change these.'),
    box,
    el('form', { onsubmit: async (e) => {
      e.preventDefault();
      try {
        const hours = Number(target.value);
        if (!(hours >= 0.5)) throw new Error('Set a processing target of at least half an hour.');
        await api('POST', '/api/settings', {
          targetMinutes: Math.round(hours * 60),
          open: open.value, close: close.value,
          workDays: dayBoxes.filter((b) => b.checked).map((b) => Number(b.value)),
        });
        flash = { kind: 'ok', text: 'Settings saved.' };
        render();
      } catch (ex) { if (ex.status !== 401) { box.replaceChildren(message({ kind: 'err', text: ex.message })); window.scrollTo(0, 0); } }
    } },
    el('div', { class: 'card' },
      el('h2', {}, 'Processing target'),
      el('p', { class: 'muted' }, 'An order is delayed when it is still To prepare or Preparing after this much working time. There is no national standard built in: set the target your pharmacy has agreed.'),
      el('label', { class: 'f', for: 'target' }, 'Target (working hours)', target)),
    el('div', { class: 'card' },
      el('h2', {}, 'Working hours'),
      el('p', { class: 'muted' }, 'Only time inside these hours counts towards the target (South African time). South African public holidays are built in and never count as working time.'),
      el('div', { class: 'row' }, el('label', { class: 'f', for: 'open' }, 'Opens', open), el('label', { class: 'f', for: 'close' }, 'Closes', close)),
      el('p'),
      el('fieldset', { style: null }, el('legend', {}, 'Working days'),
        dayBoxes.map((b) => el('label', { for: b.id, style: null }, b, ` ${DAYS[Number(b.value)]}  `)))),
    can && el('button', { class: 'btn pri', type: 'submit' }, 'Save settings'))));
}

// ---------- users (admin) ----------
async function viewUsers() {
  const data = await api('GET', '/api/users');
  const box = el('div');
  const act = async (id, body, done) => {
    try {
      await api('POST', `/api/users/${id}`, body);
      flash = { kind: 'ok', text: done };
      render();
    } catch (ex) { if (ex.status !== 401) box.replaceChildren(message({ kind: 'err', text: ex.message })); }
  };
  const nu = { username: el('input', { type: 'text', id: 'nu', maxlength: 40, required: true, autocomplete: 'off' }), name: el('input', { type: 'text', id: 'nn', maxlength: 80, required: true }),
    role: el('select', { id: 'nr' }, ['staff', 'manager', 'admin'].map((r) => el('option', { value: r }, r))), password: el('input', { type: 'password', id: 'np', minlength: 10, required: true, autocomplete: 'new-password' }) };
  mount(shell('users',
    el('h1', {}, 'Users'),
    el('p', { class: 'sub' }, 'Changing someone\'s role, status, password or two-step sign-in signs them out everywhere.'),
    box,
    el('div', { class: 'tablewrap' }, el('table', {},
      el('thead', {}, el('tr', {}, ['Name', 'Username', 'Role', 'Status', 'Two-step', 'Actions'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, data.rows.map((u) => {
        const roleSel = el('select', { 'aria-label': `Role for ${u.name}`, disabled: u.isYou }, ['staff', 'manager', 'admin'].map((r) => el('option', { value: r, selected: u.role === r }, r)));
        roleSel.addEventListener('change', () => act(u.id, { role: roleSel.value }, `Role changed for ${u.name}.`));
        const pw = el('input', { type: 'password', placeholder: 'New password', minlength: 10, autocomplete: 'new-password', 'aria-label': `New password for ${u.name}` });
        return el('tr', {},
          el('td', {}, u.name, u.isYou ? ' (you)' : ''), el('td', { class: 'mono' }, u.username), el('td', {}, roleSel),
          el('td', {}, u.active ? (u.locked ? 'Locked (too many tries)' : 'Active') : 'Deactivated'),
          el('td', {}, u.twoStep ? 'On' : 'Off'),
          el('td', {}, el('div', { class: 'actions' },
            !u.isYou && el('button', { class: 'btn out sm', type: 'button', onclick: () => act(u.id, { active: !u.active }, u.active ? `${u.name} deactivated.` : `${u.name} activated.`) }, u.active ? 'Deactivate' : 'Activate'),
            u.locked && el('button', { class: 'btn out sm', type: 'button', onclick: () => act(u.id, { unlock: true }, `${u.name} unlocked.`) }, 'Unlock'),
            !u.isYou && u.twoStep && el('button', { class: 'btn out sm', type: 'button', onclick: () => act(u.id, { resetTwoStep: true }, `Two-step sign-in reset for ${u.name}. They set it up again at next sign-in.`) }, 'Reset two-step'),
            !u.isYou && el('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); act(u.id, { password: pw.value }, `Password reset for ${u.name}.`); } }, pw, el('button', { class: 'btn out sm', type: 'submit' }, 'Set password')))));
      })))),
    el('form', { class: 'card', style: null, onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api('POST', '/api/users', { username: nu.username.value.trim(), name: nu.name.value.trim(), role: nu.role.value, password: nu.password.value });
        flash = { kind: 'ok', text: `Account created for ${nu.name.value.trim()}. Give them the password in person.` };
        render();
      } catch (ex) { if (ex.status !== 401) box.replaceChildren(message({ kind: 'err', text: ex.message })); }
    } },
    el('h2', {}, 'Add a user'),
    el('div', { class: 'grid2' }, el('label', { class: 'f', for: 'nn' }, 'Full name', nu.name), el('label', { class: 'f', for: 'nu' }, 'Username', nu.username),
      el('label', { class: 'f', for: 'nr' }, 'Role', nu.role), el('label', { class: 'f', for: 'np' }, 'Temporary password (10+ characters)', nu.password)),
    el('p'), el('button', { class: 'btn pri', type: 'submit' }, 'Add user'))));
}

// ---------- audit log ----------
async function viewAudit(params) {
  const p = params.get('page') || '1';
  const data = await api('GET', `/api/audit?page=${encodeURIComponent(p)}&pageSize=50`);
  const showIp = session.user.role === 'admin';
  mount(shell('audit',
    el('h1', {}, 'Audit log'),
    el('p', { class: 'sub' }, 'Every sign-in, permission refusal, order view, status change and settings change. Nobody can edit or delete these entries. Order references are recorded, not patient details.'),
    el('div', { class: 'tablewrap' }, el('table', {},
      el('thead', {}, el('tr', {}, ['When', 'Who', 'Event', 'Detail', showIp && 'IP'].filter(Boolean).map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, data.rows.map((r) => el('tr', {},
        el('td', { class: 'num' }, fmtDateTime(r.at)), el('td', {}, r.user), el('td', { class: 'mono' }, r.event), el('td', {}, r.detail || ''), showIp && el('td', { class: 'mono' }, r.ip || '')))))),
    el('div', { class: 'pager' },
      el('button', { class: 'btn out sm', type: 'button', disabled: data.page <= 1, onclick: () => go(`#/audit?page=${data.page - 1}`) }, '← Newer'),
      el('span', {}, `Page ${data.page} of ${data.pages}`),
      el('button', { class: 'btn out sm', type: 'button', disabled: data.page >= data.pages, onclick: () => go(`#/audit?page=${data.page + 1}`) }, 'Older →'))));
}

// ---------- my account ----------
function viewAccount() {
  const cur = el('input', { type: 'password', id: 'cur', autocomplete: 'current-password', required: true });
  const nxt = el('input', { type: 'password', id: 'nxt', autocomplete: 'new-password', minlength: 10, required: true });
  const box = el('div');
  mount(shell('account',
    el('h1', {}, 'My account'),
    box,
    el('form', { class: 'card', onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api('POST', '/api/password', { current: cur.value, next: nxt.value });
        flash = { kind: 'ok', text: 'Password changed. Your other sessions were signed out.' };
        render();
      } catch (ex) { if (ex.status !== 401) box.replaceChildren(message({ kind: 'err', text: ex.message })); }
    } },
    el('h2', {}, 'Change password'),
    el('div', { class: 'grid2' }, el('label', { class: 'f', for: 'cur' }, 'Current password', cur), el('label', { class: 'f', for: 'nxt' }, 'New password (10+ characters)', nxt)),
    el('p'), el('button', { class: 'btn pri', type: 'submit' }, 'Change password')),
    el('div', { class: 'card' },
      el('h2', {}, 'Two-step sign-in'),
      session.user.twoStep
        ? el('p', {}, 'On. Ask an admin to reset it if you lose your phone.')
        : el('p', {}, 'Off. ', el('a', { href: '#/setup-2step' }, 'Turn it on')))));
}

// ---------- router ----------
async function loadSession() {
  try {
    const r = await fetch('/api/session', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    session = r.ok ? await r.json() : null;
  } catch { session = null; }
}

async function render() {
  const { path, params } = parseHash();
  if (!session) await loadSession();
  try {
    if (!session) return viewLogin();
    if (session.mfa === 'code') return path === '/code' ? viewCode() : go('#/code');
    if (session.mfa === 'setup') return viewSetup2Step(true);
    const role = session.user.role;
    if (path === '/login' || path === '/code') return go('#/dashboard');
    if (path === '/dashboard') return await viewDashboard(params);
    if (path === '/delayed') return await viewDelayed(params);
    if (path === '/orders') return await viewOrders(params);
    if (path.startsWith('/order/')) return await viewOrder(decodeURIComponent(path.slice(7)));
    if (path === '/account') return viewAccount();
    if (path === '/setup-2step') return await viewSetup2Step(false);
    if (path === '/settings' && role !== 'staff') return await viewSettings();
    if (path === '/audit' && role !== 'staff') return await viewAudit(params);
    if (path === '/users' && role === 'admin') return await viewUsers();
    return go('#/dashboard');
  } catch (ex) {
    if (ex.status === 401) return;
    mount(session ? shell('', message({ kind: 'err', text: ex.message })) : el('div', { class: 'center' }, message({ kind: 'err', text: ex.message })));
  }
}

nav.onChange(render);
render();
