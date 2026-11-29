(() => {
'use strict';

const cfg = window.APP_CONFIG || {};
const DEMO = !cfg.SUPABASE_URL;
const MEAS = [['waist', 'Waist'], ['hip', 'Hip'], ['chest', 'Chest'], ['arm', 'Arm'], ['thigh', 'Thigh']];
const UNIT = 'inches';

// ====================================================================
// Date helpers — all dates are local calendar dates as "YYYY-MM-DD"
// ====================================================================
const pad = n => String(n).padStart(2, '0');
const toStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const today = () => toStr(new Date());
const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return toStr(d); };
const diffDays = (a, b) => Math.round((parse(b) - parse(a)) / 86400000); // b minus a
const addMonths = (s, n) => {
  const d = parse(s);
  const t = new Date(d.getFullYear(), d.getMonth() + n, 1);
  const last = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate();
  t.setDate(Math.min(d.getDate(), last));
  return toStr(t);
};
const dayNo = (start, date) => diffDays(start, date) + 1;
const weekNo = (start, date) => Math.floor(diffDays(start, date) / 7) + 1;
const weekRange = (start, w) => [addDays(start, (w - 1) * 7), addDays(start, (w - 1) * 7 + 6)];
const nice = s => parse(s).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const niceY = s => parse(s).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

// ====================================================================
// Calculations
// ====================================================================
const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
const sortBy = (arr, k) => [...arr].sort((a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0));
const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function avg7(sorted, date) {
  const from = addDays(date, -6);
  return mean(sorted.filter(x => x.date >= from && x.date <= date).map(x => num(x.kg)));
}

function weightStats(weights, goal) {
  const w = sortBy(weights, 'date');
  if (!w.length) return null;
  const first = w[0], last = w[w.length - 1];
  const change = num(last.kg) - num(first.kg);
  return {
    first, last, change, count: w.length,
    pct: (change / num(first.kg)) * 100,
    avg7: avg7(w, last.date),
    // kg still to go. Works for loss goals (goal below start) and gain goals (goal above start).
    toGoal: goal ? (num(goal) >= num(first.kg) ? num(goal) - num(last.kg) : num(last.kg) - num(goal)) : null,
    gaining: goal ? num(goal) > num(first.kg) : false,
  };
}

function weeklyAverages(weights, start) {
  const groups = new Map();
  for (const x of weights) {
    const wk = weekNo(start, x.date);
    if (!groups.has(wk)) groups.set(wk, []);
    groups.get(wk).push(num(x.kg));
  }
  const rows = [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([week, xs]) => ({
    week, n: xs.length, avg: mean(xs), min: Math.min(...xs), max: Math.max(...xs),
  }));
  rows.forEach((r, i) => { r.delta = i ? r.avg - rows[i - 1].avg : null; });
  return rows;
}

// Photo days: day 1 and day 21 of every month, counted from the client's start date.
// Returns every due date up to and including the first one after `ref`.
function photoSchedule(start, ref) {
  const out = [];
  for (let k = 0; k < 240; k++) {
    const d1 = addMonths(start, k);
    for (const [due, label] of [[d1, `Month ${k + 1} · Day 1`], [addDays(d1, 20), `Month ${k + 1} · Day 21`]]) {
      out.push({ due, label });
      if (due > ref) return out;
    }
  }
  return out;
}

// ====================================================================
// Data layer: Supabase (live) or localStorage (demo)
// ====================================================================
const KEYS = { weights: 'user_id,date', measurements: 'user_id,week' };
const BUCKET = 'progress-photos';

// Shrink photos before upload (max 1280px, JPEG). Saves storage and strips
// hidden location data from phone photos.
async function shrinkPhoto(file, max = 1280, quality = 0.82) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { throw new Error(`Can't read "${file.name}". Please use JPG or PNG photos.`); }
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Could not process photo'))), 'image/jpeg', quality));
}
const blobToDataUrl = b => new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); });
const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function supabaseApi() {
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: { flowType: 'implicit', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  const ok = ({ data, error }) => { if (error) throw error; return data; };
  const asUser = u => (u ? { id: u.id, email: u.email } : null);
  return {
    async currentUser() { const { data } = await sb.auth.getSession(); return asUser(data.session?.user); },
    // setTimeout: Supabase can deadlock if other calls are awaited inside this callback
    onAuth(cb) { sb.auth.onAuthStateChange((_e, s) => { setTimeout(() => cb(asUser(s?.user)), 0); }); },
    async signIn(email) {
      ok(await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } }));
    },
    async signOut() { await sb.auth.signOut(); },
    async isCoach() { return !!ok(await sb.rpc('is_coach')); },
    async getProfile(id) { return ok(await sb.from('profiles').select('*').eq('id', id).maybeSingle()); },
    async saveProfile(row) { ok(await sb.from('profiles').upsert(row, { onConflict: 'id' })); },
    async listProfiles() { return ok(await sb.from('profiles').select('*').order('full_name')); },
    async list(table, uid) {
      const all = [];
      for (let from = 0; ; from += 1000) {
        let q = sb.from(table).select('*').range(from, from + 999);
        if (uid) q = q.eq('user_id', uid);
        const rows = ok(await q);
        all.push(...rows);
        if (rows.length < 1000) return all;
      }
    },
    async upsert(table, row) { ok(await sb.from(table).upsert(row, { onConflict: KEYS[table] })); },
    async remove(table, match) { ok(await sb.from(table).delete().match(match)); },
    // Photos: rows in "photos" + files in the private bucket, shown via 1-hour signed links
    async listPhotos(uid) {
      const rows = ok(await sb.from('photos').select('*').eq('user_id', uid).order('created_at'));
      if (!rows.length) return rows;
      const signed = ok(await sb.storage.from(BUCKET).createSignedUrls(rows.map(r => r.path), 3600));
      const byPath = Object.fromEntries(signed.map(s => [s.path, s.signedUrl]));
      return rows.map(r => ({ ...r, url: byPath[r.path] }));
    },
    async uploadPhoto(uid, due, blob) {
      const path = `${uid}/${due}/${rid()}.jpg`;
      ok(await sb.storage.from(BUCKET).upload(path, blob, { contentType: 'image/jpeg' }));
      const { error } = await sb.from('photos').insert({ user_id: uid, due_date: due, path });
      if (error) { await sb.storage.from(BUCKET).remove([path]); throw error; }
    },
    async deletePhoto(p) {
      ok(await sb.storage.from(BUCKET).remove([p.path]));
      ok(await sb.from('photos').delete().eq('id', p.id));
    },
  };
}

