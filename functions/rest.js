// The rest of Code.gs on the HEMERA server: usage and share counts, the ideas box, plan history,
// the monthly report email, web notifications, and the "new day" phone notifications.
// Until the admin moves them (adminRestMove), every call is passed to Apps Script.
const { fsGet, fsSet, fsDelete, fsUpdate, fsAppend, fsList, fsSetList, batchGet, a1, sheetMeta } = require('./google');
const { ACCESS, assertAccess, assertAdmin, assertPerm, assertOwner, storeRows, isAdminEmail } = require('./access');
const notify = require('./notify');

const SHEETS = { shares: 'SEKNA Shares', usage: 'SEKNA Usage', plans: 'SEKNA Plan History' };
const TZ = 'Asia/Muscat';
const WEB_PAGE_URL = 'https://sekna-app.web.app';
const REPORT_MAX_BYTES = 15 * 1024 * 1024;
const API_URL = 'https://europe-west2-human-appeal-media-plan.cloudfunctions.net/api';
// The emailed PDF is also kept on the server for a while, so the email's Download button can fetch it.
const REPORT_CHUNK = 600 * 1024, REPORT_KEEP = 8;
async function reportStore(bytes, fileName) {
  const id = require('crypto').randomBytes(18).toString('base64url'), n = Math.ceil(bytes.length / REPORT_CHUNK);
  for (let i = 0; i < n; i++) await fsSet('reports/' + id + '_' + i, { b: bytes.subarray(i * REPORT_CHUNK, (i + 1) * REPORT_CHUNK).toString('base64') });
  await fsSet('reports/' + id, { n, fileName, size: bytes.length, at: Date.now() });
  let old = [];
  await fsUpdate('server/report-files', o => { const ids = ((o && o.ids) || []).concat(id); old = ids.slice(0, Math.max(0, ids.length - REPORT_KEEP)); return { ids: ids.slice(-REPORT_KEEP) }; });
  for (const o of old) { const m = await fsGet('reports/' + o).catch(() => null); for (let i = 0; i < ((m && m.n) || 0); i++) await fsDelete('reports/' + o + '_' + i).catch(() => {}); await fsDelete('reports/' + o).catch(() => {}); }
  return id;
}
/** GET /report/<id> (the email's copy) or /lib/<id> (the library's): the stored PDF as a download. The id is a long random key. */
async function reportFile(id, col) {
  col = col === 'reportlib' ? 'reportlib' : 'reports';
  if (!/^[A-Za-z0-9_-]{24}$/.test(String(id || ''))) return null;
  const m = await fsGet(col + '/' + id);
  if (!m || !m.n) return null;
  const parts = [];
  for (let i = 0; i < m.n; i++) { const c = await fsGet(col + '/' + id + '_' + i); if (!c) return null; parts.push(Buffer.from(c.b, 'base64')); }
  return { bytes: Buffer.concat(parts), fileName: m.fileName || 'HEMERA-Report.pdf' };
}
/** GET /epic/<key>-<d|p|src>-<at>.jpg: an email picture the owner saved. */
async function epicFile(name) {
  const m = /^([a-z]+)-(d|p|src)-(\d+)\.jpg$/.exec(String(name || ''));
  if (!m || notify.EPIC_KEYS.indexOf(m[1]) < 0) return null;
  const doc = await fsGet('emailpic/' + m[1] + '-' + m[2]).catch(() => null);
  return doc && doc.b ? Buffer.from(doc.b, 'base64') : null;
}
// The report library: every month's PDF sent to the team, kept for good (one per account and month;
// sending a month again replaces its copy). Listed in Plan History.
const LIB_DOC = 'server/report-lib';
async function libStore(acc, month, bytes, fileName, pages) {
  const key = require('crypto').randomBytes(18).toString('base64url'), n = Math.ceil(bytes.length / REPORT_CHUNK);
  for (let i = 0; i < n; i++) await fsSet('reportlib/' + key + '_' + i, { b: bytes.subarray(i * REPORT_CHUNK, (i + 1) * REPORT_CHUNK).toString('base64') });
  await fsSet('reportlib/' + key, { n, fileName, size: bytes.length, at: Date.now() });
  let old = null;
  await fsUpdate(LIB_DOC, o => {
    const items = ((o && o.items) || []).filter(x => { if (x.acc === acc && x.month === month) { old = x; return false; } return true; });
    items.push({ acc, month, key, fileName, size: bytes.length, pages, sentAt: Date.now() });
    return { items };
  });
  if (old) { const m = await fsGet('reportlib/' + old.key).catch(() => null); for (let i = 0; i < ((m && m.n) || 0); i++) await fsDelete('reportlib/' + old.key + '_' + i).catch(() => {}); await fsDelete('reportlib/' + old.key).catch(() => {}); }
}
const DOC = {
  mode: 'rest/mode', shareMonths: 'rest/share-months', usageDays: 'rest/usage-days', ideas: 'rest/ideas',
  shares: m => 'rest/shares-' + m, usage: d => 'rest/usage-' + d, plans: k => 'rest/plan-' + k,
  push: 'rest/push', serverMail: 'rest/server-mail', fx: 'rest/fx', fxTime: 'rest/fx-time', reacts: (acc, m) => 'rest/reacts-' + acc + '-' + m, celebrate: 'rest/celebrations', story: (acc, d) => 'rest/story-' + acc + '-' + d
};

