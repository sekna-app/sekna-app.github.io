// HEMERA server on Firebase. It answers the two heavy dashboard requests
// (getDashboardData, getMonthCompareData) straight from the Google Sheets. Everything
// else, and these two whenever this server fails, still goes to Apps Script.
const { onRequest } = require('firebase-functions/v2/https');
const { onMessagePublished } = require('firebase-functions/v2/pubsub');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { buildDashboardData, getMonthCompareData, normalizeAccountKey_, buildForecast, setForecast, buildAssumptions, setAssumptions, buildVsLy, buildSearchTerms, buildSearchTermsDaily, buildActionLog, buildCampPerf } = require('./dash');
const { ACCESS, assertAccess, assertAdmin, assertPerm, assertLabView, assertOwner, hasPlatform } = require('./access');
const { fsGet, fsSet, fsAppend, fsList, fsClearList, request, PROJECT_ID } = require('./google');
const { archiveStatus, archiveMove, archiveProgress } = require('./archive');
const tasks = require('./tasks');
const accounts = require('./accounts');
const rest = require('./rest');
const ak = require('./ak');
const notify = require('./notify');

const VERSION = 'server-1';
const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbzjgZ1nXxLTcFdeFCIEznOj2H0XCo9YGUeu1YF2pJdsQiOo_aM-Mn6HxKKNk8peEuM1Ig/exec';
const SERVER_ACCOUNT = 'sekna-server@human-appeal-media-plan.iam.gserviceaccount.com';
const ORIGINS = ['https://sekna-app.web.app', 'https://sekna-app.firebaseapp.com', 'https://sekna-app.github.io'];
// The keep-warm job rebuilds the data every 2 minutes, so people get it ready-made;
// Refresh in the app (forceFresh) still reads the sheets on the spot.
const DASH_CACHE_MS = 150 * 1000;
const WARM_ACCOUNTS = ['usa', 'ar'];
const API_URL = 'https://europe-west2-human-appeal-media-plan.cloudfunctions.net/api';
let lastWarm = 0;
const MONTHS_CACHE_MS = 30 * 60 * 1000;

const started = Date.now();
const stats = { served: 0, errors: 0, lastError: '', lastErrorAt: 0, warmErrors: {} };
const cache = {};

/** One build at a time per key; later callers share it, and the result is kept for ttl. */
function cached(key, ttl, fresh, build) {
  const hit = cache[key];
  if (!fresh && hit && hit.value && Date.now() - hit.at < ttl) return Promise.resolve(hit.value);
  if (hit && hit.pending) return hit.pending;
  const pending = build().then(value => {
    cache[key] = { at: Date.now(), value };
    return value;
  }, err => {
    delete cache[key];
    throw err;
  });
  cache[key] = Object.assign({}, hit, { pending });
  return pending;
}

/* ---------- When the sheets are read (Admin → Server → Reading the sheets) ----------
 * Inside the reading window the data is read from the sheets as before (every 2 minutes).
 * Outside it nothing reads the sheets: everyone gets the last read, kept in Firestore so a
 * restarted server still has it. Refresh in the app always reads the sheet on the spot.
 */
const PREFS_DOC = 'server/app-prefs';
const PREFS_DEFAULT = { cur: { usa: 'USD', ar: 'GBP' }, alert: 120, roas: 40, season: true };
const READ_DOC = 'server/read-window';
const READ_DEFAULT = { on: true, from: '12:50', to: '13:10', tz: 'Asia/Muscat', stopOnData: true, alert: true };
const READ_LOG = 'server/read-log';
let sheetReads = 0; // dashboard builds since the last warm-up (added to this month's count)
let readCache = null;
async function readWindow() {
  if (readCache && Date.now() - readCache.at < 60000) return readCache.v;
  let v = null;
  try { v = await fsGet(READ_DOC); } catch (e) { console.error('Read window: ' + errorText(e)); }
  readCache = { at: Date.now(), v: Object.assign({}, READ_DEFAULT, v || {}) };
  return readCache.v;
}
const toMin = hm => { const m = String(hm || '').match(/^(\d{1,2}):(\d{2})$/); return m ? (+m[1] % 24) * 60 + (+m[2] % 60) : null; };
function localParts(tz, ms) {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'Asia/Muscat', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
  return { day: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}
function inReadWindow(w, now) {
  if (w && w.never) return false;
  if (!w || !w.on) return true;
  const f = toMin(w.from), t = toMin(w.to);
  if (f == null || t == null) return true;
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: w.tz || 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now || Date.now())).forEach(x => { p[x.type] = x.value; });
  const m = +p.hour * 60 + +p.minute;
  return f <= t ? m >= f && m <= t : m >= f || m <= t; // a window can go past midnight
}
// v263 snapshots: each group of sheets has its own read time. 'media' uses the main window (from/to);
// 'terms' (AI Max + ST Performance) and 'camp' keep their own times in w.groups; the Action log ('manual')
// is read only when someone refreshes its page.
const kindGroup = kind => (kind === 'terms' || kind === 'stdaily') ? 'terms' : kind === 'actlog' ? 'manual' : kind === 'camp' ? 'camp' : 'media';
function groupWin(w, g) {
  if (!w || g === 'media') return w;
  if (g === 'manual') return Object.assign({}, w, { on: true, from: '00:00', to: '00:00', never: true });
  return Object.assign({}, w, ((w.groups || {})[g]) || {});
}
const snapDoc = (kind, key) => 'server/snap-' + kind + '-' + key;
async function saveSnap(kind, key, value) {
  try {
    const json = JSON.stringify(value);
    if (json.length > 900000) { console.warn('Snapshot too big to keep: ' + kind + ' ' + key + ' ' + json.length); return; }
    await fsSet(snapDoc(kind, key), { at: Date.now(), v: value });
  } catch (e) { console.error('Snapshot ' + kind + ' ' + key + ': ' + errorText(e)); }
}
/** The dashboard ('dash') or month history ('months') of one account, read from the sheet only when allowed. */
/** The last read, without touching the sheet (memory, then Firestore). */
async function keptData(kind, key) {
  const ck = kind + ':' + key, hit = cache[ck];
  if (hit && hit.value) return { v: hit.value, at: hit.at };
  const snap = await fsGet(snapDoc(kind, key)).catch(() => null);
  if (snap && snap.v) { cache[ck] = { at: snap.at || Date.now(), value: snap.v }; return { v: snap.v, at: snap.at }; }
  return null;
}
async function sheetData(kind, key, force) {
  const ttl = kind === 'dash' ? DASH_CACHE_MS : MONTHS_CACHE_MS;
  const build = () => (kind === 'dash' ? buildDashboardData(key) : kind === 'forecast' ? buildForecast(key) : kind === 'assume' ? buildAssumptions(key) : kind === 'vsly' ? buildVsLy(key) : kind === 'terms' ? buildSearchTerms(key) : kind === 'stdaily' ? buildSearchTermsDaily(key) : kind === 'actlog' ? buildActionLog(key) : kind === 'camp' ? buildCampPerf(key) : getMonthCompareData(key)).then(v => { if (kind === 'dash') sheetReads++; saveSnap(kind, key, v); return v; });
  const ck = kind + ':' + key;
  if (force || inReadWindow(groupWin(await readWindow(), kindGroup(kind)))) return cached(ck, ttl, !!force, build);
  const hit = cache[ck];
  if (hit && hit.value) return hit.value;
  if (hit && hit.pending) return hit.pending;
  const snap = await fsGet(snapDoc(kind, key)).catch(() => null);
  if (snap && snap.v) { cache[ck] = { at: snap.at || Date.now(), value: snap.v }; return snap.v; }
  return cached(ck, ttl, true, build); // nothing kept yet: read once
}