function demoApi() {
  const DB_KEY = 'pt-demo-db-v2', ME_KEY = 'pt-demo-me';
  localStorage.removeItem('pt-demo-db-v1');
  const USERS = [
    { id: 'demo-coach', email: 'coach@demo.test', name: 'You (Coach)', coach: true },
    { id: 'demo-alice', email: 'alice@demo.test', name: 'Alice Tan' },
    { id: 'demo-ben', email: 'ben@demo.test', name: 'Ben Lim' },
    { id: 'demo-chloe', email: 'chloe@demo.test', name: 'Chloe Wong (new, not set up)' },
  ];
  const listeners = [];

  function seed() {
    const t = today();
    const db = { profiles: [], weights: [], measurements: [], photos: [] };
    db.profiles.push({ id: 'demo-coach', email: 'coach@demo.test', full_name: 'Coach', start_date: null, goal_weight: null });
    db.profiles.push({ id: 'demo-chloe', email: 'chloe@demo.test', full_name: null, start_date: null, goal_weight: null });
    // Alice: started 47 days ago, steady loss, logs nearly every day
    const aStart = addDays(t, -46);
    db.profiles.push({ id: 'demo-alice', email: 'alice@demo.test', full_name: 'Alice Tan', start_date: aStart, goal_weight: 62 });
    for (let i = 0; i <= 46; i++) {
      if (i % 9 === 4) continue; // a few missed days
      const kg = 71.8 - i * 0.075 + Math.sin(i * 1.7) * 0.35;
      db.weights.push({ user_id: 'demo-alice', date: addDays(aStart, i), kg: Math.round(kg * 10) / 10 });
    }
    for (let w = 1; w <= 7; w++) {
      db.measurements.push({
        user_id: 'demo-alice', week: w, date: addDays(aStart, (w - 1) * 7),
        waist: 84 - w * 0.7, hip: 101 - w * 0.5, chest: 93 - w * 0.3, arm: 30.5 - w * 0.2, thigh: 58 - w * 0.3,
      });
    }
    // Placeholder "photos" for Alice's past photo days (real photos are uploaded by the coach)
    photoSchedule(aStart, t).filter(p => p.due < addDays(t, -2)).forEach((p, i) => {
      ['Front', 'Side', 'Back'].forEach(view => db.photos.push({
        id: rid(), user_id: 'demo-alice', due_date: p.due, path: placeholderPhoto(view, p.label, i), created_at: new Date().toISOString(),
      }));
    });
    // Ben: started 12 days ago, hasn't logged today, no measurements this week
    const bStart = addDays(t, -11);
    db.profiles.push({ id: 'demo-ben', email: 'ben@demo.test', full_name: 'Ben Lim', start_date: bStart, goal_weight: 80 });
    for (let i = 0; i <= 10; i++) {
      if (i === 5) continue;
      const kg = 88.4 - i * 0.12 + Math.cos(i * 2.1) * 0.4;
      db.weights.push({ user_id: 'demo-ben', date: addDays(bStart, i), kg: Math.round(kg * 10) / 10 });
    }
    db.measurements.push({ user_id: 'demo-ben', week: 1, date: bStart, waist: 98, hip: 104, chest: 105, arm: 35, thigh: 62 });
    return db;
  }

  function placeholderPhoto(view, label, shade) {
    const c = document.createElement('canvas'); c.width = 240; c.height = 320;
    const g = c.getContext('2d');
    g.fillStyle = ['#dbe4f3', '#d5e8dc', '#efe2cf', '#e7d9ef'][shade % 4]; g.fillRect(0, 0, 240, 320);
    g.fillStyle = 'rgba(0,0,0,.18)'; // simple figure
    g.beginPath(); g.arc(120, 70, 28, 0, Math.PI * 2); g.fill();
    g.fillRect(85 + shade * 2, 105, 70 - shade * 4, 120); g.fillRect(90, 225, 25, 75); g.fillRect(125, 225, 25, 75);
    g.fillStyle = '#334'; g.font = 'bold 18px sans-serif'; g.textAlign = 'center';
    g.fillText(view, 120, 30); g.font = '12px sans-serif'; g.fillText(label, 120, 312);
    return c.toDataURL('image/jpeg', 0.7);
  }

  let db = JSON.parse(localStorage.getItem(DB_KEY) || 'null');
  if (!db) { db = seed(); localStorage.setItem(DB_KEY, JSON.stringify(db)); }
  const save = () => localStorage.setItem(DB_KEY, JSON.stringify(db));
  const meUser = () => USERS.find(u => u.id === localStorage.getItem(ME_KEY)) || null;
  // Same rule as the database: your own rows, or everything if you are a coach
  const can = uid => { const me = meUser(); return !!me && (me.coach || me.id === uid); };
  const deny = () => { throw new Error('Not allowed'); };
  const emit = () => listeners.forEach(cb => cb(meUser() && { id: meUser().id, email: meUser().email }));
  const keyFields = t => KEYS[t].split(',');
  const clone = x => JSON.parse(JSON.stringify(x));

  return {
    demoUsers: USERS,
    async currentUser() { const me = meUser(); return me && { id: me.id, email: me.email }; },
    onAuth(cb) { listeners.push(cb); },
    async signIn(id) { localStorage.setItem(ME_KEY, id); emit(); },
    async signOut() { localStorage.removeItem(ME_KEY); emit(); },
    async isCoach() { return !!meUser()?.coach; },
    async getProfile(id) { return can(id) ? clone(db.profiles.find(p => p.id === id) || null) : null; },
    async saveProfile(row) {
      if (!can(row.id)) deny();
      const p = db.profiles.find(x => x.id === row.id);
      if (p) Object.assign(p, row); else db.profiles.push({ ...row });
      save();
    },
    async listProfiles() { return clone(db.profiles.filter(p => can(p.id))); },
    async list(table, uid) { return clone(db[table].filter(r => can(r.user_id) && (!uid || r.user_id === uid))); },
    async upsert(table, row) {
      if (!can(row.user_id)) deny();
      const k = keyFields(table);
      const ex = db[table].find(r => k.every(f => r[f] === row[f]));
      if (ex) Object.assign(ex, row); else db[table].push({ ...row });
      save();
    },
    async remove(table, match) {
      db[table] = db[table].filter(r => !(can(r.user_id) && Object.entries(match).every(([k, v]) => r[k] === v)));
      save();
    },
    async listPhotos(uid) { return this.list('photos', uid).then(rs => rs.map(r => ({ ...r, url: r.path }))); },
    async uploadPhoto(uid, due, blob) {
      if (!meUser()?.coach) deny();
      const row = { id: rid(), user_id: uid, due_date: due, path: await blobToDataUrl(blob), created_at: new Date().toISOString() };
      db.photos.push(row);
      try { save(); } catch { db.photos.pop(); throw new Error('Demo storage is full. Use "Reset demo data" on the sign-in page.'); }
    },
    async deletePhoto(p) {
      if (!meUser()?.coach) deny();
      db.photos = db.photos.filter(r => r.id !== p.id); save();
    },
    reset() { localStorage.removeItem(DB_KEY); db = seed(); save(); },
  };
}

