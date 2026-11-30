'use strict';
// Πρόγραμμα: ζώνες, κανόνες, πρότυπα, έλεγχος ωραρίου.
const { clamp, uid } = require('./util');

const ZC = ['#4F6BED', '#16A394', '#E58A1F', '#D0476B', '#8A5CF0', '#2E9BD6', '#6E9A1E', '#C2563A'];
const T_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const RULES0 = {
  queueSize: 5, noRepeatTracks: 40, noRepeatMin: 120, artistSep: 8, maxGenreRun: 3,
  energyMode: 'smooth', energyStep: 1, rampLen: 8, maxBpmJump: 10, novelty: 50,
  mixMode: 'crossfade', xfade: 6, curve: 'equal', gap: 1.5,
  tempoSync: false, tempoLimit: 6, introSkip: 0, maxPlay: 0, jingleEvery: 0,
  normalize: 'loudnorm'
};

const newZone = () => ({
  id: uid(), name: 'Νέα ζώνη', color: ZC[0], enabled: true,
  days: [true, true, true, true, true, true, true], start: '09:00', end: '17:00',
  genres: {}, eMin: 1, eMax: 5, bMin: 0, bMax: 0, yMin: 0, yMax: 0, clock: '', xfade: '', gain: 0
});

const FALLBACK = {
  id: '_', name: 'Ελεύθερη ροή', color: '#8A94A6', enabled: true,
  days: [true, true, true, true, true, true, true], start: '00:00', end: '00:00', genres: {},
  eMin: 1, eMax: 5, bMin: 0, bMax: 0, yMin: 0, yMax: 0, clock: '', xfade: '', gain: 0
};