/** The access check and the data are fetched together; nothing is returned unless access is approved. */
async function withAccess(token, dataPromise) {
  const [access, data] = await Promise.allSettled([assertAccess(token), dataPromise]);
  if (access.status === 'rejected') throw access.reason;
  if (await accounts.maintenanceBlocks(access.value.email)) { const e = new Error('SEKNA_MAINTENANCE'); e.access = true; throw e; }
  // v750 Google's numbers only for people with Google Ads on their profile
  if (!(await hasPlatform(access.value.email, 'google'))) { const e = new Error('SEKNA_NO_PLATFORM: Google Ads is not on your profile. Ask the HEMERA admin to add it.'); e.platform = 'google'; throw e; }
  if (data.status === 'rejected') throw data.reason;
  return data.value;
}

const CALLS = {
  /** Alexandra on this server (owner): is it linked to the Alexandra script, and a new link secret. */
  async akLinkState(args) { await assertOwner(args[0]); return ak.state(); },
  async akLink(args) { const a = await assertOwner(args[0]); return ak.link(a.email); },
  /** Alexandra: an admin allowed someone; tell that person. */
  async alexandraAccessGranted([token, email]) {
    await assertAdmin(token);
    const e = String(email || '').toLowerCase().trim();
    if (!/^[^@\s]+@[^@\s]+$/.test(e)) throw new Error('No email.');
    await notify.send({ pushes: [{ email: e, title: 'Alexandra · you are in', body: 'Ibrahim gave you access to Alexandra. Open it and ask her anything.', eventType: 'alexandra' }] });
    const path = 'server/alexandra-requests', doc = (await fsGet(path)) || {};
    if (doc[e]) { delete doc[e]; await fsSet(path, doc); }
    return { ok: true };
  },
  /** Alexandra: someone without access asks for it; the two admins get a notification (at most once an hour per person). */
  async alexandraAccessRequest([token]) {
    const me = await assertAccess(token);
    const email = String(me.email || '').toLowerCase().trim(), who = String(me.name || email).slice(0, 60);
    const path = 'server/alexandra-requests';
    const doc = (await fsGet(path)) || {}, last = (doc[email] && doc[email].at) || 0;
    if (Date.now() - last < 3600000) return { ok: true, again: true };
    doc[email] = { at: Date.now(), name: who };
    await fsSet(path, doc);
    await notify.send({ pushes: ACCESS.ADMIN_EMAILS.map(e => ({ email: e, title: 'Alexandra · access request',
      body: who + ' (' + email + ') asked to use Alexandra. Open Alexandra, tap (i), and allow it under Access requests.', eventType: 'alexandra' })) });
    return { ok: true };
  },
  async getDashboardData(args) {
    const key = normalizeAccountKey_(args[0]);
    return withAccess(args[2], sheetData('dash', key, !!args[1]));
  },
  async getMonthCompareData(args) {
    const key = normalizeAccountKey_(args[0]);
    return withAccess(args[1], sheetData('months', key, false));
  },
  /** Media Plan Lab → Forecast: the month tab (read in the reading window, or now when asked). */
  async getForecast(args) {
    const key = normalizeAccountKey_(args[0]);
    await assertLabView(args[2]);
    return sheetData('forecast', key, !!args[1]);
  },
  /** Performance Snapshots → Search Terms: the AI Max Snapshot of the account. */
  async getSearchTerms(args) {
    const key = normalizeAccountKey_(args[0]);
    return withAccess(args[2], sheetData('terms', key, !!args[1]));
  },
  /** Search Terms → Search Terms Performance: the daily search terms report. */
  async getSearchTermsDaily(args) {
    const key = normalizeAccountKey_(args[0]);
    return withAccess(args[2], sheetData('stdaily', key, !!args[1]));
  },
  /** Search Terms → ST Action: the Daily Action Log. */
  async getActionLog(args) {
    const key = normalizeAccountKey_(args[0]);
    return withAccess(args[2], sheetData('actlog', key, !!args[1]));
  },
  /** Performance Snapshots → Campaign Performance: every campaign day by day (archive + this month's tab). */
  async getCampPerf(args) {
    const key = normalizeAccountKey_(args[0]);
    return withAccess(args[2], sheetData('camp', key, !!args[1]));
  },
  /** Weekly Performance → Last year: the month vs last year tables of the month tab. */
  async getMonthVsLy(args) {
    const key = normalizeAccountKey_(args[0]);
    return withAccess(args[2], sheetData('vsly', key, !!args[1]));
  },
  /** Media Plan Lab → Assumptions: channel economics, weeks and the plan month's index. */
  async getAssumptions(args) {
    const key = normalizeAccountKey_(args[0]);
    await assertLabView(args[2]);
    return sheetData('assume', key, !!args[1]);
  },
  /** Media Plan Lab → Assumptions: writes changed index numbers, then reads both tabs again. */
  async assumeSet(args) {
    const key = normalizeAccountKey_(args[0]);
    await assertPerm(args[2], 'lab');
    await setAssumptions(key, args[1]);
    sheetData('forecast', key, true).catch(() => {});
    return sheetData('assume', key, true);
  },
  /** Media Plan Lab → Forecast: writes the model settings to the tab, then reads it again. */
  async forecastSet(args) {
    const key = normalizeAccountKey_(args[0]);
    await assertPerm(args[2], 'lab');
    await setForecast(key, args[1]);
    sheetData('assume', key, true).catch(() => {}); // the channel mix follows the settings
    return sheetData('forecast', key, true);
  },
  // Media Plan Lab → Close the month (Admin → Permissions → Lab).
  /** Admin → Server → Reading the sheets: when the server reads them, and when it last did. */
  /** Team-wide display settings: each account's currency, the spend alert level and the ROAS drop level. Everyone reads them; only the owner changes them. */
  async appPrefs(args) {
    await assertAccess(args[0]);
    return Object.assign({}, PREFS_DEFAULT, (await fsGet(PREFS_DOC).catch(() => null)) || {});
  },
  async appPrefsSet(args) {
    const me = await assertOwner(args[0]);
    const c = args[1] || {}, cur = v => (v === 'USD' || v === 'GBP' ? v : null), now = Object.assign({}, PREFS_DEFAULT, (await fsGet(PREFS_DOC).catch(() => null)) || {});
    if (c.cur) now.cur = { usa: cur(c.cur.usa) || now.cur.usa, ar: cur(c.cur.ar) || now.cur.ar };
    if (c.alert != null) { const a = Number(c.alert); if (![0, 110, 120, 130, 150].includes(a)) throw new Error('Pick an alert level.'); now.alert = a; }
    if (c.season != null) now.season = c.season !== false;
    // Season loading screens the owner switched off: { thanksgiving: true, ... }
    if (c.splashOff && typeof c.splashOff === 'object') { const keep = {}; Object.keys(c.splashOff).forEach(k => { if (/^[a-z0-9]{2,20}$/.test(k) && c.splashOff[k]) keep[k] = true; }); now.splashOff = keep; }
    // Season cards the owner tuned in Admin → Tools → Season alerts → Cards: picture position and size, emoji and title.
    if (c.card && typeof c.card === 'object') { const keep = {}, num = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
      Object.keys(c.card).forEach(k => { const v = c.card[k]; if (!/^[a-z0-9]{2,20}$/.test(k) || !v || typeof v !== 'object') return;
        // d = desktop look, p = phone look: [x %, y %, size %, shade %]
        const look = a => Array.isArray(a) && a.length === 4 ? [num(a[0], 0, 100, 0), num(a[1], 0, 100, 30), num(a[2], 100, 300, 100), num(a[3], 10, 100, 100)] : null;
        const o = {}; if (look(v.d)) o.d = look(v.d); if (look(v.p)) o.p = look(v.p); if (o.d || o.p) keep[k] = o; });
      now.card = keep; }
    // The gold Latest day: glow around the card and its 3D depth, 0-100 each (owner's sliders under the day).
    if (c.glow && typeof c.glow === 'object') { const n = v => Math.max(0, Math.min(100, Math.round(Number(v) || 0))); now.glow = { g: n(c.glow.g), d: n(c.glow.d) }; }
    // Alexandra's post photos as the owner placed them in her About tab: { postIndex: { x %, y %, z zoom } }
    if (c.akPfix && typeof c.akPfix === 'object') { const keep = {}, f = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n * 100) / 100)) : d; };
      Object.keys(c.akPfix).forEach(k => { const v = c.akPfix[k]; if (!/^\d{1,2}$/.test(k) || !v || typeof v !== 'object') return; keep[k] = { x: f(v.x, 0, 100, 50), y: f(v.y, 0, 100, 12), z: f(v.z, 1, 3, 1) }; });
      now.akPfix = keep; }
    if (c.roas != null) { const r = Number(c.roas); if (![0, 30, 40, 50].includes(r)) throw new Error('Pick a ROAS drop level.'); now.roas = r; }
    now.by = me.email; now.at = Date.now();
    await fsSet(PREFS_DOC, now);
    return now;
  },
  async adminReadWindow(args) {
    await assertAdmin(args[0]);
    const w = await readWindow(), last = {}, now = Date.now();
    WARM_ACCOUNTS.forEach(k => { const h = cache['dash:' + k]; if (h && h.at) last[k] = h.at; });
    const log = (await fsGet(READ_LOG).catch(() => null)) || { days: {}, month: {} };
    const lp = localParts(w.tz, now), mk = lp.day.slice(0, 7);
    const days = Object.keys(log.days || {}).sort().reverse().slice(0, 3).map(d => ({ day: d, usa: (log.days[d].usa || {}).at || 0, ar: (log.days[d].ar || {}).at || 0, alerted: log.days[d].alerted || 0,
      tusa: (log.days[d].t_usa || {}).at || 0, tar: (log.days[d].t_ar || {}).at || 0, cusa: (log.days[d].c_usa || {}).at || 0, car: (log.days[d].c_ar || {}).at || 0 }));
    // If it read all day: every 2 minutes, both accounts, for the days of this month so far.
    const allDay = 720 * WARM_ACCOUNTS.length * +lp.day.slice(8, 10);
    return { window: w, open: inReadWindow(w, now), last, today: lp.day, days, reads: (log.month || {})[mk] || 0, allDay };
  },
  async adminReadWindowSet(args) {
    const me = await assertAdmin(args[0]);
    const c = args[1] || {};
    const tz = ['Africa/Cairo', 'Asia/Muscat', 'Europe/London', 'Asia/Dubai', 'Asia/Riyadh'].indexOf(c.tz) >= 0 ? c.tz : 'Africa/Cairo';
    if (c.on && (toMin(c.from) == null || toMin(c.to) == null)) throw new Error('Pick a start and an end time.');
    const groups = {};
    ['terms', 'camp'].forEach(g => { const x = (c.groups || {})[g]; if (x && toMin(x.from) != null && toMin(x.to) != null) groups[g] = { from: String(x.from), to: String(x.to) }; });
    const v = { on: !!c.on, from: String(c.from || READ_DEFAULT.from), to: String(c.to || READ_DEFAULT.to), tz,
      stopOnData: c.stopOnData !== false, alert: c.alert !== false, groups, by: me.email, at: Date.now() };
    await fsSet(READ_DOC, v);
    readCache = { at: Date.now(), v };
    return { window: v, open: inReadWindow(v) };
  },
  async adminArchiveStatus(args) {
    await assertLabView(args[0]);
    return archiveStatus(args[1]);
  },
  async adminArchiveProgress(args) {
    await assertLabView(args[0]);
    return archiveProgress(args[1]);
  },
  async adminArchiveMove(args) {
    const who = await assertPerm(args[0], 'lab');
    const key = normalizeAccountKey_(args[1]);
    const result = await archiveMove(key, who);
    delete cache['dash:' + key];
    delete cache['months:' + key];
    return result;
  }
};
// Team Tasks, days off and members (tasks.js): Apps Script answers until the admin moves them.
tasks.FNS.forEach(fn => { CALLS[fn] = args => tasks.call(fn, args); });
// Sign-in, approvals, devices and app state (accounts.js): Apps Script answers until the admin moves them.
accounts.FNS.forEach(fn => { CALLS[fn] = args => accounts.call(fn, args); });
// Usage, shares, ideas, plan history, monthly report, web notifications (rest.js): same rule.
rest.FNS.forEach(fn => { CALLS[fn] = args => rest.call(fn, args); });