const api = DEMO ? demoApi() : supabaseApi();

// ====================================================================
// UI helpers
// ====================================================================
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n, d = 1) => (n === null || n === undefined || Number.isNaN(n) ? '–' : Number(n).toFixed(d));
const signed = (n, d = 1) => (n === null || n === undefined ? '–' : (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n).toFixed(d));
const cls = n => (n === null || n === undefined || Math.abs(n) < 0.05 ? '' : n < 0 ? 'down' : 'up');
const app = () => $('#app');

let toastTimer;
function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (isError ? ' error' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 5000 : 2200);
}
async function guard(btn, fn) {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (e) { console.error(e); toast(e.message || 'Something went wrong', true); }
  finally { if (btn) btn.disabled = false; }
}

// ====================================================================
// App state, routing
// ====================================================================
const S = { user: null, coach: false, profile: null };
let renderTok = 0;
let chart = null;

async function loadSession(user) {
  S.user = user;
  S.coach = false; S.profile = null;
  if (user) {
    S.coach = await api.isCoach();
    S.profile = await api.getProfile(user.id);
  }
}

function route() { return location.hash.replace(/^#\/?/, '').split('/'); }

function setNav(items) {
  const cur = route()[0] === 'client' ? 'clients' : route()[0];
  $('#nav').innerHTML = items.map(([href, label], i) =>
    `<a href="#/${href}" class="${cur === href || (!cur && i === 0) ? 'active' : ''}">${label}</a>`).join('') +
    (S.user ? '<button id="signout">Sign out</button>' : '');
  const so = $('#signout');
  if (so) so.onclick = () => guard(so, () => api.signOut());
}

async function render() {
  const tok = ++renderTok;
  const live = () => tok === renderTok;
  if (chart) { chart.destroy(); chart = null; }
  try {
    if (!S.user) { setNav([]); return renderLogin(); }
    const [r0, r1] = route();
    if (S.coach) {
      setNav([['clients', 'Clients']]);
      if (r0 === 'client' && r1) return await renderClientDetail(r1, live);
      return await renderCoach(live);
    }
    if (!S.profile?.start_date) { setNav([]); return renderSetup(); }
    setNav([['log', 'Log'], ['progress', 'My progress']]);
    if (r0 === 'progress') return await renderProgress(S.user.id, live, false);
    return await renderLog(live);
  } catch (e) {
    console.error(e);
    if (live()) app().innerHTML = `<div class="card"><h2>Couldn't load</h2><p class="muted">${esc(e.message)}</p></div>`;
  }
}

// ====================================================================
// Screens
// ====================================================================
function renderLogin() {
  if (DEMO) {
    app().innerHTML = `
      <div class="login card">
        <h1>Sign in</h1>
        <p class="sub">Demo mode: pick who to sign in as. In the live version each client signs in with their email.</p>
        <div class="demo-users">
          ${api.demoUsers.map(u => `<button class="btn ${u.coach ? '' : 'secondary'} block" data-id="${u.id}">${esc(u.name)}</button>`).join('')}
        </div>
        <p class="small muted" style="margin-top:16px"><button class="btn ghost" id="reset">Reset demo data</button></p>
      </div>`;
    $$('[data-id]').forEach(b => { b.onclick = () => guard(b, () => api.signIn(b.dataset.id)); });
    $('#reset').onclick = () => { api.reset(); toast('Demo data reset'); };
    return;
  }
  app().innerHTML = `
    <div class="login card">
      <h1>Sign in</h1>
      <p class="sub">Enter your email and we'll send you a sign-in link. No password needed.</p>
      <form id="login-form">
        <label>Email<input type="email" id="email" required autocomplete="email" placeholder="you@email.com"></label>
        <p><button class="btn block" type="submit">Send sign-in link</button></p>
      </form>
      <div id="sent" hidden>
        <p><span class="badge good">Link sent</span></p>
        <p>Check your email (and spam folder) and tap the link. Open it on this same phone or computer.</p>
      </div>
    </div>`;
  $('#login-form').onsubmit = e => {
    e.preventDefault();
    const btn = $('#login-form button');
    guard(btn, async () => {
      await api.signIn($('#email').value.trim());
      $('#login-form').hidden = true; $('#sent').hidden = false;
    });
  };
}

function profileForm(p, { submitLabel }) {
  return `
    <form id="profile-form">
      <div class="row">
        <label>Full name<input type="text" id="pf-name" required value="${esc(p?.full_name || '')}"></label>
      </div>
      <div class="row" style="margin-top:10px">
        <label>Start date (Day 1)<input type="date" id="pf-start" required value="${esc(p?.start_date || today())}"></label>
        <label>Goal weight (kg, optional)<input type="number" id="pf-goal" step="0.1" min="20" max="400" value="${esc(p?.goal_weight ?? '')}"></label>
      </div>
      <p><button class="btn" type="submit">${submitLabel}</button></p>
    </form>`;
}
function readProfileForm(id, email) {
  const goal = $('#pf-goal').value;
  return { id, email, full_name: $('#pf-name').value.trim(), start_date: $('#pf-start').value, goal_weight: goal ? Number(goal) : null };
}

function renderSetup() {
  app().innerHTML = `
    <h1>Welcome!</h1>
    <p class="sub">Quick setup before your first log. Ask your coach if you're not sure of your start date.</p>
    <div class="card">${profileForm(S.profile, { submitLabel: 'Start tracking' })}</div>`;
  $('#profile-form').onsubmit = e => {
    e.preventDefault();
    guard($('#profile-form button'), async () => {
      await api.saveProfile(readProfileForm(S.user.id, S.user.email));
      S.profile = await api.getProfile(S.user.id);
      location.hash = '#/log';
      render();
    });
  };
}

// This week's average vs last week's (weeks counted from the client's start date)
function weekCompare(weights, start, t) {
  const wk = Math.max(1, weekNo(start, t));
  const rows = weeklyAverages(weights, start);
  const cur = rows.find(r => r.week === wk), prev = rows.find(r => r.week === wk - 1);
  return { wk, cur, prev, delta: cur && prev ? cur.avg - prev.avg : null };
}

function weekCard(wc) {
  const { cur, prev, delta } = wc;
  const trend = delta === null ? '' : Math.abs(delta) < 0.05 ? 'Same as last week'
    : delta < 0 ? `Down ${fmt(-delta)} kg from last week` : `Up ${fmt(delta)} kg from last week`;
  return `
    <div class="card week-card">
      <div class="card-head"><h2>This week · Week ${wc.wk}</h2><a class="small" href="#/progress">See full trend →</a></div>
      ${cur ? `
        <div class="week-row">
          <div><div class="k">Average this week</div><div class="big">${fmt(cur.avg)} <small>kg</small></div></div>
          ${prev ? `<div><div class="k">Last week</div><div class="big muted">${fmt(prev.avg)} <small>kg</small></div></div>` : ''}
        </div>
        ${trend ? `<p class="trend ${cls(delta)}">${trend}</p>` : ''}
        <p class="small muted">${cur.n} of 7 days logged this week${cur.n < 7 ? '. Weigh in every day for the most accurate average.' : '. Great consistency!'}</p>`
      : '<p class="empty">Log your weight to see this week\'s average.</p>'}
    </div>`;
}

async function renderLog(live) {
  const uid = S.user.id, p = S.profile, t = today();
  const [weights, meas] = await Promise.all([api.list('weights', uid), api.list('measurements', uid)]);
  if (!live()) return;
  const wk = Math.max(1, weekNo(p.start_date, t));
  const [wFrom, wTo] = weekRange(p.start_date, wk);
  const thisWeek = meas.find(m => m.week === wk);
  const todayW = weights.find(w => w.date === t);
  const started = t >= p.start_date;

  app().innerHTML = `
    <h1>Hi ${esc((p.full_name || '').split(' ')[0])}</h1>
    <p class="sub">${started ? `Day ${dayNo(p.start_date, t)} · Week ${wk}` : `You start on ${niceY(p.start_date)}`}</p>

    <div class="card">
      <div class="card-head"><h2>Today's weight</h2>${todayW ? `<span class="badge good">Logged: ${fmt(todayW.kg)} kg</span>` : '<span class="badge warn">Not logged yet</span>'}</div>
      <form id="w-form">
        <div class="weigh">
          <input type="number" id="w-kg" step="0.1" min="20" max="400" inputmode="decimal" required placeholder="0.0" aria-label="Weight in kg" value="${todayW ? fmt(todayW.kg) : ''}">
          <span class="unit">kg</span>
          <button class="btn" type="submit">${todayW ? 'Update' : 'Save'}</button>
        </div>
        <details class="other-day"><summary>Log a different day</summary>
          <label>Date<input type="date" id="w-date" value="${t}" max="${t}" required></label>
        </details>
      </form>
    </div>

    ${started ? weekCard(weekCompare(weights, p.start_date, t)) : ''}

    <div class="card">
      <div class="card-head"><h2>Weekly measurements · Week ${wk}</h2>${thisWeek ? '<span class="badge good">Done this week</span>' : '<span class="badge warn">Due this week</span>'}</div>
      <p class="small muted" style="margin-top:-4px">${nice(wFrom)} – ${nice(wTo)} · in ${UNIT}. Measure once a week, same time of day.</p>
      <form id="m-form">
        <div class="row">
          ${MEAS.map(([k, l]) => `<label>${l}<input type="number" step="0.1" min="1" max="120" inputmode="decimal" id="m-${k}" value="${thisWeek?.[k] != null ? fmt(thisWeek[k]) : ''}"></label>`).join('')}
        </div>
        <p><button class="btn" type="submit">${thisWeek ? 'Update' : 'Save'} measurements</button></p>
      </form>
    </div>

    <p class="small muted center">Tip: add this page to your phone's home screen so it's one tap every morning.<br>iPhone: Share → Add to Home Screen · Android: ⋮ → Add to Home screen</p>`;

  const byDate = Object.fromEntries(weights.map(w => [w.date, w]));
  $('#w-date').onchange = e => { const w = byDate[e.target.value]; $('#w-kg').value = w ? fmt(w.kg) : ''; };
  $('#w-form').onsubmit = e => {
    e.preventDefault();
    guard($('#w-form button'), async () => {
      const date = $('#w-date').value || t;
      if (date > t) throw new Error("You can't log a future date");
      await api.upsert('weights', { user_id: uid, date, kg: Number($('#w-kg').value) });
      toast(`Saved ${fmt(Number($('#w-kg').value))} kg for ${date === t ? 'today' : nice(date)}`);
      render();
    });
  };
  $('#m-form').onsubmit = e => {
    e.preventDefault();
    const row = { user_id: uid, week: wk, date: t };
    for (const [k] of MEAS) row[k] = num($(`#m-${k}`).value);
    if (MEAS.every(([k]) => row[k] === null)) { toast('Enter at least one measurement', true); return; }
    guard($('#m-form button'), async () => {
      await api.upsert('measurements', row);
      toast('Measurements saved');
      render();
    });
  };
}

function drawChart(canvas, weights) {
  if (!window.Chart || weights.length < 1) { canvas.parentElement.innerHTML = '<p class="empty">Chart will appear once there are weigh-ins.</p>'; return; }
  const w = sortBy(weights, 'date');
  const byDate = Object.fromEntries(w.map(x => [x.date, num(x.kg)]));
  const labels = [];
  for (let d = w[0].date; d <= w[w.length - 1].date; d = addDays(d, 1)) labels.push(d);
  const daily = labels.map(d => byDate[d] ?? null);
  const avg = labels.map(d => { const a = avg7(w, d); return a === null ? null : Math.round(a * 100) / 100; });
  chart = new Chart(canvas, {
    type: 'line',
    data: {
      labels: labels.map(nice),
      datasets: [
        { label: 'Daily weight', data: daily, borderColor: 'rgba(37,99,235,.35)', backgroundColor: 'rgba(37,99,235,.55)', pointRadius: 2.5, borderWidth: 1, spanGaps: true },
        { label: '7-day average', data: avg, borderColor: '#2563eb', borderWidth: 2.5, pointRadius: 0, tension: 0.3, spanGaps: true },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { position: 'bottom', labels: { boxWidth: 12 } }, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${c.parsed.y === null ? '–' : c.parsed.y.toFixed(1)} kg` } } },
      scales: { x: { ticks: { maxTicksLimit: 8 }, grid: { display: false } }, y: { ticks: { callback: v => v + ' kg' } } },
    },
  });
}

function photosSection(photos, start, t, coachMode) {
  const byDue = photos.reduce((m, p) => ((m[p.due_date] ||= []).push(p), m), {});
  const sched = start ? photoSchedule(start, t) : [];
  const labelOf = Object.fromEntries(sched.map(s => [s.due, s.label]));
  const next = sched.find(s => s.due > t);
  const dues = [...new Set([
    ...(coachMode ? sched.filter(s => s.due <= t).map(s => s.due) : []),
    ...Object.keys(byDue),
  ])].sort().reverse();
  const withPhotos = Object.keys(byDue).sort();
  const thumb = (p, del = coachMode) => `
    <div class="thumb" data-view="${esc(p.url)}">
      <img src="${esc(p.url)}" alt="Progress photo" loading="lazy">
      ${del ? `<button class="thumb-del" data-pdel="${p.id}" title="Delete photo" aria-label="Delete photo">×</button>` : ''}
    </div>`;
  const thumbs = list => `<div class="thumbs">${list.map(p => thumb(p)).join('')}</div>`;
  const title = d => labelOf[d] || 'Photos';

  let compare = '';
  if (withPhotos.length >= 2) {
    // Side by side, photo by photo (1st start photo next to 1st latest photo, etc.)
    const a = withPhotos[0], z = withPhotos[withPhotos.length - 1];
    const n = Math.max(byDue[a].length, byDue[z].length);
    let pairs = '';
    for (let i = 0; i < n; i++) {
      pairs += (byDue[a][i] ? thumb(byDue[a][i], false) : '<div></div>') + (byDue[z][i] ? thumb(byDue[z][i], false) : '<div></div>');
    }
    compare = `
      <div class="compare">
        <div class="compare-h">Start · ${esc(title(a))}<span>${niceY(a)}</span></div>
        <div class="compare-h">Latest · ${esc(title(z))}<span>${niceY(z)}</span></div>
        ${pairs}
      </div>`;
  }

  const body = dues.length ? dues.map(d => `
    <div class="photo-day">
      <div class="card-head">
        <div class="what"><strong>${esc(title(d))}</strong> <span class="when">${niceY(d)}</span></div>
        ${coachMode ? `<div class="checks">
          ${byDue[d] ? `<span class="badge good">${byDue[d].length} uploaded</span>` : '<span class="badge bad">Not uploaded yet</span>'}
          <label class="btn secondary btn-sm">Upload<input type="file" accept="image/*" multiple hidden data-up="${d}"></label>
        </div>` : ''}
      </div>
      ${byDue[d] ? thumbs(byDue[d]) : ''}
    </div>`).join('')
    : `<p class="empty">${coachMode ? (start ? 'No photo days yet.' : 'Set a start date first.') : 'Your coach will add your photos here after Day 1 and Day 21.'}</p>`;

  return `
    <div class="card">
      <div class="card-head"><h2>Progress photos</h2>${next ? `<span class="small muted">Next: ${esc(next.label)}, ${nice(next.due)}</span>` : ''}</div>
      ${compare}
      ${compare ? '<h3 class="sub-h">All photo days</h3>' : ''}
      ${body}
    </div>`;
}

// Tap a photo to see it full size
document.addEventListener('click', e => {
  const lb = $('#lightbox');
  const th = e.target.closest('[data-view]');
  if (th && !e.target.closest('[data-pdel]')) { $('img', lb).src = th.dataset.view; lb.hidden = false; return; }
  if (e.target.closest('#lightbox')) { lb.hidden = true; $('img', lb).src = ''; }
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') $('#lightbox').hidden = true; });

async function renderProgress(uid, live, coachMode) {
  const [profile, weights, meas, photos] = await Promise.all([
    api.getProfile(uid), api.list('weights', uid), api.list('measurements', uid), api.listPhotos(uid),
  ]);
  if (!live()) return;
  if (!profile) { app().innerHTML = '<div class="card">Client not found.</div>'; return; }
  const t = today();
  const st = weightStats(weights, profile.goal_weight);
  const start = profile.start_date;
  const weekly = start ? weeklyAverages(weights, start) : [];
  const ms = sortBy(meas, 'week');
  const m0 = ms[0];
  const wc = start ? weekCompare(weights, start, t) : null;
  const recent = sortBy(weights, 'date').reverse();

  const header = coachMode
    ? `<a class="back" href="#/clients">← All clients</a>
       <h1>${esc(profile.full_name || profile.email)}</h1>
       <p class="sub">${esc(profile.email || '')}${start ? ` · Started ${niceY(start)} · Day ${dayNo(start, t)}` : ' · Not set up yet'}</p>`
    : `<h1>My progress</h1><p class="sub">${start ? `Day ${dayNo(start, t)} · Week ${Math.max(1, weekNo(start, t))}` : ''}</p>`;

  app().innerHTML = `
    ${header}
    ${st ? `
    <div class="stats">
      <div class="stat"><div class="k">Starting weight</div><div class="v">${fmt(st.first.kg)}</div><div class="d">kg · ${nice(st.first.date)}</div></div>
      <div class="stat"><div class="k">Latest weight</div><div class="v">${fmt(st.last.kg)}</div><div class="d">kg · ${nice(st.last.date)}</div></div>
      <div class="stat"><div class="k">Total change</div><div class="v ${cls(st.change)}">${signed(st.change)}</div><div class="d">kg · ${signed(st.pct)}%</div></div>
      ${wc?.cur ? `<div class="stat"><div class="k">This week's average</div><div class="v">${fmt(wc.cur.avg)}</div><div class="d ${cls(wc.delta)}">${wc.delta === null ? 'kg' : `${signed(wc.delta)} kg vs last week`}</div></div>`
        : `<div class="stat"><div class="k">7-day average</div><div class="v">${fmt(st.avg7)}</div><div class="d">kg</div></div>`}
      ${profile.goal_weight ? `<div class="stat"><div class="k">To goal (${fmt(profile.goal_weight)} kg)</div><div class="v">${st.toGoal <= 0 ? 'Reached' : fmt(st.toGoal)}</div><div class="d">${st.toGoal <= 0 ? '' : st.gaining ? 'kg to gain' : 'kg to lose'}</div></div>` : ''}
    </div>` : '<div class="card empty">No weigh-ins yet.</div>'}

    <div class="card"><h2>Weight trend</h2><div class="chart-box"><canvas id="chart"></canvas></div></div>

    <div class="card">
      <h2>Weekly averages</h2>
      ${weekly.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Week</th><th>Dates</th><th class="num">Average</th><th class="num">vs last week</th><th class="num">Low</th><th class="num">High</th><th class="num">Weigh-ins</th></tr></thead>
        <tbody>${weekly.slice().reverse().map(r => { const [a, b] = weekRange(start, r.week); return `
          <tr><td>${r.week < 1 ? 'Before start' : 'Week ' + r.week}</td><td class="muted">${nice(a)} – ${nice(b)}</td>
          <td class="num"><strong>${fmt(r.avg)}</strong></td><td class="num ${cls(r.delta)}">${signed(r.delta)}</td>
          <td class="num">${fmt(r.min)}</td><td class="num">${fmt(r.max)}</td><td class="num">${r.n}/7</td></tr>`; }).join('')}
        </tbody></table></div>` : '<p class="empty">No data yet.</p>'}
    </div>

    <div class="card">
      <h2>Measurements (${UNIT})</h2>
      ${ms.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Week</th><th>Date</th>${MEAS.map(([, l]) => `<th class="num">${l}</th>`).join('')}</tr></thead>
        <tbody>${ms.slice().reverse().map(m => `
          <tr><td>Week ${m.week}</td><td class="muted">${nice(m.date)}</td>
          ${MEAS.map(([k]) => { const v = num(m[k]), b = num(m0[k]); const d = v !== null && b !== null && m !== m0 ? v - b : null;
            return `<td class="num">${fmt(v)}${d !== null ? `<span class="delta ${cls(d)}">${signed(d)}</span>` : ''}</td>`; }).join('')}</tr>`).join('')}
        </tbody>
        ${ms.length > 1 ? `<tfoot><tr><th colspan="2">Total change</th>${MEAS.map(([k]) => { const a = num(m0[k]), z = num(ms[ms.length - 1][k]); const d = a !== null && z !== null ? z - a : null; return `<th class="num ${cls(d)}">${signed(d)}</th>`; }).join('')}</tr></tfoot>` : ''}
        </table></div>
        <p class="small muted">Small numbers show the change since the first measurement.</p>` : '<p class="empty">No measurements yet.</p>'}
    </div>

    ${photosSection(photos, start, t, coachMode)}

    ${coachMode ? `
    <div class="card"><h2>Client details</h2>${profileForm(profile, { submitLabel: 'Save details' })}</div>` : ''}

    <div class="card">
      <h2>All weigh-ins</h2>
      ${recent.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Date</th>${start ? '<th>Day</th>' : ''}<th class="num">Weight</th><th class="num">vs previous</th><th></th></tr></thead>
        <tbody>${recent.map((w, i) => { const prev = recent[i + 1]; const d = prev ? num(w.kg) - num(prev.kg) : null; return `
          <tr><td>${niceY(w.date)}</td>${start ? `<td class="muted">${dayNo(start, w.date)}</td>` : ''}<td class="num">${fmt(w.kg)} kg</td>
          <td class="num ${cls(d)}">${signed(d)}</td><td class="num"><button class="btn ghost" data-del="${w.date}" title="Delete">Delete</button></td></tr>`; }).join('')}
        </tbody></table></div>` : '<p class="empty">No weigh-ins yet.</p>'}
    </div>`;

  drawChart($('#chart'), weights);

  $$('[data-del]').forEach(b => {
    b.onclick = () => {
      if (!confirm(`Delete the weigh-in for ${niceY(b.dataset.del)}?`)) return;
      guard(b, async () => { await api.remove('weights', { user_id: uid, date: b.dataset.del }); toast('Deleted'); render(); });
    };
  });
  if (coachMode) {
    $$('input[data-up]').forEach(inp => {
      inp.onchange = () => guard(inp.closest('label'), async () => {
        const files = [...inp.files];
        for (let i = 0; i < files.length; i++) {
          toast(`Uploading photo ${i + 1} of ${files.length}…`);
          await api.uploadPhoto(uid, inp.dataset.up, await shrinkPhoto(files[i]));
        }
        toast(files.length === 1 ? 'Photo uploaded' : `${files.length} photos uploaded`);
        render();
      });
    });
    $$('[data-pdel]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        if (!confirm('Delete this photo? This cannot be undone.')) return;
        guard(b, async () => { await api.deletePhoto(photos.find(p => p.id === b.dataset.pdel)); toast('Photo deleted'); render(); });
      };
    });
    $('#profile-form').onsubmit = e => {
      e.preventDefault();
      guard($('#profile-form button'), async () => {
        await api.saveProfile(readProfileForm(uid, profile.email));
        toast('Details saved');
        render();
      });
    };
  }
}

async function renderClientDetail(uid, live) { return renderProgress(uid, live, true); }

async function renderCoach(live) {
  const [profiles, weights, meas, photos] = await Promise.all([
    api.listProfiles(), api.list('weights'), api.list('measurements'), api.list('photos'),
  ]);
  if (!live()) return;
  const t = today();
  const group = rows => rows.reduce((m, r) => ((m[r.user_id] ||= []).push(r), m), {});
  const W = group(weights), M = group(meas), P = group(photos);

  const clients = profiles.filter(p => p.id !== S.user.id).map(p => {
    const w = W[p.id] || [];
    const st = weightStats(w, p.goal_weight);
    const row = { p, st, setup: !!p.start_date };
    if (p.start_date) {
      row.day = dayNo(p.start_date, t);
      row.week = Math.max(1, weekNo(p.start_date, t));
      row.loggedToday = w.some(x => x.date === t);
      row.measDone = (M[p.id] || []).some(m => m.week === row.week);
      const due = photoSchedule(p.start_date, t).filter(s => s.due <= t).pop();
      const n = due ? (P[p.id] || []).filter(x => x.due_date === due.due).length : 0;
      row.photo = due ? { ...due, n } : null;
      row.photoPending = !!due && !n;
      row.wc = weekCompare(w, p.start_date, t);
    }
    return row;
  }).sort((a, b) => (a.p.full_name || a.p.email || '').localeCompare(b.p.full_name || b.p.email || ''));

  const active = clients.filter(c => c.setup);
  const missing = active.filter(c => !c.loggedToday && c.day >= 1).length;
  const measDue = active.filter(c => !c.measDone && c.day >= 1).length;
  const photoPending = active.filter(c => c.photoPending).length;

  const yn = (v, yes, no) => (v ? `<span class="badge good">${yes}</span>` : `<span class="badge bad">${no}</span>`);
  const photoCell = c => {
    if (!c.photo) return '<span class="muted">–</span>';
    const label = c.photo.label.replace(/^Month (\d+) · /, 'M$1 ');
    return c.photo.n ? `<span class="badge good">${label} ✓</span>` : `<span class="badge bad">${label} to upload</span>`;
  };

  app().innerHTML = `
    <h1>Clients</h1>
    <p class="sub">${niceY(t)}</p>
    <div class="stats">
      <div class="stat"><div class="k">Active clients</div><div class="v">${active.length}</div></div>
      <div class="stat"><div class="k">Not weighed in today</div><div class="v ${missing ? 'up' : ''}">${missing}</div></div>
      <div class="stat"><div class="k">Measurements due this week</div><div class="v">${measDue}</div></div>
      <div class="stat"><div class="k">Photos to upload</div><div class="v">${photoPending}</div></div>
    </div>
    <div class="card">
      ${clients.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Client</th><th class="num">Day</th><th class="num">Latest</th><th class="num">Change</th><th class="num">This week avg</th><th>Today</th><th>Measurements</th><th>Photos</th></tr></thead>
        <tbody>${clients.map(c => c.setup ? `
          <tr class="click" data-go="${c.p.id}">
            <td><strong>${esc(c.p.full_name || c.p.email)}</strong><br><span class="small muted">${esc(c.p.email || '')}</span></td>
            <td class="num">${c.day >= 1 ? c.day : 'Starts ' + nice(c.p.start_date)}</td>
            <td class="num">${c.st ? fmt(c.st.last.kg) + ' kg' : '–'}${c.st ? `<br><span class="small muted">${nice(c.st.last.date)}</span>` : ''}</td>
            <td class="num ${c.st ? cls(c.st.change) : ''}">${c.st ? signed(c.st.change) + ' kg' : '–'}${c.st ? `<br><span class="small">${signed(c.st.pct)}%</span>` : ''}</td>
            <td class="num">${c.wc?.cur ? fmt(c.wc.cur.avg) : '–'}${c.wc?.delta != null ? `<br><span class="small ${cls(c.wc.delta)}">${signed(c.wc.delta)} vs last wk</span>` : ''}</td>
            <td>${c.day >= 1 ? yn(c.loggedToday, 'Logged', 'Missing') : '–'}</td>
            <td>${c.day >= 1 ? yn(c.measDone, `Wk ${c.week} ✓`, `Wk ${c.week} due`) : '–'}</td>
            <td>${photoCell(c)}</td>
          </tr>` : `
          <tr class="click" data-go="${c.p.id}">
            <td><strong>${esc(c.p.full_name || c.p.email)}</strong><br><span class="small muted">${esc(c.p.email || '')}</span></td>
            <td colspan="7"><span class="badge warn">Signed up, not set up yet</span></td>
          </tr>`).join('')}
        </tbody></table></div>` : '<p class="empty">No clients yet. Send them the link to sign up.</p>'}
    </div>`;
  $$('[data-go]').forEach(tr => { tr.onclick = () => { location.hash = '#/client/' + tr.dataset.go; }; });
}

// ====================================================================
// Boot
// ====================================================================
async function boot() {
  $('#brand').textContent = cfg.BRAND || 'Progress Tracker';
  document.title = cfg.BRAND || 'Progress Tracker';
  $('#demo-banner').hidden = !DEMO;
  if (!DEMO && !window.supabase) {
    app().innerHTML = '<div class="card">Could not load the sign-in library. Check your internet connection and reload.</div>';
    return;
  }
  try { await loadSession(await api.currentUser()); }
  catch (e) { console.error(e); toast(e.message, true); }
  window.addEventListener('hashchange', render);
  api.onAuth(async user => {
    if ((user?.id || null) === (S.user?.id || null)) return;
    try { await loadSession(user); } catch (e) { toast(e.message, true); }
    location.hash = user ? (S.coach ? '#/clients' : '#/log') : '';
    render();
  });
  render();
}

// Exposed for tests only
window.__pt = { addMonths, addDays, diffDays, dayNo, weekNo, photoSchedule, weeklyAverages, weightStats, avg7 };

boot();
})();
