'use strict';
// Προγραμματιστής: επιλέγει τα επόμενα κομμάτια με βάση ζώνες και κανόνες.
const { uid } = require('./util');
const P = require('./program');

function wrand(pairs) {
  let s = 0; for (const p of pairs) s += p[1];
  let x = Math.random() * s;
  for (const p of pairs) { x -= p[1]; if (x <= 0) return p[0]; }
  return pairs[pairs.length - 1][0];
}

class Scheduler {
  constructor(program, library) {
    this.program = program;   // { profiles, current, lib }
    this.lib = library;
    this.queue = [];
    this.history = [];
    this.cur = null;
    this.pending = null;
    this.playedAt = new Map();
    this.clockPos = {};
    this.sinceJingle = 0;
    this.pickCount = 0;
    this.simOffset = 0;
    this.remainingCur = () => 0;     // ορίζεται από τη μηχανή: δευτερόλεπτα που απομένουν στο τρέχον
    this.onChange = () => { };
  }

  prof() { return this.program.profiles.find(p => p.id === this.program.current) || this.program.profiles[0]; }
  rules() { return this.prof().rules; }
  now() { return new Date(Date.now() + this.simOffset); }
  zoneAt(date) { return P.zoneAt(this.prof().zones, date); }
  zoneById(id) { return id === '_' ? P.FALLBACK : (this.prof().zones.find(z => z.id === id) || P.FALLBACK); }

  mkEntry(track, zone, note) {
    return { eid: uid(), track, zoneId: zone.id, zoneName: zone.name, color: zone.color, note: note || '', airAt: 0, kind: track.kind };
  }

  estDur(en) {
    const R = this.rules();
    let d = (en.track.len || 200) - (en.track.kind === 'music' ? R.introSkip : 0);
    if (R.maxPlay > 0) d = Math.min(d, R.maxPlay);
    return Math.max(8, d);
  }

  nextAirDate() {
    const R = this.rules(), xf = R.mixMode === 'crossfade' ? R.xfade : 0;
    let sec = 0;
    if (this.cur) sec += Math.max(0, this.remainingCur());
    if (this.pending) sec += Math.max(5, this.estDur(this.pending) - xf);
    for (const q of this.queue) sec += Math.max(5, this.estDur(q) - xf);
    return new Date(this.now().getTime() + sec * 1000);
  }

  /* ---- επιλογή ---- */
  zoneWeights(z, pool) {
    const avail = new Set(pool.map(t => t.genre));
    const w = {};
    const keys = Object.keys(z.genres || {}).filter(k => z.genres[k] > 0 && avail.has(k));
    if (keys.length) keys.forEach(k => { w[k] = z.genres[k]; });
    else avail.forEach(n => { w[n] = 1; });
    return w;
  }

  energyPenalty(t, prev, zone, R) {
    if (!t.energy) return 0;
    if (R.energyMode === 'smooth' && prev && prev.energy) return Math.max(0, Math.abs(t.energy - prev.energy) - R.energyStep) * 1.2;
    if (R.energyMode === 'ramp' || R.energyMode === 'wave') {
      const n = Math.max(2, R.rampLen), k = this.pickCount % n, lo = zone.eMin, hi = zone.eMax;
      const tgt = R.energyMode === 'ramp' ? lo + (hi - lo) * k / (n - 1) : (lo + hi) / 2 + (hi - lo) / 2 * Math.sin(2 * Math.PI * k / n);
      return Math.abs(t.energy - tgt) * 0.9;
    }
    return 0;
  }