/* ---------- Switch log (Firestore) ---------- */

const EVENTS = 'server/events';

async function logEvent(b) {
  const who = await assertAccess(b.token);
  const backup = b.kind !== 'firebase';
  const reason = String(b.reason || '').slice(0, 200);
  await fsAppend(EVENTS, { at: Date.now(), name: who.name || '', email: who.email || '',
    server: backup ? 'Backup (Apps Script)' : 'Firebase', reason, device: String(b.device || '').slice(0, 120), id: Math.random().toString(36).slice(2, 10) });
  // Apps Script sends the email (at most one every 3 hours); the log itself stays here.
  if (backup) {
    if (await rest.moved()) await rest.serverSwitchEmail(who, reason).catch(() => {});
    else await appsScriptCall('notifyServerSwitch', [b.token, reason]).catch(() => {});
  }
}

function body(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  const text = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : typeof req.body === 'string' ? req.body : (req.rawBody ? req.rawBody.toString('utf8') : '');
  try { return JSON.parse(text || '{}'); } catch (e) { return {}; }
}

function errorText(err) {
  return String((err && err.message) || err || 'Unknown error').slice(0, 300);
}

/* ---------- Admin: compare this server with Apps Script ---------- */

async function appsScriptCall(fn, args) {
  const res = await fetch(APPS_SCRIPT_URL, { method: 'POST', body: JSON.stringify({ action: 'call', fn, args }), redirect: 'follow' });
  const txt = await res.text();
  let j = null;
  // A Google page instead of data: the script stopped (an error or time out) or its deployment is old.
  try { j = JSON.parse(txt); } catch (e) { const t = (txt.match(/<title>([^<]*)<\/title>/i) || [])[1]; throw new Error('Apps Script sent a page, not data' + (t ? ' (' + t + ')' : '') + '. Its code may be old or it ran out of time.'); }
  if (!j || !j.ok) throw new Error((j && j.error) || 'Apps Script did not answer.');
  return j.result;
}

