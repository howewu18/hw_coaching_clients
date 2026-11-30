/* Client reminders: run by .github/workflows/reminders.yml. GitHub's free timer is asked for every 10 minutes but in
   practice fires only a few times a day at unpredictable times, so each nudge stays valid for a long stretch (below)
   and goes out on the first run that lands inside it.
   For each client with reminders.on === true and at least one device token, it can send:
     - foodMid  (optional, e.g. 12:30): nothing in the food log yet today
     - food     (default 20:00):        still nothing in the food log today
     - trainAM  (optional, e.g. 07:30): on a training day, a heads-up that a session is planned (skipped if already logged)
     - train    (default 18:00):        on a training day, no session logged today
     - checkin  (Sunday, default 18:00): this week's check-in isn't done yet          (reminders.checkin: time or false)
     - summary  (Sunday, same time):    praise for the week so far                     (reminders.summary: false turns it off)
     - checkinLate (Monday from 12:00): last week's check-in is still open
     - quiet    (from 11:00):           nothing at all logged yesterday, the day before, or today; at most every 3 days
                                                                                       (reminders.quiet: false turns it off)
   Training days are the days the client picked for this week in their last check-in, otherwise reminders.trainDays.
   Times are in the client's own time zone (saved by their phone). Each nudge goes out at most once a day and never on
   holiday dates. A morning or midday nudge stays valid until its evening partner's time; an evening nudge stays valid
   for 5 hours; nothing is sent after 10:30pm. Logging a set counts as training even if the session button wasn't tapped.
   When several nudges are due in the same run they go out as ONE notification.
   The repo is public, so this script never prints client names, links or tokens: counts only. */
'use strict';

const BASE_URL = 'https://howewu18.github.io/hw_coaching_clients/';
const COLLECTION = 'clients_v2';
const COACH = 'Howe';
const DEFAULT_TZ = 'Australia/Brisbane';
const LATE_MAX = 300;            /* minutes a nudge stays valid when it has no later partner */
const QUIET_FROM = 22 * 60 + 30; /* nothing is sent from 10:30pm local time */
const QUIET_GAP = 3;             /* days between two "gone quiet" nudges */
const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MSG = {
  foodMid: { title: 'Food log',     body: 'Log what you’ve eaten so far today.' },
  food:    { title: 'Food log',     body: 'Nothing logged yet today.' },
  trainAM: { title: 'Training day', body: 'Session planned today.' },
  train:   { title: 'Training day', body: 'No session logged yet today.' },
  checkin: { title: 'Weekly check-in', body: 'Your check-in is ready. Two minutes, and ' + COACH + ' has what he needs for next week.' },
  checkinLate: { title: 'Weekly check-in', body: 'Last week’s check-in is still open. Two minutes and you’re done.' },
  quiet:   { title: 'Still with me?', body: 'Nothing logged for a couple of days. All good? One meal photo or a quick weigh-in gets you back on track.' },
  test:  { title: 'Reminders',    body: 'Test: reminders are working on this device.' }
};