  pickTrack(zone, seq, R) {
    const pool = this.lib.views('music').filter(t => t.enabled);
    if (!pool.length) return null;
    const music = seq.filter(e => e.track.kind === 'music');
    const ids = music.map(e => e.track.id);
    const lastN = n => new Set(n > 0 ? ids.slice(-n) : []);
    const lastArt = n => new Set((n > 0 ? music.slice(-n) : []).map(e => e.track.artist.toLowerCase()));
    const w = this.zoneWeights(zone, pool);
    if (!Object.keys(w).length) return null;

    let target = null;
    const clk = (zone.clock || '').split(/[,;>\n]+/).map(s => s.trim()).filter(Boolean);
    if (clk.length) {
      const pos = this.clockPos[zone.id] || 0; this.clockPos[zone.id] = pos + 1;
      const tok = clk[pos % clk.length];
      if (tok !== '*' && tok !== '?') {
        const names = new Set(pool.map(t => t.genre));
        const hit = [...names].find(n => n.toLowerCase() === tok.toLowerCase());
        if (hit) target = hit;
      }
    }
    if (!target) {
      let run = { g: null, n: 0 };
      for (let i = music.length - 1; i >= 0; i--) {
        const g = music[i].track.genre;
        if (run.g === null) run = { g, n: 1 }; else if (run.g === g) run.n++; else break;
      }
      let entries = Object.entries(w).filter(([g]) => !(R.maxGenreRun > 0 && run.g === g && run.n >= R.maxGenreRun));
      if (!entries.length) entries = Object.entries(w);
      target = wrand(entries);
    }

    const eOK = t => !t.energy || (t.energy >= zone.eMin && t.energy <= zone.eMax);
    const bOK = t => !(t.bpm > 0) || ((!zone.bMin || t.bpm >= zone.bMin) && (!zone.bMax || t.bpm <= zone.bMax));
    const yOK = t => !(t.year > 0) || ((!zone.yMin || t.year >= zone.yMin) && (!zone.yMax || t.year <= zone.yMax));
    const att = [
      t => t.genre === target && eOK(t) && bOK(t) && yOK(t),
      t => t.genre === target && eOK(t) && yOK(t),
      t => t.genre === target,
      t => w[t.genre] > 0 && eOK(t),
      t => w[t.genre] > 0,
      () => true
    ];
    const A = lastN(R.noRepeatTracks), B = lastArt(R.artistSep), B2 = lastArt(Math.floor(R.artistSep / 2)), A5 = lastN(Math.min(5, R.noRepeatTracks || 5));
    const cutoff = Date.now() - R.noRepeatMin * 60000;
    const ar = t => (t.artist || '').toLowerCase();
    const rf = [
      t => !A.has(t.id) && !(R.noRepeatMin > 0 && (this.playedAt.get(t.id) || 0) > cutoff) && !B.has(ar(t)),
      t => !A.has(t.id) && !B2.has(ar(t)),
      t => !A5.has(t.id)
    ];
    let chosen = null;
    for (const f of att) {
      const base = pool.filter(f);
      if (!base.length) continue;
      for (const r of rf) { const c = base.filter(r); if (c.length) { chosen = c; break; } }
      if (chosen) break;
    }
    if (!chosen) { const lastId = ids[ids.length - 1]; chosen = pool.filter(t => t.id !== lastId); if (!chosen.length) chosen = pool; }

    const prev = music.length ? music[music.length - 1].track : null, now = Date.now(), nov = R.novelty / 100;
    let best = null, bs = -1e9;
    for (const t of chosen) {
      const lp = this.playedAt.get(t.id), stale = lp ? Math.min(1, (now - lp) / 21600000) : 1;
      let bP = 0;
      if (prev && prev.bpm > 0 && t.bpm > 0 && R.maxBpmJump > 0) {
        const r = t.bpm / prev.bpm, j = Math.min(Math.abs(r - 1), Math.abs(r * 2 - 1), Math.abs(r / 2 - 1)) * 100;
        bP = Math.max(0, j - R.maxBpmJump) * 0.12;
      }
      const sc = Math.random() * 0.8 + nov * stale - this.energyPenalty(t, prev, zone, R) - bP;
      if (sc > bs) { bs = sc; best = t; }
    }
    return { track: best, note: target };
  }

  jingleEntry(zone) {
    const j = this.lib.views('jingle').filter(t => t.enabled);
    if (!j.length) return null;
    return this.mkEntry(j[Math.floor(Math.random() * j.length)], zone, 'Jingle');
  }

  makeEntry() {
    const R = this.rules();
    const when = this.nextAirDate();
    const seq = [...this.history.slice(-80), this.cur, this.pending, ...this.queue].filter(Boolean);
    const zone = this.zoneAt(when) || P.FALLBACK;
    let en = null;
    if (R.jingleEvery > 0 && this.sinceJingle >= R.jingleEvery) {
      en = this.jingleEntry(zone);
      this.sinceJingle = 0;       // και χωρίς jingles δεν ξαναδοκιμάζει σε κάθε κομμάτι
    }
    if (!en) {
      const pk = this.pickTrack(zone, seq, R);
      if (!pk) return null;
      this.sinceJingle++; this.pickCount++;
      en = this.mkEntry(pk.track, zone, pk.note);
    }
    en.airAt = when.getTime();
    return en;
  }

  fill() {
    const R = this.rules();
    let guard = 0;
    while (this.queue.length + (this.pending ? 1 : 0) < R.queueSize && guard++ < 40) {
      const en = this.makeEntry();
      if (!en) break;
      this.queue.push(en);
    }
    this.onChange();
  }

  rebuild() { this.queue = []; this.fill(); }
  replaceAt(i) {
    this.queue.splice(i, 1);
    const ne = this.makeEntry();
    if (ne) this.queue.splice(i, 0, ne);
    this.onChange();
  }
  remove(i) { this.queue.splice(i, 1); this.fill(); }
  toFront(i) { const [e] = this.queue.splice(i, 1); if (e) this.queue.unshift(e); this.onChange(); }
  playNext(trackView) {
    const zone = this.zoneAt(this.now()) || P.FALLBACK;
    const en = this.mkEntry(trackView, zone, 'Χειροκίνητα');
    en.airAt = this.nextAirDate().getTime();
    this.queue.unshift(en);
    this.onChange();
  }

  /* ---- ειδοποιήσεις από τη μηχανή ---- */
  started(en) {            // το κομμάτι έγινε τρέχον
    this.playedAt.set(en.track.id, Date.now());
    en.playedAt = Date.now();
  }
  finished(en) {
    this.history.push(en);
    if (this.history.length > 120) this.history.shift();
  }
}

module.exports = { Scheduler };