const SKIP = { generatedAt: 1, generatedAtMs: 1, userEmail: 1 };

function diff(a, b, path, out) {
  if (out.length >= 40) return;
  if (typeof a === 'number' && typeof b === 'number') {
    if (Math.abs(a - b) > 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))) out.push({ path, firebase: a, appsScript: b });
    return;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (a !== b) out.push({ path, firebase: short(a), appsScript: short(b) });
    return;
  }
  if (Array.isArray(a) !== Array.isArray(b)) { out.push({ path, firebase: short(a), appsScript: short(b) }); return; }
  const keys = Array.from(new Set(Object.keys(a).concat(Object.keys(b))));
  for (const k of keys) {
    if (SKIP[k] && !path) continue;
    diff(a[k], b[k], path ? path + '.' + k : k, out);
    if (out.length >= 40) return;
  }
}

function short(v) {
  if (v === undefined) return '(missing)';
  const s = JSON.stringify(v);
  return s && s.length > 120 ? s.slice(0, 117) + '…' : v;
}

async function parity(token, account) {
  const key = normalizeAccountKey_(account);
  const out = {};
  for (const [name, fb, asArgs] of [
    ['getDashboardData', () => buildDashboardData(key), [key, true, token]],
    ['getMonthCompareData', () => getMonthCompareData(key), [key, token]]
  ]) {
    const t0 = Date.now();
    const [mine, theirs] = await Promise.all([
      fb().then(v => ({ v, ms: Date.now() - t0 }), e => ({ error: errorText(e) })),
      appsScriptCall(name, asArgs).then(v => ({ v, ms: Date.now() - t0 }), e => ({ error: errorText(e) }))
    ]);
    const differences = [];
    if (mine.v && theirs.v) diff(mine.v, theirs.v, '', differences);
    out[name] = {
      same: !!(mine.v && theirs.v && !differences.length),
      firebaseMs: mine.ms || null, appsScriptMs: theirs.ms || null,
      firebaseError: mine.error || '', appsScriptError: theirs.error || '',
      differences
    };
  }
  return { account: key, results: out };
}