function localParts(now, tz) {
  let f;
  try { f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }); }
  catch (e) { f = new Intl.DateTimeFormat('en-GB', { timeZone: DEFAULT_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }); }
  const p = {}; f.formatToParts(now).forEach(x => { p[x.type] = x.value; });
  return { date: p.year + '-' + p.month + '-' + p.day, minutes: (+p.hour % 24) * 60 + (+p.minute), dow: p.weekday.slice(0, 3) };
}
function toMin(s, dflt) { const m = /^(\d{2}):(\d{2})$/.exec(s || dflt || ''); return m ? (+m[1]) * 60 + (+m[2]) : null; }
function addDays(date, n) { const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
/* Last minute (exclusive) a nudge set for minute t may still be sent. partner = the later nudge of the same kind, if any. */
function validUntil(t, partner) {
  if (t >= QUIET_FROM) return Math.min(t + 60, 24 * 60);   /* a time deliberately set late still gets an hour */
  return Math.min(partner != null && partner > t ? partner : t + LATE_MAX, QUIET_FROM);
}
function inWindow(nowMin, t, partner) { return t != null && nowMin >= t && nowMin < validUntil(t, partner); }
function onHoliday(doc, date) { return (doc.holidays || []).some(h => h && h.from && h.to && date >= h.from && date <= h.to); }

/* What the client logged, by date. Coach-entered weigh-ins and food don't count as the client being active. */
function activity(doc) {
  const gone = new Set((doc.photos || []).filter(x => x && x.status === 'removed').map(x => x.id));
  const foodPhoto = new Set(), any = new Set(), trained = new Set(), food = {};
  (doc.photos || []).forEach(x => { if (x && !x.status && x.date && !gone.has(x.id)) { any.add(x.date); if (x.kind === 'food') foodPhoto.add(x.date); } });
  (doc.food || []).forEach(x => { if (!x || !x.date) return; (food[x.date] = food[x.date] || []).push(x); if (x.src !== 'coach') any.add(x.date); });
  (doc.sessions || []).concat(doc.liftLog || []).forEach(x => { if (x && x.date) { trained.add(x.date); if (x.src !== 'coach') any.add(x.date); } });
  (doc.bodyweight || []).forEach(x => { if (x && x.date && x.src !== 'coach') any.add(x.date); });
  (doc.checkins || []).forEach(x => { if (x && x.src === 'client' && x.date) any.add(x.date); });
  return { any, trained, food, foodPhoto };
}
function clientCheckin(doc, ws) { return (doc.checkins || []).some(c => c && c.src === 'client' && c.ws === ws); }

/* Praise-first numbers for the week from Monday ws up to and including date. */
function weekStats(doc, A, ws, date) {
  const days = []; for (let d = ws; d <= date; d = addDays(d, 1)) days.push(d);
  const r = doc.reminders || {};
  const planned = (doc.program && +doc.program.perWeek) || (Array.isArray(r.trainDays) ? r.trainDays.length : 0) || 3;
  const prot = days.filter(d => A.food[d]).map(d => A.food[d].reduce((t, x) => t + (+x.protein || 0), 0));
  return {
    days: days.length,
    sessions: days.filter(d => A.trained.has(d)).length, planned,
    foodDays: days.filter(d => A.food[d] || A.foodPhoto.has(d)).length,
    protein: prot.length ? Math.round(prot.reduce((t, x) => t + x, 0) / prot.length) : null,
    proteinTarget: (doc.targets && +doc.targets.protein) || null,
    active: days.some(d => A.any.has(d))
  };
}

/* Pure: which nudges are due for this client right now, plus the numbers a summary needs. */
function dueReminders(doc, now) {
  const r = doc.reminders || {}, push = doc.push || {}, sent = push.sent || {};
  if (r.on !== true || !(push.tokens || []).length) return { date: null, due: [] };
  const L = localParts(now, push.tz || DEFAULT_TZ), due = [];
  if (onHoliday(doc, L.date)) return { date: L.date, due };
  const A = activity(doc), ws = addDays(L.date, -WD.indexOf(L.dow));
  const sd = doc.goal && doc.goal.startDate, start = /^\d{4}-\d{2}-\d{2}$/.test(sd || '') ? sd : '2000-01-01';
  const noFood = !A.foodPhoto.has(L.date) && !A.food[L.date];
  const noSession = !A.trained.has(L.date);
  /* the client's own plan for this week (from their last check-in) beats the coach's default days */
  const plan = (doc.checkins || []).filter(c => c && c.src === 'client' && c.nextWeek === ws && Array.isArray(c.nextDays)).pop();
  const days = plan ? plan.nextDays : r.trainDays;
  const trainDay = Array.isArray(days) && days.indexOf(L.dow) >= 0;
  const foodAt = r.food === false ? null : toMin(r.food, '20:00'), trainAt = r.train === false ? null : toMin(r.train, '18:00');
  const ckAt = r.checkin === false ? null : toMin(r.checkin, '18:00');
  const quiet = r.quiet !== false && L.date >= addDays(start, 3)
    && ![L.date, addDays(L.date, -1), addDays(L.date, -2)].some(d => A.any.has(d))
    && !(sent.quiet && sent.quiet > addDays(L.date, -QUIET_GAP));
  const stats = L.dow === 'Sun' ? weekStats(doc, A, ws, L.date) : null;
  /* [kind, time setting, default time (null = off unless set), condition, later partner's time] */
  [['foodMid', r.foodMid, null, noFood, foodAt],
   ['food', r.food, '20:00', noFood, null],
   ['trainAM', r.trainAM, null, trainDay && noSession, trainAt],
   ['train', r.train, '18:00', trainDay && noSession, null],
   ['checkin', r.checkin, '18:00', L.dow === 'Sun' && start <= L.date && !clientCheckin(doc, ws), QUIET_FROM],
   ['summary', r.summary === false ? false : (r.checkin || '18:00'), '18:00', L.dow === 'Sun' && !!stats && stats.active, QUIET_FROM],
   ['checkinLate', ckAt == null ? false : '12:00', null, L.dow === 'Mon' && start <= addDays(ws, -1) && !clientCheckin(doc, addDays(ws, -7)), QUIET_FROM],
   ['quiet', r.quiet === false ? false : '11:00', null, quiet, QUIET_FROM]].forEach(([kind, val, dflt, cond, partner]) => {
    if (val === false || !cond || sent[kind] === L.date) return;
    if (inWindow(L.minutes, toMin(val, dflt), partner)) due.push(kind);
  });
  return { date: L.date, due, stats };
}

const DEAD = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'];

function praise(s) {
  const parts = [];
  if (s.sessions > 0) parts.push(s.sessions + '/' + s.planned + ' sessions');
  if (s.foodDays > 0) parts.push('food logged ' + s.foodDays + ' of ' + s.days + ' days');
  if (s.protein != null && s.proteinTarget) parts.push('protein avg ' + s.protein + 'g' + (s.protein >= s.proteinTarget * 0.95 ? ', on target' : ''));
  const lead = s.sessions >= s.planned && s.foodDays >= s.days - 1 ? 'Strong week' : (s.sessions >= s.planned || s.foodDays >= s.days - 1) ? 'Solid week' : 'Your week';
  return parts.length ? lead + ': ' + parts.join(' · ') + '.' : 'New week tomorrow.';
}

/* One notification for everything due in this run. Priority: gone quiet > weekly (summary/check-in) > daily nudges. */
function messageFor(kinds, info) {
  if (kinds.indexOf('quiet') >= 0) return MSG.quiet;
  const has = k => kinds.indexOf(k) >= 0;
  const food = has('food') || has('foodMid'), train = has('train') || has('trainAM');
  const tail = (food ? ' Today’s food log is still empty.' : '') + (train ? ' No session logged today.' : '');
  if (has('summary') || has('checkin')) {
    const p = has('summary') && info && info.stats ? praise(info.stats) : '';
    if (has('checkin')) return { title: p ? 'Your week' : MSG.checkin.title, body: (p ? p + ' Your check-in is ready: two minutes.' : MSG.checkin.body) + tail };
    return { title: 'Your week', body: p + tail };
  }
  if (has('checkinLate')) return { title: MSG.checkinLate.title, body: MSG.checkinLate.body + tail };
  if (kinds.length === 1) return MSG[kinds[0]];
  if (food && train) return { title: 'Today', body: 'Nothing in your food log yet, and no session logged.' };
  return MSG[kinds[kinds.length - 1]];
}

async function main(admin, now) {
  const mode = (process.env.MODE || 'normal').trim();
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new Error('FIREBASE_SERVICE_ACCOUNT secret is missing');
  admin = admin || require('firebase-admin');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const db = admin.firestore(), FieldValue = admin.firestore.FieldValue;
  now = now || new Date();
  const snap = await db.collection(COLLECTION).where('reminders.on', '==', true).get();
  const tally = { clients: snap.size, withDevices: 0, due: 0, sent: 0, failed: 0, removedTokens: 0 };

  for (const d of snap.docs) {
    const doc = d.data(), tokens = ((doc.push && doc.push.tokens) || []).filter(t => typeof t === 'string' && t);
    if (!tokens.length) continue;
    tally.withDevices++;
    const info = mode === 'test' ? { due: ['test'] } : dueReminders(doc, now), kinds = info.due;
    if (!kinds.length) continue;
    tally.due += kinds.length;
    if (mode === 'dry') continue;
    const date = localParts(now, (doc.push && doc.push.tz) || DEFAULT_TZ).date;
    const res = await admin.messaging().sendEachForMulticast({
      tokens,
      notification: messageFor(kinds, info),
      webpush: { notification: { icon: BASE_URL + 'icon-192.png' }, fcmOptions: { link: BASE_URL + '?c=' + encodeURIComponent(d.id) } }
    });
    const dead = [];
    res.responses.forEach((x, i) => {
      if (x.success) return;
      const code = x.error && x.error.code; console.log('send error:', code);
      if (DEAD.indexOf(code) >= 0) dead.push(tokens[i]);
    });
    tally.sent += res.successCount; tally.failed += res.failureCount;
    const u = {};
    if (dead.length) { u['push.tokens'] = FieldValue.arrayRemove(...dead); tally.removedTokens += dead.length; }
    /* mark as sent if it reached a device, or if every token was dead (nothing left to retry) */
    if (mode !== 'test' && (res.successCount > 0 || dead.length === tokens.length)) kinds.forEach(k => { u['push.sent.' + k] = date; });
    if (Object.keys(u).length) await d.ref.update(u);
  }
  console.log('mode=' + mode, JSON.stringify(tally));
}

module.exports = { localParts, dueReminders, toMin, validUntil, messageFor, praise, addDays, main };
if (require.main === module) main().catch(err => { console.error('reminders failed:', err.code || err.message); process.exit(1); });