const norm = e => String(e || '').trim().toLowerCase();
const esc = notify.esc;
function nameFromEmail(email) {
  const local = String(email || '').split('@')[0];
  const part = local.split(/[._\-+0-9]+/).filter(Boolean)[0] || local;
  return part ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase() : 'there';
}
function parts(ms) {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
  return p;
}
const monthOf = ms => { const p = parts(ms); return `${p.year}-${p.month}`; };
const dayOf = ms => { const p = parts(ms); return `${p.year}-${p.month}-${p.day}`; };
const isoLocal = ms => { if (!ms) return ''; const p = parts(ms); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`; };
const P = s => '<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#4c5464">' + s + '</p>';
const shortId = () => require('crypto').randomBytes(3).toString('hex').toUpperCase().slice(0, 5);
const monthOk = m => (/^\d{4}-\d{2}$/.test(String(m || '')) ? String(m) : monthOf(Date.now()));

async function approvedPeople() {
  const seen = {};
  (await storeRows(true)).forEach(r => { if (r.status === 'Approved' && r.email && !seen[r.email]) seen[r.email] = { email: r.email, name: r.name || nameFromEmail(r.email) }; });
  return Object.keys(seen).map(k => seen[k]);
}

/* ---------- moved yet? ---------- */
let modeCache = null;
async function moved() {
  if (modeCache && Date.now() - modeCache.at < 30000) return modeCache.on;
  const m = await fsGet(DOC.mode);
  modeCache = { at: Date.now(), on: !!(m && m.mode === 'firebase') };
  return modeCache.on;
}

/* ---------- share counts ---------- */
// A from–to range of days (YYYY-MM-DD), up to 92 days; null when it is not a valid range.
function dayRange(r) {
  if (!r || !/^\d{4}-\d{2}-\d{2}$/.test(r.from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(r.to || '')) return null;
  const from = r.from <= r.to ? r.from : r.to, to = r.from <= r.to ? r.to : r.from;
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 92) return null;
  return { from, to };
}
function monthsOf(r) { const out = []; let m = r.from.slice(0, 7); while (m <= r.to.slice(0, 7)) { out.push(m); const y = +m.slice(0, 4), n = +m.slice(5, 7); m = n === 12 ? (y + 1) + '-01' : y + '-' + String(n + 1).padStart(2, '0'); } return out; }
async function shareStats(month, range) {
  const rows = range ? (await Promise.all(monthsOf(range).map(m => fsList(DOC.shares(m))))).reduce((a, l) => a.concat(l), []).filter(r => { const d = dayOf(r.t); return d >= range.from && d <= range.to; })
    : await fsList(DOC.shares(month));
  const people = {}, kinds = {}, days = {};
  // Each person's pages, accounts, days and last share, for the details under their card.
  const mem = await require('./tasks').members().catch(() => ({}));
  rows.forEach(r => {
    const email = r.email || '';
    const p = people[email] = people[email] || { email, name: r.name || nameFromEmail(email), n: 0, kinds: {}, accs: {}, days: {}, last: 0,
      role: (mem[email] || {}).role === 'Head of Media' ? 'CEO' : ((mem[email] || {}).role || ''), avatar: (mem[email] || {}).avatar || 0 };
    p.n++;
    const pk = r.kind || 'other'; p.kinds[pk] = (p.kinds[pk] || 0) + 1;
    if (r.acc) p.accs[r.acc] = (p.accs[r.acc] || 0) + 1;
    const pd = dayOf(r.t); p.days[pd] = (p.days[pd] || 0) + 1;
    if (r.t > p.last) p.last = r.t;
    const k = r.kind || 'other'; kinds[k] = (kinds[k] || 0) + 1;
    const d = dayOf(r.t); days[d] = (days[d] || 0) + 1;
  });
  const months = (await fsGet(DOC.shareMonths)) || {};
  return {
    month, total: rows.length,
    people: Object.keys(people).map(k => people[k]).sort((a, b) => b.n - a.n),
    kinds: Object.keys(kinds).map(k => ({ kind: k, n: kinds[k] })).sort((a, b) => b.n - a.n),
    days, months: Object.keys(months).sort().map(k => ({ month: k, n: months[k] }))
  };
}
async function resetShares() {
  const months = (await fsGet(DOC.shareMonths)) || {};
  for (const m of Object.keys(months)) await fsSetList(DOC.shares(m), []);
  await fsSet(DOC.shareMonths, {});
}

/* ---------- ideas (removed) ---------- */
// The ideas box was taken out of HEMERA; its stored list is deleted the first time each server instance runs.
let IDEAS_GONE = false;
function purgeIdeas() { if (IDEAS_GONE) return; IDEAS_GONE = true; fsGet(DOC.ideas).then(d => d ? fsDelete(DOC.ideas) : null).catch(e => console.warn('Ideas purge: ' + e.message)); }

/* ---------- the calls (same names and arguments as Code.gs) ---------- */
/* ---------- celebrations (Plan History → Celebrate this month) ---------- */
// The team gets a notification; the full-screen card shows once to each person (then it stays in Notifications).
const CELEBRATE_REACTS = ['❤️', '🤲', '🔥'];
const CELEBRATE_DAYS = 3;  // the pop-up shows on opening only in the first 3 days; after that it is only in Notifications
function celebrationOut(c, email) {
  const counts = {}, mine = [];
  CELEBRATE_REACTS.forEach(r => { const who = (c.react || {})[r] || []; counts[r] = who.length; if (who.indexOf(email) >= 0) mine.push(r); });
  return { id: c.id, at: c.at, account: c.account, month: c.month, msg: c.msg, stats: c.stats || {}, counts, mine };
}
async function celebrationEdit(id, change) {
  let found = null;
  await fsUpdate(DOC.celebrate, doc => {
    const list = (doc && doc.items) || [], c = list.find(x => x.id === String(id));
    if (!c) throw new Error('This message no longer exists.');
    change(c); found = c;
    return { items: list };
  });
  return found;
}

/* ---------- exchange rates (currency switch) ---------- */
// Free, no key. One fetch a day, after the time the admin picked (12:00 PM Muscat by default), kept in Firestore for the whole team.
let fxMemo = 0, fxTry = 0, fxTimeMemo = null, fxTimeAt = 0;
const FX_TIME_DEFAULT = { time: '12:00', tz: 'Asia/Muscat' };
const FX_ZONES = ['Asia/Muscat', 'Africa/Cairo', 'Europe/London', 'Asia/Dubai', 'Asia/Riyadh'];
async function fxTime() {
  if (fxTimeMemo && Date.now() - fxTimeAt < 6e4) return fxTimeMemo;
  const d = (await fsGet(DOC.fxTime).catch(() => null)) || {};
  fxTimeMemo = { time: /^\d{2}:\d{2}$/.test(d.time) ? d.time : FX_TIME_DEFAULT.time, tz: FX_ZONES.includes(d.tz) ? d.tz : FX_TIME_DEFAULT.tz };
  fxTimeAt = Date.now();
  return fxTimeMemo;
}
/** The last moment the day's refresh time passed, in the chosen time zone. */
function fxLastNoon(now, ft) {
  ft = ft || FX_TIME_DEFAULT;
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: ft.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(now)).forEach(x => { p[x.type] = x.value; });
  const off = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(now / 1000) * 1000;
  const [h, m] = ft.time.split(':').map(Number);
  const at = Date.UTC(+p.year, +p.month - 1, +p.day, h, m, 0) - off;
  return now >= at ? at : at - 864e5;
}
async function fxFresh() {
  const have = await fsGet(DOC.fx);
  if (have && have.rates && have.at >= fxLastNoon(Date.now(), await fxTime())) return have;
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/GBP', { signal: AbortSignal.timeout(8000) });
    const j = await r.json(), pick = {};
    ['USD', 'EUR', 'AED', 'SAR', 'OMR', 'QAR', 'KWD', 'BHD'].forEach(c => { const v = Number(j && j.rates && j.rates[c]); if (v > 0) pick[c] = v; });
    if (!pick.USD) throw new Error('No rates');
    const out = { base: 'GBP', rates: pick, at: Date.now() };
    await fsSet(DOC.fx, out);
    return out;
  } catch (e) {
    console.error('Rates: ' + e.message);
    if (have && have.rates) return have;
    throw new Error('Exchange rates are not available right now.');
  }
}
/** From the 2-minute warm-up: the day's rates right after 12:00 PM, so nobody waits for them. */
async function fxRefreshIfDue() {
  const noon = fxLastNoon(Date.now(), await fxTime());
  if (fxMemo === noon || Date.now() - fxTry < 30 * 6e4) return null; // a failed try waits 30 minutes
  fxTry = Date.now();
  const r = await fxFresh();
  if (r && r.at >= noon) fxMemo = noon;
  return r;
}

const DAY_FACES = ['🔥', '💪', '😐', '😓'];
// Each day keeps { email: { f: face, n: name } } (an older entry is just the face).
function dayReactOut(doc, me) {
  const days = {};
  Object.keys(doc).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k)).forEach(k => {
    const counts = {}, who = {}; let n = 0, mine = null;
    Object.keys(doc[k] || {}).forEach(e => {
      const v = doc[k][e], f = typeof v === 'string' ? v : v && v.f;
      if (DAY_FACES.indexOf(f) < 0) return;
      counts[f] = (counts[f] || 0) + 1; n++;
      (who[f] = who[f] || []).push((v && v.n) || nameFromEmail(e));
      if (e === me) mine = f;
    });
    if (n) days[k] = { counts, n, mine, who };
  });
  return { faces: DAY_FACES, days };
}

const R = {
  async logShare([token, kind, accountKey]) {
    const a = await assertAccess(token), t = Date.now(), m = monthOf(t);
    await fsAppend(DOC.shares(m), { t, email: a.email, name: a.name || '', kind: String(kind || '').slice(0, 40), acc: String(accountKey || '').slice(0, 12) });
    await fsUpdate(DOC.shareMonths, o => { o = o || {}; o[m] = (o[m] || 0) + 1; return o; });
    return { ok: true };
  },
  /** Stories: a view, a heart (or taking it back) or a comment on one story of the day; only an admin reads them. */
  async storyLog([token, account, date, key, kind, text]) {
    const a = await assertAccess(token), acc = account === 'ar' ? 'ar' : 'usa', t = Date.now();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return { ok: false };
    const k = String(key || '').replace(/[^a-z0-9-]/g, '').slice(0, 40);
    if (!k || ['view', 'like', 'unlike', 'comment'].indexOf(kind) < 0) return { ok: false };
    const x = String(text || '').trim().slice(0, 300);
    if (kind === 'comment' && !x) return { ok: false };
    await fsUpdate(DOC.story(acc, date), o => {
      o = o || {}; o.names = o.names || {}; o.v = o.v || {}; o.l = o.l || {}; o.c = o.c || [];
      o.names[a.email] = a.name || nameFromEmail(a.email);
      if (kind === 'view') { if ((o.v[k] = o.v[k] || {})[a.email]) return undefined; o.v[k][a.email] = t; }
      else if (kind === 'like') { (o.l[k] = o.l[k] || {})[a.email] = t; (o.v[k] = o.v[k] || {})[a.email] = o.v[k][a.email] || t; }
      else if (kind === 'unlike') { if (o.l[k]) delete o.l[k][a.email]; }
      else { o.c = o.c.concat([{ e: a.email, k, t, x }]).slice(-200); }
      return o;
    });
    return { ok: true };
  },
  /** "Did it work?": the changes the team tracks (campaign type, day, what changed), shared by everyone. */
  async changesGet([token]) {
    await assertAccess(token);
    const d = await fsGet('server/changes').catch(() => null);
    if (!d) return { list: [{ id: 'dg-2026-11-20', acc: 'usa', type: 'Demand Gen', date: '2026-11-20', what: 'Audience', at: Date.now() }] };
    return { list: Array.isArray(d.list) ? d.list : [] };
  },
  async changesSet([token, list]) {
    const who = await assertAccess(token);
    const clean = (Array.isArray(list) ? list : []).slice(0, 60).map(x => ({
      id: String(x && x.id || '').replace(/[^\w-]/g, '').slice(0, 40) || ('c' + Date.now().toString(36)),
      acc: x && ['ar', 'tt', 'ttar', 'sc'].indexOf(x.acc) >= 0 ? x.acc : 'usa', type: String(x && x.type || '').slice(0, 60), date: /^\d{4}-\d{2}-\d{2}$/.test(String(x && x.date)) ? x.date : '',
      what: String(x && x.what || '').slice(0, 80), note: String(x && x.note || '').slice(0, 300), noteBy: x && x.noteBy === 'ak' ? 'ak' : 'me', by: String(x && x.by || who.email || '').slice(0, 120), at: +(x && x.at) || Date.now() })).filter(x => x.type && x.date);
    await fsSet('server/changes', { list: clean, at: Date.now() });
    return { list: clean };
  },
  /** The team for the month's thank-you story: everyone approved, with position and emblem. */
  async storyTeam([token]) {
    await assertAccess(token);
    const mem = await require('./tasks').members().catch(() => ({}));
    const people = (await approvedPeople()).map(p => { const m = mem[p.email] || {}; return { name: p.name, role: m.role === 'Head of Media' ? 'CEO' : (m.role || ''), avatar: m.avatar || 0 }; });
    return { people };
  },
  async adminStoryStats([token, account, date]) {
    await assertAdmin(token);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return {};
    return (await fsGet(DOC.story(account === 'ar' ? 'ar' : 'usa', date))) || {};
  },
  /** The next season's reminder email, sent only to the admin who asks (a test, with the real numbers). */
  async adminSeasonTestEmail([token, key]) {
    const me = await assertAdmin(token);
    const s = nextSeason(String(key || 'ramadan'), dayOf(Date.now()));
    if (!s) throw new Error('No season found in the next year.');
    const m = await seasonEmail(s);
    const start = new Date(s.at + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    const p = await notify.send({ pushes: [{ email: me.email, title: s.e + ' ' + s.name + ' is in ' + s.left + ' days' + (s.acc ? ' · USA' : ''), body: 'Starts ' + start + '. Open to see last year\'s numbers.', eventType: 'season', image: SEASON_IMG + s.id.replace(/-\d+$/, '') + '.jpg' + IMG_V }] }).catch(() => null);
    const mail = await testMail({ to: me.email, subject: '[Test ' + new Date().toISOString().slice(11, 16) + '] ' + m.subject, rawHtml: m.html, title: m.title, html: m.inner });
    return { ok: true, to: me.email, season: s.name, at: s.at, push: !!(p && (p.pushes || p.relayed)), email: mail };
  },
  /** The season's first-day greeting (title, text, picture) as a push to the admin only. */
  async adminSeasonTestGreeting([token, key]) {
    const me = await assertAdmin(token);
    const k = String(key || ''), g = SEASON_GREET[k];
    if (!g) throw new Error('No greeting for this season.');
    const m = greetingEmail(k);
    const p = await notify.send({ pushes: [{ email: me.email, title: g[0], body: g[1], image: GREET_IMG + k + '.jpg' + IMG_V, eventType: 'greeting' }] }).catch(() => null);
    const mail = await testMail({ to: me.email, subject: '[Test ' + new Date().toISOString().slice(11, 16) + '] ' + m.subject, rawHtml: m.html, title: m.title, html: m.inner });
    return { ok: true, to: me.email, title: g[0], push: !!(p && (p.pushes || p.relayed)), email: mail };
  },
  /** Days before each season for the reminder (Admin → Tools → Season alerts). */
  /** v830 Email pictures (owner): which emails have a top picture, and where the owner placed it. */
  async adminEmailPics([token]) {
    await assertOwner(token);
    const items = await notify.epicItems().catch(() => ({}));
    const out = {};
    for (const k of notify.EPIC_KEYS) { const it = items[k]; out[k] = { saved: !!(it && it.at), at: (it && it.at) || 0, place: (it && it.place) || null, ship: notify.EPIC_SHIP[k] || '', src: it && it.src ? API_URL + '/epic/' + k + '-src-' + it.at + '.jpg' : '' }; }
    return { items: out };
  },
  /** Save an email's pictures: the computer and phone pictures (JPEG, base64, made in the app with the logo in them) and the source picture. */
  async adminEmailPicSave([token, key, d, p, src, place]) {
    await assertOwner(token);
    if (notify.EPIC_KEYS.indexOf(key) < 0) throw new Error('Unknown email.');
    const ok = v => typeof v === 'string' && /^[A-Za-z0-9+/=]+$/.test(v) && v.length > 200 && v.length < 900000;
    if (!ok(d) || !ok(p) || (src && !ok(src))) throw new Error('The picture is too big or not a picture. Try a smaller picture.');
    const at = Date.now(), old = (await notify.epicItems().catch(() => ({})))[key];
    await fsSet('emailpic/' + key + '-d', { b: d, at }); await fsSet('emailpic/' + key + '-p', { b: p, at });
    if (src) await fsSet('emailpic/' + key + '-src', { b: src, at });
    const keepSrc = !!src || !!(old && old.src);
    await fsUpdate('server/email-pics', o => { const items = Object.assign({}, (o && o.items) || {}); items[key] = { at, src: keepSrc, place: place && typeof place === 'object' ? JSON.parse(JSON.stringify(place)) : null }; return { items }; });
    notify.epicReset();
    return { ok: true, at };
  },
  /** Back to the picture the site ships with (or none). */
  async adminEmailPicReset([token, key]) {
    await assertOwner(token);
    await fsUpdate('server/email-pics', o => { const items = Object.assign({}, (o && o.items) || {}); delete items[key]; return { items }; });
    notify.epicReset();
    return { ok: true };
  },
  /** A test of one email's picture, to the owner's own inbox. */
  async adminEmailPicTest([token, key]) {
    const me = await assertOwner(token);
    if (notify.EPIC_KEYS.indexOf(key) < 0) throw new Error('Unknown email.');
    const mail = await testMail({ to: me.email, subject: '[Test] Email picture · ' + key, title: 'Hi ' + esc(nameFromEmail(me.email)) + ',', pic: key,
      html: '<p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#3f475e">This is how the top picture of this email looks in your inbox. Open it on your phone and on a computer.</p>' });
    return { ok: true, to: me.email, email: mail };
  },
  async adminSeasonLeads([token]) {
    await assertAdmin(token);
    const prefs = (await fsGet('server/app-prefs').catch(() => null)) || {}, leads = seasonLeads(prefs), today = dayOf(Date.now());
    return { leads, defaults: SEASON_LEAD, greet: SEASON_GREET, greetImg: GREET_IMG, imgV: IMG_V, next: Object.keys(SEASON_LEAD).map(k => { const s = nextSeason(k, today); return s ? { k, name: s.name, at: s.at, left: s.left, sendOn: isoPlus(s.at, -leads[k]) } : { k }; }) };
  },
  async adminSeasonLeadsSet([token, map]) {
    await assertAdmin(token);
    const clean = {};
    Object.keys(SEASON_LEAD).forEach(k => { const n = Math.round(+(map || {})[k]); if (n >= 1 && n <= 60) clean[k] = n; });
    await fsUpdate('server/app-prefs', p => Object.assign({}, p || {}, { seasonLead: clean }));
    return R.adminSeasonLeads([token]);
  },
  async adminShareStats([token, monthKey]) { await assertAdmin(token); return shareStats(monthOk(monthKey)); },
  async adminResetShares([token]) { await assertAdmin(token); await resetShares(); return { ok: true }; },

  async logUsage([token, kind, seconds, accountKey]) {
    const a = await assertAccess(token);
    if (kind !== 'open' && kind !== 'time') return { ok: false };
    const sec = kind === 'time' ? Math.max(0, Math.min(3600, Math.round(Number(seconds) || 0))) : 0, t = Date.now(), d = dayOf(t);
    await fsAppend(DOC.usage(d), { t, email: a.email, name: a.name || '', kind, sec, acc: String(accountKey || '').slice(0, 12) });
    const days = (await fsGet(DOC.usageDays)) || {};
    if (!days[d]) await fsUpdate(DOC.usageDays, o => { o = o || {}; if (o[d]) return undefined; o[d] = 1; return o; });
    return { ok: true };
  },
  // v263 an optional from–to range of days (today, the last 7 days, one day…) instead of the whole month
  async adminActivity([token, monthKey, rangeIn]) {
    await assertAdmin(token);
    const month = monthOk(monthKey), range = dayRange(rangeIn);
    const days = Object.keys((await fsGet(DOC.usageDays)) || {}).filter(d => range ? d >= range.from && d <= range.to : d.slice(0, 7) === month);
    const lists = await Promise.all(days.map(d => fsList(DOC.usage(d))));
    const opens = {}, time = {}, byDay = {};
    let openTotal = 0, timeTotal = 0;
    lists.forEach((list, i) => list.forEach(r => {
      const email = r.email || '', name = r.name || nameFromEmail(email);
      if (r.kind === 'open') { (opens[email] = opens[email] || { email, name, n: 0 }).n++; openTotal++; byDay[days[i]] = (byDay[days[i]] || 0) + 1; }
      else if (r.kind === 'time') { const s = Number(r.sec) || 0; (time[email] = time[email] || { email, name, sec: 0 }).sec += s; timeTotal += s; }
    }));
    return { month, range, shares: await shareStats(month, range),
      opens: { total: openTotal, days: byDay, people: Object.keys(opens).map(k => opens[k]).sort((a, b) => b.n - a.n) },
      time: { total: timeTotal, people: Object.keys(time).map(k => time[k]).sort((a, b) => b.sec - a.sec) } };
  },
  async adminResetActivity([token, kind]) {
    await assertAdmin(token);
    if (kind === 'shares') { await resetShares(); return { ok: true }; }
    if (kind !== 'opens' && kind !== 'time') throw new Error('Unknown counter.');
    const drop = kind === 'opens' ? 'open' : 'time';
    for (const d of Object.keys((await fsGet(DOC.usageDays)) || {})) {
      const list = await fsList(DOC.usage(d));
      const keep = list.filter(r => r.kind !== drop);
      if (keep.length !== list.length) await fsSetList(DOC.usage(d), keep);
    }
    return { ok: true };
  },


  /** Exchange rates for the currency switch, from 1 pound (refreshed once a day at the time the admin picked). */
  async fxRates([token]) {
    await assertAccess(token);
    return Object.assign({}, await fxFresh(), { refresh: await fxTime() });
  },
  async adminFxTime([token]) {
    await assertAdmin(token);
    const ft = await fxTime(), have = (await fsGet(DOC.fx)) || {};
    return { refresh: ft, at: have.at || 0, rates: have.rates || null, next: fxLastNoon(Date.now(), ft) + 864e5 };
  },
  async adminFxTimeSet([token, c]) {
    await assertAdmin(token);
    c = c || {};
    const time = String(c.time || ''), tz = String(c.tz || '');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Pick a time.');
    if (!FX_ZONES.includes(tz)) throw new Error('Pick a time zone.');
    await fsSet(DOC.fxTime, { time, tz, at: Date.now() });
    fxTimeMemo = { time, tz }; fxTimeAt = Date.now(); fxMemo = 0; fxTry = 0;
    return R.adminFxTime([token]);
  },
  async adminCelebrate([token, c]) {
    const me = await assertPerm(token, 'lab');
    c = c || {};
    const msg = String(c.msg || '').trim().slice(0, 400);
    if (!msg) throw new Error('Write a message first.');
    const account = c.account === 'ar' ? 'ar' : 'usa';
    const month = /^\d{4}-\d{2}$/.test(String(c.month || '')) ? String(c.month) : monthOf(Date.now());
    const num = v => (isFinite(Number(v)) ? Number(v) : null);
    const st = c.stats || {};
    const item = { id: 'C-' + shortId() + shortId(), at: Date.now(), by: me.email, account, month, msg,
      stats: { ach: num(st.ach), value: num(st.value), roas: num(st.roas) }, react: {}, seen: {} };
    await fsUpdate(DOC.celebrate, doc => ({ items: ((doc && doc.items) || []).concat([item]).slice(-10) }));
    await notify.send({ topics: [{ title: '🏆 Thank you, team!', body: msg, account, eventType: 'celebrate' }] });
    return celebrationOut(item, me.email);
  },
  /** The newest celebration this person hasn't seen yet (from the last 7 days), or null. */
  async myCelebration([token]) {
    const a = await assertAccess(token), e = norm(a.email), cut = Date.now() - CELEBRATE_DAYS * 864e5;
    const list = (((await fsGet(DOC.celebrate)) || {}).items || []).filter(c => c.at > cut && !(c.seen || {})[e]);
    return list.length ? celebrationOut(list[list.length - 1], e) : null;
  },
  /** Which saved months were already celebrated (account, month, when), so the button shows once per saved plan. */
  async celebratedMonths([token]) {
    await assertAccess(token);
    return (((await fsGet(DOC.celebrate)) || {}).items || []).map(c => ({ account: c.account, month: c.month, at: c.at }));
  },
  /** Opened again from Notifications: the newest one, seen or not. */
  async celebrationLatest([token]) {
    const a = await assertAccess(token), list = ((await fsGet(DOC.celebrate)) || {}).items || [];
    return list.length ? celebrationOut(list[list.length - 1], norm(a.email)) : null;
  },
  async celebrationSeen([token, id]) {
    const a = await assertAccess(token), e = norm(a.email);
    await celebrationEdit(id, c => { c.seen = c.seen || {}; c.seen[e] = Date.now(); });
    return { ok: true };
  },
  async celebrationReact([token, id, r]) {
    const a = await assertAccess(token), e = norm(a.email);
    if (CELEBRATE_REACTS.indexOf(r) < 0) throw new Error('Unknown reaction.');
    const c = await celebrationEdit(id, x => {
      x.react = x.react || {};
      const had = (x.react[r] || []).indexOf(e) >= 0; // a second tap takes it back
      x.react[r] = (x.react[r] || []).filter(v => v !== e).concat(had ? [] : [e]);
    });
    return celebrationOut(c, e);
  },
  /** Day by Day → Results: how the team felt about each day (one face per person per day; tap the badge to see who). */
  async dayReactions([token, account, month]) {
    const a = await assertAccess(token), e = norm(a.email);
    const acc = account === 'ar' ? 'ar' : 'usa', m = /^\d{4}-\d{2}$/.test(String(month || '')) ? String(month) : monthOf(Date.now());
    return dayReactOut((await fsGet(DOC.reacts(acc, m))) || {}, e);
  },
  async dayReact([token, account, day, face]) {
    const a = await assertAccess(token), e = norm(a.email);
    const acc = account === 'ar' ? 'ar' : 'usa', d = String(day || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('Pick a day.');
    if (face != null && DAY_FACES.indexOf(face) < 0) throw new Error('Unknown reaction.');
    const out = await fsUpdate(DOC.reacts(acc, d.slice(0, 7)), doc => {
      doc = doc || {}; const day0 = Object.assign({}, doc[d] || {});
      const had = day0[e] && (typeof day0[e] === 'string' ? day0[e] : day0[e].f);
      if (!face || had === face) delete day0[e]; else day0[e] = { f: face, n: a.name || nameFromEmail(e) }; // the same face again takes it back
      if (Object.keys(day0).length) doc[d] = day0; else delete doc[d];
      return doc;
    });
    return dayReactOut(out || {}, e);
  },
  /** The notifications list (menu → Notifications). */
  async myNotifications([token]) {
    purgeIdeas();
    const a = await assertPerm(token, 'notifs');
    return notify.inboxFor(a.email);
  },
  /** Saves a closed month's plan and results from the sheet itself (the app's numbers are not trusted). */
  async adminSavePlanHistory([token, accountKey]) {
    const me = await assertPerm(token, 'lab');
    const { buildDashboardData, normalizeAccountKey_ } = require('./dash');
    const key = normalizeAccountKey_(accountKey);
    const data = await buildDashboardData(key);
    const days = data.dayPlan || [];
    if (!days.length) throw new Error('The media plan sheet has no days for this month.');
    const live = days.filter(d => d.actual);
    if (live.length < days.length) throw new Error('The month is not closed yet: ' + live.length + ' of ' + days.length + ' days have results.');
    const sum = (list, f) => list.reduce((a, d) => a + (Number(f(d)) || 0), 0);
    const div = (a, b) => (b ? a / b : null);
    const planFull = { spend: sum(days, d => d.plan.spend), conversions: sum(days, d => d.plan.conversions), value: sum(days, d => d.plan.value) };
    const planToDate = { spend: sum(live, d => d.plan.spend), conversions: sum(live, d => d.plan.conversions), value: sum(live, d => d.plan.value) };
    const actual = { spend: sum(live, d => d.actual.spend), conversions: sum(live, d => d.actual.conversions), value: sum(live, d => d.actual.value) };
    [planFull, planToDate, actual].forEach(o => { o.roas = div(o.value, o.spend); });
    const month = days[0].date.slice(0, 7);
    const snap = { account: key, month, hijriFrom: days[0].hijri || '', hijriTo: days[days.length - 1].hijri || '', daysTotal: days.length, daysLive: live.length,
      plan: planFull, planToDate, actual,
      channels: (data.channels || []).map(c => ({ channel: c.channel, planSpend: c.planSpend, spend: c.actualSpend, planValue: c.planValue, value: c.actualValue, conversions: c.conversions, roas: c.roas })),
      savedAt: new Date().toISOString(), savedBy: me.email };
    await fsUpdate(DOC.plans(key), doc => ({ items: ((doc && doc.items) || []).filter(x => x.month !== month).concat([snap]) }));
    return snap;
  },
  async getPlanHistory([token, accountKey]) {
    await assertPerm(token, 'plans');
    // v832 TikTok: the finished months straight from the TikTok sheet (plan vs what happened)
    const ttk = String(accountKey || '').toLowerCase();
    if (ttk === 'tt' || ttk === 'ttar' || ttk === 'sc') {
      const me = await assertAccess(token);
      if (!(await require('./access').hasPlatform(me.email, ttk === 'sc' ? 'snapchat' : 'tiktok')) && !isAdminEmail(me.email)) { const err = new Error('SEKNA_NO_PLATFORM'); err.access = true; throw err; }
      const T = require('./tiktok'), TM = ttk === 'ttar' ? T.ar : ttk === 'sc' ? T.sc : T;
      return (await TM.buildTikTokPlanHistory()).slice().sort((a, b) => String(b.month).localeCompare(String(a.month)));
    }
    const key = require('./dash').normalizeAccountKey_(accountKey);
    return (((await fsGet(DOC.plans(key))) || {}).items || []).slice().sort((a, b) => String(b.month).localeCompare(String(a.month)));
  },

  async adminReportRecipients([token]) {
    // Everyone builds the report, so everyone gets the names for its thank-you page; only the owner gets the emails.
    const meA = await assertAccess(token);
    const own = isAdminEmail(meA.email);
    if (own && !notify.mailReady()) return notify.appsScript('adminReportRecipients', [token]);
    // Each person's position and emblem too, for the thank-you page of the report.
    const mem = await require('./tasks').members().catch(() => ({}));
    const people = (await approvedPeople()).map(p => { const m = mem[p.email] || {}; return Object.assign(p, { role: m.role === 'Head of Media' ? 'CEO' : (m.role || ''), avatar: m.avatar || 0 }); });
    return { people: own ? people : people.map(p => ({ name: p.name, role: p.role, avatar: p.avatar, email: p.email === meA.email ? p.email : '' })), quota: 500 };
  },
  /** The report library of one account: every month's PDF sent to the team, newest first, with its download link. */
  async reportLib([token, account]) {
    await assertAccess(token);
    const acc = account === 'ar' ? 'ar' : 'usa';
    return (((await fsGet(LIB_DOC)) || {}).items || []).filter(x => x.acc === acc).sort((a, b) => String(b.month).localeCompare(String(a.month)))
      .map(x => ({ month: x.month, fileName: x.fileName, size: x.size, pages: x.pages, sentAt: x.sentAt, url: API_URL + '/lib/' + x.key }));
  },
  /** v566 Alexandra's month close: keeps the month's PDF in the report library (Plan History) before the month moves, without emailing it. */
  async adminSaveReportPdf([token, pdfBase64, meta]) {
    await assertOwner(token);
    meta = meta || {};
    const bytes = Buffer.from(String(pdfBase64 || ''), 'base64');
    if (!bytes.length) throw new Error('The report is empty.');
    if (bytes.length > REPORT_MAX_BYTES) throw new Error('The report is too large.');
    if (!/^\d{4}-\d{2}$/.test(String(meta.month || '')) || !(meta.account === 'usa' || meta.account === 'ar')) throw new Error('Pick the month first.');
    const fileName = (String(meta.fileName || '').replace(/[^\w.\- ]/g, '').slice(0, 80) || 'HEMERA-Report').replace(/\.pdf$/i, '') + '.pdf';
    const pages = Math.max(1, Math.min(30, Number(meta.pages) || 1));
    await libStore(meta.account, meta.month, bytes, fileName, pages);
    return { ok: true, month: meta.month, fileName, pages, size: bytes.length };
  },
  /** The month's results PDF (built in the app) to every approved person, or only to the admin as a test. */
  async adminSendMonthlyReport([token, pdfBase64, meta]) {
    meta = meta || {};
    // Anyone can email the report to themselves; only the HEMERA owner sends it to the team.
    const me = meta.testOnly ? await assertAccess(token) : await assertOwner(token);
    if (!notify.mailReady()) return notify.appsScript('adminSendMonthlyReport', [token, pdfBase64, meta]);
    meta = meta || {};
    const bytes = Buffer.from(String(pdfBase64 || ''), 'base64');
    if (!bytes.length) throw new Error('The report is empty.');
    if (bytes.length > REPORT_MAX_BYTES) throw new Error('The report is too large to email.');
    const title = String(meta.title || 'Media Plan results').slice(0, 120);
    const fileName = (String(meta.fileName || '').replace(/[^\w.\- ]/g, '').slice(0, 80) || 'HEMERA-Report').replace(/\.pdf$/i, '') + '.pdf';
    const people = meta.testOnly ? [{ email: me.email, name: me.name || nameFromEmail(me.email) }] : await approvedPeople();
    if (!people.length) throw new Error('There is no one to send the report to yet.');
    let link = WEB_PAGE_URL;
    try { link = API_URL + '/report/' + (await reportStore(bytes, fileName)); } catch (e) { console.error('Report store: ' + e.message); }
    const pages = Math.max(1, Math.min(30, Number(meta.pages) || 1)), mb = (bytes.length / 1048576).toFixed(1);
    // v802 a second account's report can ride in the same email (USA and AR together)
    const extra = (Array.isArray(meta.extra) ? meta.extra : []).slice(0, 1).map(x => {
      const b = Buffer.from(String((x && x.pdf) || ''), 'base64');
      if (!b.length || b.length > REPORT_MAX_BYTES) throw new Error('The second report is empty or too large.');
      return { bytes: b, fileName: (String(x.fileName || '').replace(/[^\w.\- ]/g, '').slice(0, 80) || 'HEMERA-Report-2').replace(/\.pdf$/i, '') + '.pdf',
        pages: Math.max(1, Math.min(30, Number(x.pages) || 1)), account: x.account === 'ar' || x.account === 'usa' ? x.account : '', link: WEB_PAGE_URL };
    });
    for (const x of extra) { try { x.link = API_URL + '/report/' + (await reportStore(x.bytes, x.fileName)); } catch (e) { console.error('Report store 2: ' + e.message); } }
    const card = (href, fn, pg, size) => '<a href="' + esc(href) + '" style="display:block;text-decoration:none;margin:0 0 10px">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #d5dbe6;border-radius:14px"><tr>' +
      '<td width="44" style="padding:12px 0 12px 14px"><div style="width:32px;height:32px;border-radius:7px;background:#e5322d;color:#ffffff;font:800 10px Arial,sans-serif;line-height:32px;text-align:center">PDF</div></td>' +
      '<td style="padding:12px 8px;font-family:Arial,sans-serif"><div style="font-size:13px;font-weight:700;color:#1d2433;word-break:break-word">' + esc(fn) + '</div>' +
      '<div style="font-size:11.5px;color:#8a92a0;margin-top:2px">' + pg + (pg === 1 ? ' page' : ' pages') + ' · ' + (size / 1048576).toFixed(1) + ' MB</div></td>' +
      '<td width="40" style="padding:12px 14px 12px 0;text-align:right;font:700 20px Arial,sans-serif;color:#203C8E">&#8681;</td></tr></table></a>';
    // The file itself as a card (name, pages, size) that opens the PDF, like an attachment in a chat.
    const pdfCard0 = '<a href="' + esc(link) + '" style="display:block;text-decoration:none;margin:0 0 18px">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #d5dbe6;border-radius:14px"><tr>' +
      '<td width="44" style="padding:12px 0 12px 14px"><div style="width:32px;height:32px;border-radius:7px;background:#e5322d;color:#ffffff;font:800 10px Arial,sans-serif;line-height:32px;text-align:center">PDF</div></td>' +
      '<td style="padding:12px 8px;font-family:Arial,sans-serif"><div style="font-size:13px;font-weight:700;color:#1d2433;word-break:break-word">' + esc(fileName) + '</div>' +
      '<div style="font-size:11.5px;color:#8a92a0;margin-top:2px">' + pages + (pages === 1 ? ' page' : ' pages') + ' · ' + mb + ' MB</div></td>' +
      '<td width="40" style="padding:12px 14px 12px 0;text-align:right;font:700 20px Arial,sans-serif;color:#203C8E">&#8681;</td></tr></table></a>';
    const pdfCard = extra.length ? card(link, fileName, pages, bytes.length) + extra.map(x => card(x.link, x.fileName, x.pages, x.bytes.length)).join('') + '<div style="height:8px"></div>' : pdfCard0;
    const body = P(esc(String(meta.intro || 'The media plan results for the month are attached as a PDF.').slice(0, 600))) + pdfCard;
    const files = [{ filename: fileName, content: bytes, contentType: 'application/pdf' }].concat(extra.map(x => ({ filename: x.fileName, content: x.bytes, contentType: 'application/pdf' })));
    // A send to the team goes into the report library too (tests do not).
    if (!meta.testOnly && /^\d{4}-\d{2}$/.test(String(meta.month || '')) && (meta.account === 'usa' || meta.account === 'ar')) {
      try { await libStore(meta.account, meta.month, bytes, fileName, pages); } catch (e) { console.error('Report library: ' + e.message); }
      for (const x of extra) if (x.account) { try { await libStore(x.account, meta.month, x.bytes, x.fileName, x.pages); } catch (e) { console.error('Report library 2: ' + e.message); } }
    }
    // Each test carries its time, so Gmail shows it as a new email instead of hiding it in the last test's thread.
    const tp = parts(Date.now()), testTag = '[Test ' + tp.hour + ':' + tp.minute + '] ';
    let sent = 0;
    const failed = [];
    for (const p of people) {
      try {
        await notify.sendMail({ to: p.email, replyTo: 'seknaapp@gmail.com', subject: (meta.testOnly ? testTag : '') + title, pic: 'report', title: 'Hi ' + esc(p.name) + ',', html: body,
          button: extra.length ? { url: WEB_PAGE_URL, label: 'Open HEMERA' } : { url: link, label: link === WEB_PAGE_URL ? 'Open HEMERA' : 'Download PDF' }, attachments: files });
        sent++;
      } catch (err) { console.error('Report to ' + p.email + ' failed: ' + err.message); failed.push(p.email); }
    }
    return { sent, failed, testOnly: !!meta.testOnly };
  },

  async webPushSubscribe([accessToken, pushToken, on]) {
    const a = await assertAccess(accessToken);
    pushToken = String(pushToken || '');
    if (pushToken.length < 20 || pushToken.length > 4096) throw new Error('Invalid notification token.');
    try { await notify.subscribeTopics(pushToken, a.email, on); }
    catch (err) {
      const st = err && err.response && err.response.status;
      if (st === 401 || st === 403) return notify.appsScript('webPushSubscribe', [accessToken, pushToken, on]);
      throw err;
    }
    return { ok: true, on: on !== false };
  }
};

/* ---------- the server switch email (at most one every 3 hours) ---------- */
async function serverSwitchEmail(who, reason) {
  let go = false;
  await fsUpdate(DOC.serverMail, o => { o = o || {}; if (Date.now() - (o.at || 0) <= 3 * 3600 * 1000) return undefined; go = true; return { at: Date.now() }; });
  if (!go) return;
  await notify.send({ emails: [{ to: 'seknaapp@gmail.com', subject: '🟠 HEMERA moved to the backup server', pic: 'backup', title: 'HEMERA is running on the backup server',
    html: P('The Firebase server did not answer, so HEMERA switched to Apps Script by itself. The team can keep working.') +
      '<p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#4c5464"><b>Reason:</b> ' + esc(reason || 'Unknown') + '<br><b>Seen by:</b> ' + esc(who.name || who.email) + '</p>' +
      P('Open Admin → Server in HEMERA for details. If the monthly limit was reached, billing has to be turned back on in Google Cloud.'),
    button: { url: WEB_PAGE_URL, label: 'Open HEMERA' } }] });
}

/* ---------- new day, due team message, new app version (runs with keepWarm, every 2 minutes) ---------- */
/** The last day each account was announced for (dates only), for /diag/push. */
async function pushState() {
  const st = (await fsGet(DOC.push)) || {};
  // When each account's latest day was first seen, and whether its notification went out (for /diag/push).
  return { days: Object.fromEntries(Object.entries(st.days || {}).map(([k, v]) => [k, v && v.date])),
    seen: Object.fromEntries(Object.entries(st.days || {}).map(([k, v]) => [k, { date: v && v.date, at: v && v.at ? new Date(v.at).toISOString() : '', sent: (v && v.sent) || null }])),
    releaseTag: st.releaseTag || '' };
}

/* ---------- season reminders (the Seasons Calendar's seasons, 15 days ahead) ---------- */
const SEASONS_H = [
  { k: 'ramadan', m: 9, d: 1, name: 'Ramadan', e: '🌙', y: 1 }, { k: 'last10', m: 9, d: 21, name: 'The last 10 nights', e: '🌙' },
  { k: 'eidfitr', m: 10, d: 1, name: 'Eid al-Fitr', e: '🎉' }, { k: 'dhulhijjah', m: 12, d: 1, name: 'First 10 days of Dhul Hijjah', e: '🕋', y: 1 },
  { k: 'arafah', m: 12, d: 9, name: 'The Day of Arafah', e: '🕋' }, { k: 'eidadha', m: 12, d: 10, name: 'Eid al-Adha', e: '🐑' },
  { k: 'ashura', m: 1, d: 10, name: 'Ashura', e: '🤲' }];
const isoPlus = (dk, n) => new Date(Date.parse(dk + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
function nthDay(y, mo, wd, n) { const f = new Date(Date.UTC(y, mo - 1, 1)).getUTCDay(); return new Date(Date.UTC(y, mo - 1, 1 + (wd - f + 7) % 7 + (n - 1) * 7)).toISOString().slice(0, 10); }
/* How many days before each season the reminder goes out (Admin → Tools → Season alerts can change them). */
const SEASON_LEAD = { tax: 15, ramadan: 14, last10: 5, eidfitr: 5, dhulhijjah: 15, arafah: 3, eidadha: 5, ashura: 15, thanksgiving: 14, givingtuesday: 14, yearend: 14 };
function seasonLeads(prefs) {
  const out = Object.assign({}, SEASON_LEAD), mine = (prefs && prefs.seasonLead) || {};
  Object.keys(out).forEach(k => { const n = Math.round(+mine[k]); if (n >= 1 && n <= 60) out[k] = n; });
  return out;
}
/** The seasons whose first day is `dk` (yyyy-mm-dd). */
function seasonsStarting(dk) {
  const out = [], fmt = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const h = d => { const p = {}; fmt.formatToParts(new Date(d + 'T00:00:00Z')).forEach(x => { p[x.type] = parseInt(x.value, 10); }); return p; };
  const a = h(dk), b = h(isoPlus(dk, -1));
  // A Hijri season starts on the first day that reaches its Hijri date.
  SEASONS_H.forEach(s => { if (a.month === s.m && a.day >= s.d && !(b.month === s.m && b.day >= s.d)) out.push({ id: s.k + '-' + a.year, name: s.name, e: s.e, acc: '', at: dk }); });
  const y = +dk.slice(0, 4), tg = nthDay(y, 11, 4, 4);
  [['thanksgiving', 'Thanksgiving', '🦃', tg], ['givingtuesday', 'Giving Tuesday', '💛', isoPlus(tg, 5)], ['yearend', 'Year-end giving', '🎁', y + '-12-26'], ['tax', 'Tax season', '🧾', y + '-12-01']]
    .forEach(([k, name, e, at]) => { if (at === dk) out.push({ id: k + '-' + y, name, e, acc: 'usa', at: dk }); });
  return out;
}
/** Today's reminders (each season its own number of days ahead) and today's first days (left 0). */
function seasonsDue(today, leads) {
  leads = leads || SEASON_LEAD;
  const out = [], seen = {};
  [0].concat(Object.values(leads)).forEach(left => {
    if (seen[left]) return; seen[left] = 1;
    seasonsStarting(isoPlus(today, left)).forEach(s => { const k = s.id.replace(/-\d+$/, ''); if (left === 0 || leads[k] === left) out.push(Object.assign(s, { left })); });
  });
  return out;
}
/** The next first day of one season, from tomorrow. */
function nextSeason(k, today) {
  for (let n = 1; n <= 400; n++) { const s = seasonsStarting(isoPlus(today, n)).find(x => x.id.replace(/-\d+$/, '') === k); if (s) return Object.assign(s, { left: n }); }
  return null;
}

// v174 the season's greeting, sent on its first day with its picture (all ten seasons, pictures in icons/greet).
const SEASON_GREET = {
  ramadan: ['Ramadan Mubarak 🌙', 'May Allah make this a month of blessings, accept our good deeds, and guide our team toward success. May our efforts bring hope, feed those in need, and make a lasting difference.'],
  last10: ['Blessed Last 10 Nights 🤍', 'May Allah bless us with Laylatul Qadr, accept our prayers, and grant our team success in every effort to make a meaningful difference.'],
  eidfitr: ['Eid Mubarak! ✨', 'May Allah accept our good deeds, bless our team\'s efforts, and make our work a source of happiness and hope for those in need.'],
  dhulhijjah: ['Blessed Days of Dhul Hijjah 🤍', 'May Allah bless these sacred days, accept our efforts, and guide our team toward greater achievements and a lasting impact.'],
  arafah: ['Blessed Day of Arafah 🤍', 'May Allah answer our prayers, guide our team toward success, and make our efforts a source of relief, kindness, and hope.'],
  eidadha: ['Eid al-Adha Mubarak! ✨', 'May Allah accept our good deeds and sacrifices, bless our team\'s efforts, and help us bring the joy of Eid to families in need.'],
  ashura: ['Blessed Day of Ashura 🤍', 'May Allah accept our fasting, forgive us, and bless our team\'s efforts to spread kindness and make a positive difference.'],
  thanksgiving: ['Happy Thanksgiving! 🧡', 'As we celebrate gratitude and generosity, may our team find success in every effort and help bring support and hope to more families in need.'],
  givingtuesday: ['Happy Giving Tuesday! 💙', 'Every contribution matters, and every effort brings us closer to our goals. Wishing our team success in creating meaningful change and transforming lives.'],
  tax: ['Good morning, and welcome December! ☀️', 'A new month and a fresh start. Wishing everyone a productive and successful month.'],
  yearend: ['Let\'s End the Year with Impact! ✨', 'May our team\'s hard work lead to meaningful achievements. May every effort we make leave a lasting legacy of hope, kindness, and generosity.']
};
const GREET_IMG = 'https://sekna-app.web.app/icons/greet/';

/* v294 season email, 15 days ahead: the season's picture, then the same season last year per account
   (Hijri seasons: USA and AR; the US seasons: USA only), the totals and the best day. */
const SEASON_NAMES = { ramadan: 'Ramadan', last10: 'Last 10 nights', eidfitr: 'Eid al-Fitr', dhulhijjah: 'First 10 days of Dhul Hijjah', arafah: 'Day of Arafah', eidadha: 'Eid al-Adha', ashura: 'Ashura', thanksgiving: 'Thanksgiving', givingtuesday: 'Giving Tuesday', yearend: 'Year-end', tax: 'Tax season' };
const SEASON_LEN = { tax: 31, ramadan: 30, last10: 10, eidfitr: 3, dhulhijjah: 10, arafah: 1, eidadha: 4, ashura: 1, thanksgiving: 1, givingtuesday: 1, yearend: 6 };
const SEASON_IMG = 'https://sekna-app.web.app/icons/seasons/';
const IMG_V = '?v=5'; // bump when a picture changes (mail apps keep pictures by their address)
const HIJRI_MONTHS = ['Muharram', 'Safar', 'Rabi I', 'Rabi II', 'Jumada I', 'Jumada II', 'Rajab', 'Shaban', 'Ramadan', 'Shawwal', 'Dhul Qadah', 'Dhul Hijjah'];
const HFMT = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'UTC' });
function hijriParts(dk) { const p = {}; HFMT.formatToParts(new Date(dk + 'T00:00:00Z')).forEach(x => { p[x.type] = parseInt(x.value, 10); }); return p; }
/** Where the same season started a year earlier. */
function seasonLastYear(k, at) {
  const def = SEASONS_H.find(x => x.k === k);
  if (def) {
    const y = hijriParts(at).year - 1;
    for (let n = 400; n >= 300; n--) {
      const dk = isoPlus(at, -n), h = hijriParts(dk), b = hijriParts(isoPlus(dk, -1));
      if (h.year === y && h.month === def.m && h.day >= def.d && !(b.month === def.m && b.day >= def.d)) return dk;
    }
    return null;
  }
  const y = +at.slice(0, 4) - 1, tg = nthDay(y, 11, 4, 4);
  return k === 'thanksgiving' ? tg : k === 'givingtuesday' ? isoPlus(tg, 5) : k === 'yearend' ? y + '-12-26' : k === 'tax' ? y + '-12-01' : null;
}
/** One account's totals and best day over [from, from + len). days[dk] = per channel [spend, impr, clicks, conv, value]. */
function seasonTotals(days, from, len) {
  let spend = 0, value = 0, conv = 0, n = 0, best = null;
  for (let i = 0; i < len; i++) {
    const dk = isoPlus(from, i), a = (days || {})[dk];
    if (!a) continue;
    let ds = 0, dv = 0, dc = 0;
    for (let c = 0; c + 4 < a.length; c += 5) { ds += +a[c] || 0; dc += +a[c + 3] || 0; dv += +a[c + 4] || 0; }
    spend += ds; value += dv; conv += dc; n++;
    if (len > 1 && ds > 0 && (!best || dv > best.value)) best = { dk, spend: ds, value: dv };
  }
  return n ? { spend, value, conv, best } : null;
}
/** Last year's table for the season emails: per account the totals and the best day (short numbers so it fits a phone). */
function lastYearTable(rows, head) {
  const e = notify.esc;
  // Short numbers so the four columns fit a phone: £3,701 · $494.9k · $2.91M
  const money = (v, sym) => sym + (v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e4 ? (v / 1e3).toFixed(v >= 1e5 ? 0 : 1) + 'k' : Math.round(v).toLocaleString('en-GB'));
  const td = 'padding:9px 6px;border-top:1px solid #eef1f6;';
  const body = rows.length ? rows.map(r => {
    const t = r.t, roas = t.spend ? t.value / t.spend : 0;
    let out = '<tr><td style="' + td + 'font-weight:700;white-space:nowrap">' + e(r.label) + '</td><td style="' + td + 'text-align:right">' + money(t.spend, r.sym) + '</td><td style="' + td + 'text-align:right">' + money(t.value, r.sym) +
      '</td><td style="' + td + 'text-align:right;color:' + (roas >= 1 ? '#13804f' : '#c63a4a') + ';font-weight:800">' + roas.toFixed(2) + 'x</td></tr>';
    if (t.best) {
      const br = t.best.spend ? t.best.value / t.best.spend : 0, bd = new Date(t.best.dk + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(' ', '\u00a0');
      out += '<tr style="color:#5b6478;font-size:12px"><td style="padding:2px 6px 9px 14px;white-space:nowrap">Best · ' + e(bd) + '</td><td style="padding:2px 6px 9px;text-align:right">' + money(t.best.spend, r.sym) + '</td><td style="padding:2px 6px 9px;text-align:right">' + money(t.best.value, r.sym) + '</td><td style="padding:2px 6px 9px;text-align:right">' + br.toFixed(2) + 'x</td></tr>';
    }
    return out;
  }).join('') : '<tr><td colspan="4" style="' + td + 'color:#8a92a0">No numbers for this season last year.</td></tr>';
  return '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;table-layout:fixed;width:100%;font-size:12.5px;margin-bottom:16px"><tr style="background:#f4f6fb;color:#8a92a0;font-size:10px;letter-spacing:.04em"><td style="padding:8px 6px;width:36%">' + e(head) + '</td><td style="padding:8px 6px;text-align:right;width:22%">SPEND</td><td style="padding:8px 6px;text-align:right;width:22%">VALUE</td><td style="padding:8px 6px;text-align:right;width:20%">ROAS</td></tr>' + body + '</table>';
}
function seasonEmailHtml(s, k, rows) {
  const e = notify.esc, start = new Date(s.at + 'T00:00:00Z');
  const dLabel = start.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const h = hijriParts(s.at), hijri = SEASONS_H.some(x => x.k === k) ? ' · ' + h.day + ' ' + HIJRI_MONTHS[h.month - 1] + ' ' + h.year : '';
  const btn = (href, label, primary) => '<a href="' + href + '" style="display:inline-block;padding:12px 22px;margin:4px 8px 0 0;border-radius:10px;text-decoration:none;font-weight:700;font-size:14px;' +
    (primary ? 'background:#203C8E;color:#ffffff' : 'background:#eef1f7;color:#1d2433') + '">' + label + '</a>';
  const title = s.e + ' ' + e(s.name) + ' starts in ' + s.left + ' days' + (s.acc ? ' · USA' : '');
  const info = '<div style="display:inline-block;background:#fdf3dc;color:#9a6a12;font-size:11px;font-weight:800;letter-spacing:.08em;border-radius:99px;padding:4px 10px">' + s.left + ' DAYS TO GO</div>';
  const rest = '<p style="margin:0 0 16px;color:#5b6478;font-size:14px">Starts <b style="color:#1d2433">' + e(dLabel) + '</b>' + e(hijri) + '. Time to check the plan and the budgets.</p>' +
    lastYearTable(rows, 'LAST YEAR') +
    btn('https://sekna-app.web.app/', 'Open Seasons Calendar', true);
  const img = '<img src="' + SEASON_IMG + k + '.jpg' + IMG_V + '" width="480" alt="' + e(s.name) + '" style="display:block;width:100%;max-width:480px;height:auto;border:0">';
  const full = '<div style="background:#f4f6fb;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#1d2433"><div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e6eaf4">' +
    '<div style="background-color:#0c2266;background-image:linear-gradient(180deg,#2a4fb8 0%,#14317f 45%,#0a1e5a 80%,#06123c 100%);padding:20px 24px"><img src="https://sekna-app.web.app/icons/mail-logo.png?v=5" width="112" height="26" alt="HEMERA" style="display:block;border:0;width:112px;height:26px"></div>' +
    img + '<div style="padding:22px 24px">' + info + '<h2 style="margin:10px 0 4px;font-size:22px;color:#1d2433">' + title + '</h2>' + rest + '</div>' +
    '<div style="padding:14px 24px;background:#f8f9fc;color:#8a92a0;font-size:11px">HEMERA • Day by day. · Sent because season alerts are on.</div></div></div>';
  // For the Apps Script relay (it wraps title + html in its own frame): the picture and the rest inside it.
  const inner = '<img src="' + SEASON_IMG + k + '.jpg' + IMG_V + '" width="432" alt="' + e(s.name) + '" style="display:block;width:100%;height:auto;border:0;border-radius:12px;margin:0 0 14px">' + info + '<div style="height:10px"></div>' + rest;
  return { full, title, inner };
}
/** The first-day greeting as an email: the greeting picture, its title and text (the same as the push). */
function greetingEmail(k, rows, head) {
  const g = SEASON_GREET[k];
  if (!g) return null;
  const e = notify.esc, img = GREET_IMG + k + '.jpg' + IMG_V;
  const btn = '<a href="https://sekna-app.web.app/" style="display:inline-block;padding:12px 22px;margin:14px 0 0;border-radius:10px;text-decoration:none;font-weight:700;font-size:14px;background:#203C8E;color:#ffffff">Open HEMERA</a>';
  const text = '<p style="margin:0 0 14px;color:#3f475e;font-size:15px;line-height:1.6;white-space:pre-line">' + e(g[1]) + '</p>' + (rows ? lastYearTable(rows, head || 'LAST YEAR') : '') + btn;
  const full = '<div style="background:#f4f6fb;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#1d2433"><div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e6eaf4">' +
    '<div style="background-color:#0c2266;background-image:linear-gradient(180deg,#2a4fb8 0%,#14317f 45%,#0a1e5a 80%,#06123c 100%);padding:20px 24px"><img src="https://sekna-app.web.app/icons/mail-logo.png?v=5" width="112" height="26" alt="HEMERA" style="display:block;border:0;width:112px;height:26px"></div>' +
    '<img src="' + img + '" width="480" alt="' + e(g[0]) + '" style="display:block;width:100%;max-width:480px;height:auto;border:0">' +
    '<div style="padding:22px 24px"><h2 style="margin:0 0 8px;font-size:22px;color:#1d2433">' + e(g[0]) + '</h2>' + text + '</div>' +
    '<div style="padding:14px 24px;background:#f8f9fc;color:#8a92a0;font-size:11px">HEMERA • Day by day.</div></div></div>';
  const inner = '<img src="' + img + '" width="432" alt="" style="display:block;width:100%;height:auto;border:0;border-radius:12px;margin:0 0 14px">' + text;
  // Spam filters drop mail from a gmail.com sender that talks about tax in the subject, so that one gets a plain subject.
  return { subject: k === 'tax' ? 'Welcome December · HEMERA' : g[0], title: e(g[0]), html: full, inner };
}
/* v507 the sheets are in pounds: a USA row is turned into dollars at the day's rate before it gets the $ sign
   (AR stays in pounds). If the rate cannot be had, the row keeps pounds with the £ sign rather than a wrong $. */
async function usdRow(label, t) {
  let r = 0;
  try { r = Number(((await fxFresh()).rates || {}).USD) || 0; } catch (e) { console.error('Season USD rate: ' + e.message); }
  if (!(r > 0)) return { label, sym: '£', t };
  const m = v => (Number(v) || 0) * r;
  return { label, sym: '$', t: Object.assign({}, t, { spend: m(t.spend), value: m(t.value), best: t.best ? Object.assign({}, t.best, { spend: m(t.best.spend), value: m(t.best.value) }) : null }) };
}
/** Rows for a greeting email: only the tax season (1 Dec) shows last December's USA numbers. */
async function greetingRows(k, at) {
  if (k !== 'tax') return null;
  const from = seasonLastYear(k, at);
  try { const t = seasonTotals((await require('./dash').getMonthCompareData('usa')).days, from, SEASON_LEN.tax); return t ? [await usdRow('USA', t)] : []; }
  catch (e) { console.error('Greeting rows: ' + e.message); return []; }
}
/** A test email, reporting what happened: Gmail first (with its error if it fails), then the Apps Script relay. */
async function testMail(m) {
  let err = '';
  if (notify.mailReady()) { try { await notify.sendMail(m); return 'sent via Gmail'; } catch (e) { err = e.message || String(e); } }
  try { const r = await notify.send({ emails: [Object.assign({}, m, { rawHtml: undefined })] }); if (r && (r.emails || r.relayed)) return 'sent via Apps Script' + (err ? ' (Gmail: ' + err.slice(0, 80) + ')' : ''); }
  catch (e) { err = (err ? err + ' / ' : '') + (e.message || String(e)); }
  return 'failed' + (err ? ': ' + err.slice(0, 160) : '');
}
async function seasonEmail(s) {
  // Year-end: a gift emoji with "giving" in the subject is what spam filters catch, so the email says it plainly.
  if (/^yearend-/.test(s.id)) s = Object.assign({}, s, { name: 'Year-end season', e: '📅' });
  if (/^tax-/.test(s.id)) s = Object.assign({}, s, { name: 'December planning', e: '📅' });
  const k = s.id.replace(/-\d+$/, ''), from = seasonLastYear(k, s.at), len = SEASON_LEN[k] || 1;
  const accs = s.acc ? [['usa', 'USA', '$']] : [['usa', 'USA', '$'], ['ar', 'AR', '£']];
  const rows = [];
  if (from) for (const [key, label, sym] of accs) {
    try { const t = seasonTotals((await require('./dash').getMonthCompareData(key)).days, from, len); if (t) rows.push(key === 'usa' ? await usdRow(label, t) : { label, sym, t }); }
    catch (e) { console.error('Season email ' + key + ': ' + e.message); }
  }
  const h = seasonEmailHtml(s, k, rows);
  return { subject: s.e + ' ' + s.name + ' starts in ' + s.left + ' days' + (s.acc ? ' · USA' : ''), html: h.full, title: h.title, inner: h.inner };
}

async function pushChecks(latestByAccount, daysByAccount) {
  if (!(await moved())) return { skipped: true };
  const out = {};
  const app = (await fsGet('acc/app')) || {};
  const maintenance = !!(app.maintenance && app.maintenance.on);
  // A team message that was set to show from a later day.
  const a = app.announcement;
  const today = dayOf(Date.now());
  if (a && a.push && !a.pushed && a.message && (!a.showFrom || a.showFrom <= today)) {
    const body = String(a.message).replace(/\{name\}/gi, 'team');
    await notify.send({ topics: [{ title: a.title || 'HEMERA', body: body.length > 180 ? body.slice(0, 177) + '…' : body, account: 'usa', eventType: 'announcement' }] });
    await fsUpdate('acc/app', s => { if (s && s.announcement && s.announcement.id === a.id) s.announcement.pushed = true; return s || undefined; });
    out.announcement = true;
  }
  const state = (await fsGet(DOC.push)) || {};
  const save = {};
  // New version of the HEMERA app on GitHub (every 30 minutes).
  if (Date.now() - (state.releaseCheckAt || 0) > 30 * 60 * 1000) {
    save.releaseCheckAt = Date.now();
    try {
      const r = await fetch('https://api.github.com/repos/ibrahimamin6700-ui/human-appeal-media-plan/releases/latest', { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'HEMERA-server' } });
      if (r.ok) {
        const rel = await r.json(), tag = String(rel.tag_name || '');
        if (tag && !rel.draft && !rel.prerelease && tag !== state.releaseTag) {
          if (state.releaseTag && !maintenance) {
            await notify.send({ topics: [{ title: 'HEMERA ' + tag.replace(/^v/i, '') + ' is available', body: 'A new version of the HEMERA app is ready. Open HEMERA to install it.', account: 'usa', eventType: 'app_update' }] });
            out.release = tag;
          }
          save.releaseTag = tag;
        }
      }
    } catch (e) { console.warn('Release check: ' + e.message); }
  }
  // Season reminders: from 9:00 (Muscat), once per season, 15 days ahead (a push and an email) and a greeting on the day.
  const nowP = parts(Date.now());
  if (!maintenance && +nowP.hour >= 9 && state.seasonDay !== today) {
    save.seasonDay = today;
    const prefs = (await fsGet('server/app-prefs').catch(() => null)) || {};
    const sent = Object.assign({}, state.seasonSent || {});
    if (prefs.season !== false) {
      for (const s of seasonsDue(today, seasonLeads(prefs))) {
        const key = s.id + '-' + s.left;
        if (sent[key]) continue;
        const k = s.id.replace(/-\d+$/, '');
        // What went out, so the admins can see the server did its job (a push to them after each send).
        let pushOk = false, mails = 0, people = [];
        try { people = await approvedPeople(); } catch (e) { console.error('Season people: ' + e.message); }
        const countMails = r => (r ? (r.emails || 0) + (r.relayed || 0) : 0);
        if (s.left === 0) {
          // On the day: only seasons with a greeting picture.
          const g = SEASON_GREET[k];
          if (!g) { sent[key] = Date.now(); continue; }
          try { const r = await notify.send({ topics: [{ title: g[0], body: g[1], image: GREET_IMG + k + '.jpg' + IMG_V, account: s.acc || 'usa', eventType: 'greeting' }] }); pushOk = !!(r && (r.topics || r.relayed)); }
          catch (e) { console.error('Season greeting: ' + e.message); }
          // The same greeting as an email to every approved person.
          try {
            const m = greetingEmail(k);
            mails = countMails(await notify.send({ emails: people.map(p => ({ to: p.email, subject: m.subject, rawHtml: m.html, title: m.title, html: m.inner })) }));
          } catch (e) { console.error('Greeting email: ' + e.message); }
        } else {
          const start = new Date(s.at + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
          try { const r = await notify.send({ topics: [{ title: s.e + ' ' + s.name + ' is in ' + s.left + ' days' + (s.acc ? ' · USA' : ''), body: 'Starts ' + start + '. Open to see last year\'s numbers.',
            account: s.acc || 'usa', eventType: 'season', image: SEASON_IMG + k + '.jpg' + IMG_V }] }); pushOk = !!(r && (r.topics || r.relayed)); }
          catch (e) { console.error('Season reminder: ' + e.message); }
          // The same reminder as an email to every approved person.
          try {
            const m = await seasonEmail(s);
            mails = countMails(await notify.send({ emails: people.map(p => ({ to: p.email, subject: m.subject, rawHtml: m.html, title: m.title, html: m.inner })) }));
          } catch (e) { console.error('Season email: ' + e.message); }
        }
        const what = (s.left === 0 ? 'Greeting' : 'Reminder') + ' · ' + (SEASON_NAMES[k] || s.name);
        const okAll = pushOk && mails >= people.length;
        try {
          await notify.send({ pushes: ACCESS.ADMIN_EMAILS.map(email => ({ email, title: (okAll ? '✅ ' : '⚠️ ') + what + ' sent',
            body: 'Emails: ' + mails + ' of ' + people.length + ' · Notification to the team: ' + (pushOk ? 'sent' : 'NOT sent') + (okAll ? '.' : '. Check Admin → Server.'), eventType: 'send_report' })) });
        } catch (e) { console.error('Send report: ' + e.message); }
        sent[key] = Date.now(); out.season = (out.season || []).concat(key);
      }
    }
    // Keep a year of sent reminders.
    Object.keys(sent).forEach(k => { if (Date.now() - sent[k] > 400 * 864e5) delete sent[k]; });
    save.seasonSent = sent;
  }
  // A new latest day in the media plan (date only, like Code.gs).
  for (const key of Object.keys(latestByAccount || {})) {
    const x = latestByAccount[key];
    if (!x || !x.date) continue;
    const prev = (state.days || {})[key];
    const snap = { accountKey: key, date: x.date, dayNumber: Number(x.dayNumber) || 0, monthName: x.monthName || '',
      spend: Math.round((Number(x.spend) || 0) * 100) / 100, conversions: Math.round((Number(x.conversions) || 0) * 100) / 100, value: Math.round((Number(x.value) || 0) * 100) / 100 };
    if (prev && prev.date === snap.date) continue;
    snap.at = Date.now();
    if (prev && !maintenance) {
      const label = snap.monthName && snap.dayNumber ? snap.monthName + ' ' + snap.dayNumber : snap.date;
      const sent = await notify.send({ topics: [{ title: key === 'ar' ? 'Media Plan AR' : 'Media Plan USA', body: 'New data for ' + label + ' is now available.', snapshot: snap, account: key, eventType: 'new_day' }] });
      out[key] = { date: snap.date, sent };
      snap.sent = sent;
    } else snap.sent = maintenance ? 'maintenance' : 'first-run';
    save.days = Object.assign({}, state.days || {}, save.days || {}, { [key]: snap });
    // With the new day: the spend alert (day's spend past its plan by the owner's level) and the day streak
    // (3+ days in a row of value at or above the day's plan) go to the team's phones.
    if (prev && !maintenance) {
      const prefs = Object.assign({ alert: 120, roas: 40 }, (await fsGet('server/app-prefs').catch(() => null)) || {});
      const acc = key === 'ar' ? 'AR' : 'USA', sym = key === 'ar' ? '£' : '$';
      const ach = Number(x.spendAchievement), lvl = Number(prefs.alert) || 0;
      if (lvl && isFinite(ach) && ach * 100 >= lvl && Number(x.targetSpend) > 0) {
        await notify.send({ topics: [{ title: '⚠️ Spend is ' + Math.round(ach * 100) + '% of the day\'s plan · ' + acc,
          body: (x.monthName ? x.monthName + ' ' + x.dayNumber + ': ' : '') + 'spent ' + Math.round(Number(x.spend) || 0).toLocaleString('en-GB') + ' against a plan of ' + Math.round(Number(x.targetSpend)).toLocaleString('en-GB') + ' (sheet currency).',
          account: key, eventType: 'spend_alert' }] }).catch(e => console.error('Spend alert: ' + e.message));
        out[key + 'SpendAlert'] = Math.round(ach * 100);
      }
      const rows = ((daysByAccount || {})[key] || []).filter(r => r && r.actual && r.plan && Number(r.plan.value) > 0).sort((p, q) => (p.date < q.date ? -1 : 1));
      let n = 0; for (let i = rows.length - 1; i >= 0; i--) { if (Number(rows[i].actual.value) >= Number(rows[i].plan.value)) n++; else break; }
      if (n >= 3) {
        await notify.send({ topics: [{ title: '🔥 ' + n + ' days in a row above plan · ' + acc,
          body: 'Conversion value met the day\'s plan ' + n + ' days running. Keep it going!', account: key, eventType: 'streak' }] }).catch(e => console.error('Streak: ' + e.message));
        out[key + 'Streak'] = n;
      }
      // ROAS drop: the new day's return fell by the owner's level (40% by default) against the average of the
      // 7 days before it. The push has no numbers; the app shows them when it opens.
      const rl = prefs.roas == null ? 40 : Number(prefs.roas) || 0, sp = Number(x.spend) || 0;
      const before = ((daysByAccount || {})[key] || []).filter(r => r && r.actual && Number(r.actual.spend) > 0 && r.date < x.date).sort((p, q) => (p.date < q.date ? -1 : 1)).slice(-7);
      if (rl && sp > 0 && before.length >= 5 && !(Number(x.targetSpend) > 0 && sp < 0.3 * Number(x.targetSpend))) {
        const avg = before.reduce((t, r) => t + Number(r.actual.value) / Number(r.actual.spend), 0) / before.length;
        const drop = avg > 0 ? 1 - (Number(x.value) || 0) / sp / avg : 0;
        if (drop * 100 >= rl) {
          await notify.send({ topics: [{ title: '📉 ROAS dropped sharply · ' + acc,
            body: 'The latest day\'s return was much lower than usual. Open HEMERA to see why.', account: key, eventType: 'roas_drop' }] }).catch(e => console.error('ROAS drop: ' + e.message));
          out[key + 'RoasDrop'] = Math.round(drop * 100);
        }
      }
      void sym;
    }
    // The last day of the month is in: the month is complete (once per month and account).
    const dim = snap.date ? new Date(Date.UTC(+snap.date.slice(0, 4), +snap.date.slice(5, 7), 0)).getUTCDate() : 0;
    const mk = snap.date.slice(0, 7), closed = Object.assign({}, state.closed || {}, save.closed || {});
    if (prev && !maintenance && dim && snap.dayNumber === dim && closed[key] !== mk) {
      const name = new Date(Date.UTC(+mk.slice(0, 4), +mk.slice(5, 7) - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
      await notify.send({ topics: [{ title: name + ' is complete · ' + (key === 'ar' ? 'AR' : 'USA'),
        body: 'All ' + dim + ' days are in. Plan History and Close the month are ready in Media Plan Lab.', account: key, eventType: 'month_closed' }] });
      closed[key] = mk; save.closed = closed; out[key + 'Closed'] = mk;
    }
  }
  if (Object.keys(save).length) await fsUpdate(DOC.push, s => Object.assign(s || {}, save, save.days ? { days: Object.assign({}, (s && s.days) || {}, save.days) } : {}));
  return out;
}

/* ---------- the move (admin, once) ---------- */
function serialMs(v, tz) { return require('./accounts').serialToMs(v, tz); }
async function adminRestMove([token]) {
  const me = await assertAdmin(token);
  if (await moved()) throw new Error('Already moved to the HEMERA server.');
  const props = await notify.appsScript('restExportProps', [token, false]);
  const tz = (await sheetMeta(ACCESS.SPREADSHEET_ID)).timeZone;
  const meta = await sheetMeta(ACCESS.SPREADSHEET_ID), has = n => meta.sheets.some(s => s.title === n);
  const read = async (name, range) => has(name) ? ((await batchGet(ACCESS.SPREADSHEET_ID, [a1(name, range)]))[0] || []) : [];
  const counts = { shares: 0, usage: 0, plans: 0 };
  // Share counts, one list per month.
  const byMonth = {};
  (await read(SHEETS.shares, 'A2:E')).forEach(r => { const t = serialMs(r[0], tz); if (!t) return; (byMonth[monthOf(t)] = byMonth[monthOf(t)] || []).push({ t, email: norm(r[1]), name: String(r[2] || ''), kind: String(r[3] || ''), acc: String(r[4] || '') }); counts.shares++; });
  const months = {};
  for (const m of Object.keys(byMonth)) { await fsSetList(DOC.shares(m), byMonth[m]); months[m] = byMonth[m].length; }
  await fsSet(DOC.shareMonths, months);
  // Opens and time, one list per day.
  const byDay = {};
  (await read(SHEETS.usage, 'A2:F')).forEach(r => { const t = serialMs(r[0], tz); if (!t || (r[3] !== 'open' && r[3] !== 'time')) return; (byDay[dayOf(t)] = byDay[dayOf(t)] || []).push({ t, email: norm(r[1]), name: String(r[2] || ''), kind: r[3], sec: Number(r[4]) || 0, acc: String(r[5] || '') }); counts.usage++; });
  const days = {};
  for (const d of Object.keys(byDay)) { await fsSetList(DOC.usage(d), byDay[d]); days[d] = 1; }
  await fsSet(DOC.usageDays, days);
  // Plan history.
  const plans = {};
  (await read(SHEETS.plans, 'A2:E')).forEach(r => { try { const s = JSON.parse(String(r[4])); (plans[String(r[0])] = plans[String(r[0])] || []).push(s); counts.plans++; } catch (e) {} });
  for (const k of Object.keys(plans)) await fsSet(DOC.plans(k), { items: plans[k] });
  // Notifications carry on from where Apps Script stopped (no repeat, nothing missed).
  await fsSet(DOC.push, { days: props.pushDays || {}, releaseTag: props.releaseTag || '', releaseCheckAt: Date.now() });
  if (props.serverMailAt) await fsSet(DOC.serverMail, { at: props.serverMailAt });
  await fsSet(DOC.mode, { mode: 'firebase', at: Date.now(), by: me.email, counts });
  modeCache = { at: Date.now(), on: true };
  // From now on Apps Script stops its own notifications and these calls.
  await notify.appsScript('restExportProps', [token, true]);
  return counts;
}

async function call(fn, args) {
  if (fn === 'adminRestMove') return adminRestMove(args);
  if (fn === 'adminRestMoveStatus') {
    await assertAdmin(args[0]);
    const m = (await fsGet(DOC.mode)) || { mode: 'appsscript' };
    m.mail = notify.mailReady() ? 'Gmail' : 'Apps Script';
    try { await notify.fcm(notify.topicMessage({ title: 'check' }), true); m.push = 'Firebase'; } catch (e) { m.push = e.denied ? 'Apps Script (no permission yet)' : 'Apps Script'; }
    return m;
  }
  if (!(await moved())) return notify.appsScript(fn, args);
  return R[fn](args);
}
const FNS = Object.keys(R).concat(['adminRestMove', 'adminRestMoveStatus']);

module.exports = { epicFile, reportFile, call, FNS, pushChecks, pushState, serverSwitchEmail, moved, fxRefreshIfDue, _season: { greetingEmail, seasonLastYear, seasonTotals, seasonEmailHtml, seasonsDue, nextSeason, seasonLeads } };