/* ---------- HTTP ---------- */

// TikTok · Human Appeal US has its own server (functions/tiktok.js) and its own page (/tiktok).
exports.tiktok = require('./tiktok').fn;
// v745 the TikTok daily notice (tiktokDaily) is removed with the ad makers' page

exports.api = onRequest({
  region: 'europe-west2',
  // The Gmail App Password, only once it has been added (the deploy workflow says so).
  ...(notify.MAIL_ON_DEPLOY ? { secrets: [notify.GMAIL_PASSWORD] } : {}),
  serviceAccount: SERVER_ACCOUNT,
  memory: '512MiB',
  cpu: 1,
  concurrency: 20,
  minInstances: 0,
  maxInstances: 5,
  timeoutSeconds: 120,
  invoker: 'public'
}, async (req, res) => {
  const origin = req.get('origin') || '';
  if (ORIGINS.indexOf(origin) >= 0) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET, POST');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.set('Access-Control-Max-Age', '3600');
  }
  res.set('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }

  const route = String(req.path || '/').replace(/\/+$/, '') || '/';
  // v830 the owner's email pictures (public, as any email picture is)
  if (route.startsWith('/epic/') && req.method === 'GET') {
    try { const b = await rest.epicFile(route.slice(6)); if (!b) { res.status(404).type('text/plain').send('Not found'); return; }
      res.set('Cache-Control', 'public, max-age=31536000, immutable'); res.set('Content-Type', 'image/jpeg'); res.send(b); }
    catch (e) { console.error('Email picture: ' + e.message); res.status(500).type('text/plain').send('Error'); }
    return;
  }
  if ((route.startsWith('/report/') || route.startsWith('/lib/')) && req.method === 'GET') {
    try {
      const lib = route.startsWith('/lib/'), f = await rest.reportFile(route.slice(lib ? 5 : 8), lib ? 'reportlib' : 'reports');
      if (!f) { res.status(404).type('text/plain').send('This report link has expired. Open HEMERA to get the latest report.'); return; }
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', 'attachment; filename="' + f.fileName.replace(/"/g, '') + '"');
      res.send(f.bytes);
    } catch (e) { console.error('Report file: ' + e.message); res.status(500).type('text/plain').send('The report could not load. Try again.'); }
    return;
  }
  // Download page stars: one rating per device (1-5); the page shows the real average and count.
  if (route === '/rating') {
    // Each app has its own stars: ?app=aether keeps Aether's apart from HEMERA's.
    const rateApp = String((req.query && req.query.app) || '').toLowerCase();
    const RATE_DOC = rateApp === 'aether' ? 'server/app-rating-aether' : 'server/app-rating';
    const summary = d => { const v = Object.values((d && d.by) || {}).map(Number).filter(n => n >= 1 && n <= 5); return { ok: true, count: v.length, avg: v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length * 10) / 10 : null }; };
    try {
      const d = (await fsGet(RATE_DOC).catch(() => null)) || { by: {} };
      if (req.method === 'POST') {
        const b = body(req), id = String(b.id || ''), st = Math.round(Number(b.stars));
        if (!/^[a-z0-9]{12,40}$/i.test(id) || !(st >= 1 && st <= 5)) { res.status(400).json({ ok: false }); return; }
        d.by = d.by || {}; if (!(id in d.by) && Object.keys(d.by).length >= 5000) { res.json(summary(d)); return; }
        d.by[id] = st; await fsSet(RATE_DOC, d);
      }
      res.json(summary(d));
    } catch (e) { res.status(500).json({ ok: false }); }
    return;
  }
  // Season card look (picture position/size/opacity, title): not private, read by the build to keep it in the code.
  if (route === '/season-cards') { const p = (await fsGet(PREFS_DOC).catch(() => null)) || {}; res.json({ ok: true, card: p.card || {}, glow: p.glow || null }); return; }
  // Alexandra on the server: is it linked, and how the last question went (no secrets, no names)
  if (route === '/ak/notif') { res.set('Cache-Control', 'public, max-age=300'); res.json(await ak.notifGet(req.query && req.query.v === '1')); return; }
  if (route === '/ak/state') { const st = await ak.state(); res.json({ ok: true, linked: st.linked, waiting: st.waiting, at: st.at, last: st.last }); return; }
  // A short stream, to check that answers can arrive word by word
  if (route === '/ak/streamtest') { res.set('Content-Type', 'text/plain; charset=utf-8'); res.set('X-Accel-Buffering', 'no'); if (res.flushHeaders) res.flushHeaders(); for (let i = 0; i < 6; i++) { res.write('part ' + i + ' ' + Date.now() + '\n'); await new Promise(r => setTimeout(r, 400)); } res.end(); return; }
  if (route === '/ping') { res.json({ ok: true, version: VERSION, mail: notify.mailReady() ? 'gmail' : 'apps-script' }); return; }
  if (route === '/warm') {
    // Called by keepWarm. At most once a minute; it only refreshes the shared data.
    if (Date.now() - lastWarm < 60 * 1000) { res.json({ ok: true, skipped: true }); return; }
    lastWarm = Date.now();
    // The owners' usage email: a test once, then on the last evening of each month.
    try { const w0 = await readWindow(), um = await ak.usageMail(w0.tz, notify.sendMail, ACCESS.ADMIN_EMAILS, notify.mailReady); if (um) console.log('Usage mail: ' + JSON.stringify(um)); } catch (e) { console.error('Usage mail: ' + e.message); }
    const done = [], latest = {}, days = {};
    const w = await readWindow(), now = Date.now(), open = inReadWindow(w, now);
    const lp = localParts(w.tz, now), today = lp.day, yesterday = localParts(w.tz, now - 864e5).day;
    const log = (await fsGet(READ_LOG).catch(() => null)) || { days: {}, month: {} };
    const dayLog = log.days[today] = log.days[today] || {};
    let logChanged = false;
    for (const key of WARM_ACCOUNTS) {
      // In the window: read, unless today's data is already in (stop when the data is in).
      // Outside it: the last read (no sheet), so the push checks still see the latest day.
      try {
        const got = dayLog[key] && dayLog[key].at;
        const read = open && !(w.on && w.stopOnData !== false && got);
        const d = read ? await sheetData('dash', key, true) : ((await keptData('dash', key)) || {}).v || await sheetData('dash', key, false);
        if (read) done.push(key);
        latest[key] = d && d.latest; days[key] = d && d.dayPlan; delete stats.warmErrors[key];
        const date = d && d.latest && d.latest.date;
        if (date) {
          dayLog.base = dayLog.base || {};
          if (!dayLog.base[key]) { dayLog.base[key] = date; logChanged = true; }
          // Today's data is in: the sheet has yesterday (or a newer day than this morning).
          if (!got && (date >= yesterday || date !== dayLog.base[key])) {
            dayLog[key] = { at: (cache['dash:' + key] || {}).at || now, date }; logChanged = true;
            // The Media Plan Lab (Forecast and Assumptions tabs) and the month vs last year tables are read again with the new day.
            for (const kind of (w.on ? ['forecast', 'assume', 'vsly'] : ['forecast', 'assume', 'vsly', 'terms', 'stdaily'])) { try { await sheetData(kind, key, true); } catch (e) { console.error('Lab read ' + kind + ' ' + key + ': ' + errorText(e)); } }
          }
        }
      }
      catch (e) {
        // Shown on Admin → Server; USA failing also counts as a server error.
        stats.warmErrors[key] = { error: errorText(e), at: Date.now() };
        if (key === 'usa') { stats.errors++; stats.lastError = errorText(e); stats.lastErrorAt = Date.now(); }
      }
      if (open && done.indexOf(key) >= 0) try { await sheetData('months', key, false); } catch (e) {}
    }
    // v263 Search terms in their own window: read until today's report run is in, then stop for the day.
    const tw = groupWin(w, 'terms');
    if (w.on && inReadWindow(tw, now)) for (const key of WARM_ACCOUNTS) {
      const tk = 't_' + key;
      if (dayLog[tk] && w.stopOnData !== false) continue;
      try {
        const d = await sheetData('terms', key, true);
        try { await sheetData('stdaily', key, true); } catch (e) { console.error('ST daily ' + key + ': ' + errorText(e)); }
        const run = String((d && d.run) || '').slice(0, 10);
        if (!dayLog[tk] && run && run >= yesterday) { dayLog[tk] = { at: now, run }; logChanged = true; }
      } catch (e) { console.error('Terms read ' + key + ': ' + errorText(e)); }
    }
    // Campaign performance in its own window: read until yesterday's rows are in, then stop for the day.
    const cw = groupWin(w, 'camp');
    if (w.on && inReadWindow(cw, now)) for (const key of WARM_ACCOUNTS) {
      const ck2 = 'c_' + key;
      if (dayLog[ck2] && w.stopOnData !== false) continue;
      try {
        const d = await sheetData('camp', key, true);
        const lt = String((d && d.latest) || '');
        if (!dayLog[ck2] && lt && lt >= yesterday) { dayLog[ck2] = { at: now, date: lt }; logChanged = true; }
      } catch (e) { console.error('Campaign read ' + key + ': ' + errorText(e)); }
    }
    // This month's reads, and the alert when the window is over and a sheet has no new day.
    if (sheetReads) { const mk = today.slice(0, 7); log.month[mk] = (log.month[mk] || 0) + sheetReads; sheetReads = 0; logChanged = true; }
    const t = toMin(w.to), f = toMin(w.from);
    const over = w.on && t != null && f != null && f <= t && lp.min > t;
    const missing = WARM_ACCOUNTS.filter(k => !(dayLog[k] && dayLog[k].at));
    if (over && w.alert !== false && missing.length && !dayLog.alerted) {
      dayLog.alerted = now; logChanged = true;
      const names = missing.map(k => (k === 'ar' ? 'AR' : 'USA')).join(' and ');
      try {
        await notify.send({ pushes: ACCESS.ADMIN_EMAILS.map(email => ({ email, title: 'No new data today · ' + names,
          body: 'The ' + names + ' sheet had no new day by ' + w.to + '. The sheet script may not have run.', eventType: 'read_alert' })) });
      } catch (e) { console.error('Read alert: ' + errorText(e)); }
    }
    if (logChanged) {
      Object.keys(log.days).sort().slice(0, -3).forEach(k => { delete log.days[k]; }); // only the last 3 days are kept
      Object.keys(log.month).sort().slice(0, -6).forEach(k => { delete log.month[k]; });
      await fsSet(READ_LOG, log).catch(e => console.error('Read log: ' + errorText(e)));
    }
    // New day / team message / app version notifications (after the rest moved here).
    let pushed = null;
    try { pushed = await rest.pushChecks(latest, days); } catch (e) { pushed = { error: errorText(e) }; console.error('Push checks: ' + errorText(e)); }
    // The 9 AM Cairo backup push rides on this check (no schedule of its own).
    try { const m = await tasks.morningPushIfDue(); if (m) pushed = Object.assign({}, pushed, { morning: m }); } catch (e) { console.error('Morning push: ' + errorText(e)); }
    try { await rest.fxRefreshIfDue(); } catch (e) { console.error('Rates: ' + errorText(e)); }
    // Kept for /diag/push: the latest day seen per account, and what the check did with it.
    stats.lastPush = { at: Date.now(), seen: Object.fromEntries(Object.entries(latest).map(([k, v]) => [k, v && v.date])), pushed };
    if (pushed && Object.keys(pushed).some(k => k !== 'skipped' && k !== 'error')) stats.lastPushSent = stats.lastPush;
    res.json({ ok: true, warmed: done, pushed });
    return;
  }
  if (route === '/diag/push') {
    // Can this server send notifications itself? validate_only: nothing reaches any phone.
    const out = {};
    try {
      const r = await request(`https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`, { method: 'POST',
        data: { validate_only: true, message: { topic: 'sekna-diag', data: { title: 'check' } } } });
      out.fcm = r && r.name ? 'ok' : 'unexpected';
    } catch (e) { out.fcm = String((e.response && e.response.status) || '') + ' ' + errorText(e).slice(0, 160); }
    out.lastCheck = stats.lastPush || null;
    out.lastSent = stats.lastPushSent || null;
    try { const st = await rest.pushState(); out.stored = st; } catch (e) { out.stored = errorText(e); }
    res.json({ ok: true, result: out });
    return;
  }
  if (route === '/review' && req.method === 'GET') {
    // The page the admin opens from an access request email (approve / deny / revoke).
    try { res.set('Content-Type', 'text/html; charset=utf-8').send(await accounts.reviewPage(req.query || {})); }
    catch (err) { res.status(500).send('Something went wrong. Please try again.'); }
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only.' }); return; }

  const b = body(req);
  try {
    // Alexandra's questions, answered here word by word (falls back to the Apps Script in the app)
    if (route === '/ak/ask') { const who = await assertAccess(b.token); try { await assertOwner(b.token); who.owner = true; } catch (e) {} // v787 her tools read the campaign tabs of the account open in the app (TikTok's own sheet on the TikTok page), only for people with that platform
      const camp = async () => { const tt = b.plat === 'tiktok', sc = tt && b.acc === 'sc'; if (!(await hasPlatform(who.email, sc ? 'snapchat' : tt ? 'tiktok' : 'google'))) return null; const T = require('./tiktok'); return tt ? ((b.acc === 'ar' && T.ar) || (sc && T.sc) || T).ttCamp(false) : sheetData('camp', normalizeAccountKey_(b.acct || 'usa'), false); };
      await ak.ask(req, res, b, who, { camp }); return; }
    if (route === '/ak/note') { const who = await assertAccess(b.token); res.json(await ak.note(b, who)); return; }
    if (route === '/ak/search') { const who = await assertAccess(b.token); res.json(await ak.search(b, who)); return; }
    if (route === '/ak/tts') { const who = await assertAccess(b.token); if (b.style) { try { await assertOwner(b.token); who.owner = true; } catch (e) { b.style = ''; } } res.json(await ak.tts(b, who)); return; }
    if (route === '/ak/notif-set') { const who = await assertOwner(b.token); res.json(await ak.notifSet(b, who)); return; }
    if (route === '/ak/x') { const who = await assertAccess(b.token); let own = false; try { await assertOwner(b.token); own = true; } catch (e) {} res.json(await ak.xop(b, who, own)); return; }
    if (route === '/ak/live') { const who = await assertAccess(b.token); if (!b.warm) { try { await assertOwner(b.token); who.owner = true; } catch (e) {} } res.json(await ak.live(b, who)); return; }
    if (route === '/ak/voice') { const who = await assertOwner(b.token); res.json(await ak.voice(b, who)); return; }
    if (route === '/call') {
      const fn = String(b.fn || '');
      if (!Object.prototype.hasOwnProperty.call(CALLS, fn)) { res.json({ ok: false, error: 'Unknown request.', fallback: true }); return; }
      const result = await CALLS[fn](Array.isArray(b.args) ? b.args.slice(0, 6) : []);
      stats.served++;
      // Which parts already live here, so the app never falls back to an out-of-date copy.
      const moved = await Promise.all([tasks.moved(), accounts.accessMovedFlag(), rest.moved()]).catch(() => null);
      res.json({ ok: true, result, server: VERSION, moved: moved ? { tasks: moved[0], access: moved[1], rest: moved[2] } : null });
      return;
    }
    if (route === '/event') {
      await logEvent(b);
      res.json({ ok: true, result: { ok: true } });
      return;
    }
    if (route === '/events') {
      await assertAdmin(b.token);
      const list = (await fsList(EVENTS)).sort((x, y) => y.at - x.at).slice(0, 50);
      res.json({ ok: true, result: list });
      return;
    }
    if (route === '/events/clear') {
      await assertAdmin(b.token);
      await fsClearList(EVENTS);
      res.json({ ok: true, result: { ok: true } });
      return;
    }
    if (route === '/status') {
      await assertAdmin(b.token);
      let billing = null, billingError = '';
      try { billing = await fsGet('server/billing'); } catch (e) { billingError = errorText(e); }
      res.json({ ok: true, result: {
        version: VERSION, region: 'europe-west2', now: Date.now(), startedAt: started,
        served: stats.served, errors: stats.errors, lastError: stats.lastError, lastErrorAt: stats.lastErrorAt, warmErrors: stats.warmErrors,
        billing, billingError
      } });
      return;
    }
    if (route === '/parity') {
      await assertAdmin(b.token);
      res.json({ ok: true, result: await parity(b.token, b.account) });
      return;
    }
    res.status(404).json({ ok: false, error: 'Not found.' });
  } catch (err) {
    const text = errorText(err);
    if (err && err.access) { res.json({ ok: false, error: text, access: true }); return; }
    const refusal = !(err && err.response) && /^(Error: )?(SEKNA_|Please |This |Choose |Give |Pick |Only |Unknown |That code|Too many|A code was|Revoke or deny|Already|Sign-in already|Team Tasks already|The report|The month|The media plan|There is no one|Your own device)/.test(text);
    if (!refusal) { stats.errors++; stats.lastError = text; stats.lastErrorAt = Date.now(); }
    console.error(route, text);
    res.json({ ok: false, error: text, fallback: true });
  }
});