function normZone(z) {
  const d = newZone(), o = Object.assign({}, d, z || {});
  o.id = String(o.id || uid()).slice(0, 40);
  o.name = String(o.name || 'Ζώνη').slice(0, 60);
  o.color = (ZC.includes(o.color) || /^#[0-9a-f]{6}$/i.test(o.color)) ? o.color : ZC[0];
  o.enabled = o.enabled !== false;
  o.days = Array.isArray(o.days) && o.days.length === 7 ? o.days.map(Boolean) : d.days;
  if (!T_RE.test(o.start)) o.start = d.start;
  if (!T_RE.test(o.end)) o.end = d.end;
  const gs = {};
  if (o.genres && typeof o.genres === 'object') {
    for (const k in o.genres) { const w = Math.round(+o.genres[k]); if (w > 0) gs[String(k).slice(0, 60)] = clamp(w, 1, 5); }
  }
  o.genres = gs;
  o.eMin = clamp(Math.round(+o.eMin) || 1, 1, 5);
  o.eMax = clamp(Math.round(+o.eMax) || 5, 1, 5);
  if (o.eMin > o.eMax) [o.eMin, o.eMax] = [o.eMax, o.eMin];
  ['bMin', 'bMax', 'yMin', 'yMax'].forEach(k => { o[k] = Math.max(0, Math.round(+o[k]) || 0); });
  o.clock = String(o.clock || '').slice(0, 300);
  o.xfade = (o.xfade === '' || o.xfade == null || isNaN(+o.xfade)) ? '' : clamp(+o.xfade, 0, 20);
  o.gain = clamp(+o.gain || 0, -12, 6);
  return o;
}

function normRules(src) {
  const r = Object.assign({}, RULES0, src || {});
  for (const k in RULES0) {
    if (typeof RULES0[k] === 'number') r[k] = Number.isFinite(+r[k]) ? +r[k] : RULES0[k];
    else if (typeof RULES0[k] === 'boolean') r[k] = !!r[k];
  }
  r.queueSize = clamp(Math.round(r.queueSize), 2, 12);
  r.noRepeatTracks = clamp(Math.round(r.noRepeatTracks), 0, 500);
  r.noRepeatMin = clamp(Math.round(r.noRepeatMin), 0, 1440);
  r.artistSep = clamp(Math.round(r.artistSep), 0, 60);
  r.maxGenreRun = clamp(Math.round(r.maxGenreRun), 0, 20);
  r.energyStep = clamp(Math.round(r.energyStep), 1, 4);
  r.rampLen = clamp(Math.round(r.rampLen), 3, 60);
  r.maxBpmJump = clamp(r.maxBpmJump, 0, 100);
  r.novelty = clamp(r.novelty, 0, 100);
  r.xfade = clamp(r.xfade, 0, 20);
  r.gap = clamp(r.gap, 0, 15);
  r.tempoLimit = clamp(r.tempoLimit, 1, 12);
  r.introSkip = clamp(r.introSkip, 0, 120);
  r.maxPlay = clamp(r.maxPlay, 0, 3600);
  r.jingleEvery = clamp(Math.round(r.jingleEvery), 0, 50);
  if (!['free', 'smooth', 'ramp', 'wave'].includes(r.energyMode)) r.energyMode = 'smooth';
  if (!['crossfade', 'gap', 'cut'].includes(r.mixMode)) r.mixMode = 'crossfade';
  if (!['equal', 'linear'].includes(r.curve)) r.curve = 'equal';
  if (!['off', 'loudnorm', 'dynaudnorm'].includes(r.normalize)) r.normalize = 'loudnorm';
  return r;
}

function normProfile(p) {
  const o = { id: String((p && p.id) || uid()).slice(0, 40), name: String((p && p.name) || 'Πρόγραμμα').slice(0, 60) };
  o.zones = Array.isArray(p && p.zones) ? p.zones.slice(0, 40).map(normZone) : [];
  o.rules = normRules(p && p.rules);
  return o;
}

const mkProfile = (name, zones) => ({ id: uid(), name, zones, rules: Object.assign({}, RULES0) });

function Z(name, ci, days, start, end, genres, o) {
  return Object.assign(newZone(), { name, color: ZC[ci], days: days.map(Boolean), start, end, genres }, o || {});
}
const ALL = [1, 1, 1, 1, 1, 1, 1];

// Τα πρότυπα δεν γνωρίζουν τα είδη της δικής σου βιβλιοθήκης. Η λίστα genres μένει κενή
// (παίζουν όλα τα είδη) και οριοθετούν ώρες και ενέργεια. Τα είδη ορίζονται από τον διαχειριστή.
const TEMPLATES = [
  {
    name: 'Καφέ–Μπαρ 24ωρο', zones: () => [
      Z('Βράδυ Παρ–Σάβ', 3, [0, 0, 0, 0, 1, 1, 0], '21:00', '04:00', {}, { eMin: 3, eMax: 5, xfade: 8 }),
      Z('Πρωινός καφές', 2, ALL, '07:00', '11:00', {}, { eMin: 1, eMax: 2 }),
      Z('Μεσημέρι', 1, ALL, '11:00', '17:00', {}, { eMin: 2, eMax: 3 }),
      Z('Happy hour', 5, ALL, '17:00', '21:00', {}, { eMin: 3, eMax: 4 }),
      Z('Βράδυ Κυρ–Πέμ', 4, [1, 1, 1, 1, 0, 0, 1], '21:00', '01:00', {}, { eMin: 2, eMax: 4 }),
      Z('Νύχτα', 0, ALL, '01:00', '07:00', {}, { eMin: 1, eMax: 2 })]
  },
  {
    name: 'Club night', zones: () => [
      Z('Peak time', 3, ALL, '22:00', '02:00', {}, { eMin: 4, eMax: 5 }),
      Z('Warm-up', 2, ALL, '19:00', '22:00', {}, { eMin: 2, eMax: 4 }),
      Z('After', 4, ALL, '02:00', '06:00', {}, { eMin: 1, eMax: 3 }),
      Z('Ημέρα', 1, ALL, '06:00', '19:00', {}, { eMin: 1, eMax: 3 })]
  },
  { name: 'Ποικιλία 24ωρο', zones: () => [Z('Όλο το 24ωρο', 0, ALL, '00:00', '00:00', {}, {})] },
  { name: 'Κενό (ελεύθερη ροή)', zones: () => [] }
];

/* ---------- ωράριο ---------- */
const tmin = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };

function zoneAtDM(zones, d, m) {
  for (const z of zones) {
    if (!z.enabled) continue;
    const s = tmin(z.start), e = tmin(z.end);
    let ok;
    if (s === e) ok = z.days[d];
    else if (s < e) ok = z.days[d] && m >= s && m < e;
    else ok = (z.days[d] && m >= s) || (z.days[(d + 6) % 7] && m < e);
    if (ok) return z;
  }
  return null;
}
const zoneAt = (zones, date) => zoneAtDM(zones, (date.getDay() + 6) % 7, date.getHours() * 60 + date.getMinutes());

function nextChange(zones, date) {
  const cur = zoneAt(zones, date), ci = cur ? cur.id : '';
  const t = new Date(date.getTime()); t.setSeconds(0, 0);
  for (let i = 1; i <= 2016; i++) {
    const x = new Date(t.getTime() + i * 300000);
    const z = zoneAt(zones, x);
    if ((z ? z.id : '') !== ci) return { date: x, zone: z };
  }
  return null;
}

module.exports = { ZC, RULES0, FALLBACK, newZone, normZone, normRules, normProfile, mkProfile, TEMPLATES, zoneAt, zoneAtDM, nextChange };
