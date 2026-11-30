/* Λογική προγράμματος: ζώνες, κανόνες, πρότυπα. Τρέχει και στον διακομιστή και στη σελίδα διαχείρισης.
   Η μορφή του προγράμματος είναι ίδια με της web εφαρμογής Auto DJ, άρα γίνεται εισαγωγή/εξαγωγή μεταξύ τους. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Sched = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const uid = () => Math.random().toString(36).slice(2, 9);
  const DAYS = ['Δευ', 'Τρί', 'Τετ', 'Πέμ', 'Παρ', 'Σάβ', 'Κυρ'];
  const ZC = ['#4F6BED', '#16A394', '#E58A1F', '#D0476B', '#8A5CF0', '#2E9BD6', '#6E9A1E', '#C2563A'];
  const ICONS = ['music', 'mic', 'headphones', 'coffee', 'sun', 'moon', 'fire', 'heart', 'star', 'party', 'car', 'book', 'guitar', 'drum', 'piano', 'horn', 'wave', 'bolt', 'globe', 'palm', 'cloud', 'skull', 'crown', 'wine', 'dumbbell', 'hat', 'disc'];
  const THEMES = ['ape1', 'neon', 'jazz', 'rock', 'lofi', 'retro', 'studio', 'synth', 'vinyl', 'gold', 'terminal'];
  const T_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

  const RULES0 = {
    queueSize: 5, noRepeatTracks: 40, noRepeatMin: 120, artistSep: 8, maxGenreRun: 3,
    energyMode: 'smooth', energyStep: 1, rampLen: 8, maxBpmJump: 10, novelty: 50,
    mixMode: 'crossfade', xfade: 6, curve: 'equal', gap: 1.5, tempoSync: false, tempoLimit: 6,
    introSkip: 0, maxPlay: 0, jingleEvery: 0, normalize: 'loudnorm', harmonic: 0, harmonicStrict: false, harmonicBoost: true
  };

  const newZone = () => ({
    id: uid(), name: 'Νέα ζώνη', color: ZC[0], enabled: true, days: [true, true, true, true, true, true, true],
    start: '09:00', end: '17:00', genres: {}, eMin: 1, eMax: 5, bMin: 0, bMax: 0, yMin: 0, yMax: 0, clock: '', xfade: '', gain: 0, desc: '', icon: 'music', theme: '', folder: ''
  });
  const FALLBACK = {
    id: '_', name: 'Ελεύθερη ροή', color: '#8A94A6', enabled: true, days: [true, true, true, true, true, true, true],
    start: '00:00', end: '00:00', genres: {}, eMin: 1, eMax: 5, bMin: 0, bMax: 0, yMin: 0, yMax: 0, clock: '', xfade: '', gain: 0, desc: '', icon: 'music', theme: '', folder: ''
  };

  function normZone(z) {
    const d = newZone(), o = Object.assign({}, d, z || {});
    o.id = String(o.id || uid()).slice(0, 24);
    o.name = String(o.name || 'Ζώνη').slice(0, 60);
    o.color = ZC.includes(o.color) || /^#[0-9a-f]{6}$/i.test(o.color) ? o.color : ZC[0];
    o.enabled = o.enabled !== false;
    o.days = Array.isArray(o.days) && o.days.length === 7 ? o.days.map(Boolean) : d.days;
    if (!T_RE.test(o.start)) o.start = d.start;
    if (!T_RE.test(o.end)) o.end = d.end;
    const gs = {};
    if (o.genres && typeof o.genres === 'object') {
      for (const k in o.genres) { const w = Math.round(+o.genres[k]); if (w > 0) gs[String(k).slice(0, 80)] = clamp(w, 1, 5); }
    }
    o.genres = gs;
    o.eMin = clamp(Math.round(+o.eMin) || 1, 1, 5);
    o.eMax = clamp(Math.round(+o.eMax) || 5, 1, 5);
    if (o.eMin > o.eMax) { const t = o.eMin; o.eMin = o.eMax; o.eMax = t; }
    ['bMin', 'bMax', 'yMin', 'yMax'].forEach(k => { o[k] = Math.max(0, Math.round(+o[k]) || 0); });
    o.clock = String(o.clock || '').slice(0, 300);
    o.xfade = (o.xfade === '' || o.xfade == null || isNaN(+o.xfade)) ? '' : clamp(+o.xfade, 0, 20);
    o.gain = clamp(+o.gain || 0, -12, 6);
    o.desc = String(o.desc || '').replace(/\r/g, '').slice(0, 600);
    o.icon = ICONS.includes(o.icon) ? o.icon : 'music';
    o.theme = THEMES.includes(o.theme) ? o.theme : '';
    o.folder = String(o.folder || '').trim().slice(0, 400);
    return o;
  }
  function normProfile(p) {
    const o = { id: String((p && p.id) || uid()).slice(0, 24), name: String((p && p.name) || 'Πρόγραμμα').slice(0, 60) };
    o.zones = Array.isArray(p && p.zones) ? p.zones.slice(0, 40).map(normZone) : [];
    const r = Object.assign({}, RULES0, (p && p.rules) || {});
    for (const k in RULES0) {
      if (typeof RULES0[k] === 'number') r[k] = Number.isFinite(+r[k]) ? +r[k] : RULES0[k];
      else if (typeof RULES0[k] === 'boolean') r[k] = !!r[k];
    }
    r.queueSize = clamp(Math.round(r.queueSize), 2, 12);
    r.noRepeatTracks = clamp(Math.round(r.noRepeatTracks), 0, 2000);
    r.noRepeatMin = clamp(Math.round(r.noRepeatMin), 0, 1440);
    r.artistSep = clamp(Math.round(r.artistSep), 0, 100);
    r.maxGenreRun = clamp(Math.round(r.maxGenreRun), 0, 50);
    r.novelty = clamp(r.novelty, 0, 100);
    r.xfade = clamp(r.xfade, 0, 20);
    r.gap = clamp(r.gap, 0, 30);
    r.tempoLimit = clamp(r.tempoLimit, 1, 12);
    r.introSkip = clamp(r.introSkip, 0, 120);
    r.harmonic = clamp(Math.round(r.harmonic), 0, 100);
    r.maxPlay = clamp(r.maxPlay, 0, 3600);
    r.jingleEvery = clamp(Math.round(r.jingleEvery), 0, 100);
    r.maxBpmJump = clamp(r.maxBpmJump, 0, 100);
    r.energyStep = clamp(Math.round(r.energyStep), 1, 4);
    r.rampLen = clamp(Math.round(r.rampLen), 2, 60);
    if (!['free', 'smooth', 'ramp', 'wave'].includes(r.energyMode)) r.energyMode = 'smooth';
    if (!['crossfade', 'gap', 'cut'].includes(r.mixMode)) r.mixMode = 'crossfade';
    if (!['equal', 'linear'].includes(r.curve)) r.curve = 'equal';
    if (!['off', 'loudnorm'].includes(r.normalize)) r.normalize = 'loudnorm';
    o.rules = r;
    return o;
  }

  const tmin = s => { const a = s.split(':').map(Number); return a[0] * 60 + a[1]; };
  // d: 0=Δευτέρα … 6=Κυριακή, m: λεπτά από τα μεσάνυχτα
  function zoneAtDM(profile, d, m) {
    for (const z of profile.zones) {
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
  const zoneAt = (profile, date) => zoneAtDM(profile, (date.getDay() + 6) % 7, date.getHours() * 60 + date.getMinutes());
  function nextChange(profile, date) {
    const cur = zoneAt(profile, date), ci = cur ? cur.id : '';
    const t = new Date(date.getTime()); t.setSeconds(0, 0);
    for (let i = 1; i <= 2016; i++) {
      const x = new Date(t.getTime() + i * 300000), z = zoneAt(profile, x);
      if ((z ? z.id : '') !== ci) return { date: x, zone: z };
    }
    return null;
  }
  function zoneSummary(z) {
    const d = z.days; let ds;
    if (d.every(Boolean)) ds = 'Κάθε μέρα';
    else if (d.slice(0, 5).every(Boolean) && !d[5] && !d[6]) ds = 'Δευ–Παρ';
    else if (!d.slice(0, 5).some(Boolean) && d[5] && d[6]) ds = 'Σαβ–Κυρ';
    else ds = DAYS.filter((_, i) => d[i]).join(', ') || 'Καμία ημέρα';
    return ds + ' · ' + (z.start === z.end ? 'όλο το 24ωρο' : z.start + '–' + z.end) + (z.folder ? ' · φάκελος: ' + String(z.folder).split(/[\\/]/).filter(Boolean).pop() : '');
  }

  const ALL = [1, 1, 1, 1, 1, 1, 1];
  function Z(name, ci, days, start, end, o) {
    return Object.assign(newZone(), { name, color: ZC[ci], days: days.map(Boolean), start, end }, o || {});
  }
  // Τα πρότυπα δεν εξαρτώνται από ονόματα ειδών: χρησιμοποιούν εύρος ενέργειας. Τα είδη μπαίνουν μετά από τον διαχειριστή.
  const TEMPLATES = [
    { name: 'Ημερήσιος κύκλος (ανά ενέργεια)', zones: () => [
      Z('Πρωί', 2, ALL, '07:00', '11:00', { eMin: 1, eMax: 3 }),
      Z('Μεσημέρι', 1, ALL, '11:00', '17:00', { eMin: 2, eMax: 4 }),
      Z('Απόγευμα', 5, ALL, '17:00', '21:00', { eMin: 3, eMax: 4 }),
      Z('Βράδυ', 3, ALL, '21:00', '01:00', { eMin: 3, eMax: 5 }),
      Z('Νύχτα', 0, ALL, '01:00', '07:00', { eMin: 1, eMax: 2 })] },
    { name: 'Εργάσιμες και Σαββατοκύριακο', zones: () => [
      Z('Σαββατοκύριακο', 3, [0, 0, 0, 0, 0, 1, 1], '00:00', '00:00', { eMin: 2, eMax: 5 }),
      Z('Εργάσιμες πρωί', 2, [1, 1, 1, 1, 1, 0, 0], '07:00', '13:00', { eMin: 1, eMax: 3 }),
      Z('Εργάσιμες απόγευμα', 1, [1, 1, 1, 1, 1, 0, 0], '13:00', '19:00', { eMin: 2, eMax: 4 }),
      Z('Εργάσιμες βράδυ', 4, [1, 1, 1, 1, 1, 0, 0], '19:00', '07:00', { eMin: 2, eMax: 4 })] },
    { name: 'Ελεύθερη ροή 24ωρο', zones: () => [Z('Όλο το 24ωρο', 0, ALL, '00:00', '00:00', {})] },
    { name: 'Κενό (χωρίς ζώνες)', zones: () => [] }
  ];
  const mkProfile = (name, zones) => ({ id: uid(), name, zones, rules: Object.assign({}, RULES0) });

  return { DAYS, ZC, ICONS, THEMES, T_RE, RULES0, FALLBACK, TEMPLATES, newZone, normZone, normProfile, zoneAtDM, zoneAt, nextChange, zoneSummary, mkProfile, uid };
});