/* ---------- Monthly limit ----------
 * The "HEMERA cap" budget ($3) posts the month's cost to the sekna-budget topic a few
 * times a day. The cost is kept for Admin → Server; at the limit, billing is switched
 * off for this project, Firebase stops, and the app carries on with Apps Script.
 */
exports.monthlyLimit = onMessagePublished({
  topic: 'sekna-budget',
  region: 'europe-west2',
  serviceAccount: SERVER_ACCOUNT,
  memory: '256MiB',
  maxInstances: 1,
  retry: false
}, async event => {
  const m = event.data.message;
  let msg = m.json;
  if (!msg) { try { msg = JSON.parse(Buffer.from(m.data || '', 'base64').toString('utf8')); } catch (e) { msg = {}; } }
  const cost = Number(msg.costAmount) || 0, budget = Number(msg.budgetAmount) || 0;
  const record = { cost, budget, currency: msg.currencyCode || 'USD', at: Date.now(), month: String(msg.costIntervalStart || '').slice(0, 7), stopped: false };
  if (budget > 0 && cost >= budget) {
    record.stopped = true;
    await fsSet('server/billing', record);
    await request(`https://cloudbilling.googleapis.com/v1/projects/${PROJECT_ID}/billingInfo`, { method: 'PUT', data: { billingAccountName: '' } });
    console.warn(`Monthly limit reached (${cost} of ${budget} ${record.currency}): billing switched off.`);
    return;
  }
  await fsSet('server/billing', record);
});

/* ---------- Keep warm ----------
 * Every 2 minutes: wakes the server and rebuilds the USA data, so opening HEMERA does not
 * wait for a cold start or for the sheets. About 22,000 calls a month, inside the free tier.
 */
exports.keepWarm = onSchedule({
  schedule: 'every 2 minutes',
  region: 'europe-west2',
  serviceAccount: SERVER_ACCOUNT,
  memory: '256MiB',
  maxInstances: 1,
  retryCount: 0
}, async () => {
  const res = await fetch(API_URL + '/warm', { method: 'POST', body: '{}', headers: { 'Content-Type': 'text/plain' } });
  if (!res.ok) throw new Error('Warm-up answered ' + res.status);
});

