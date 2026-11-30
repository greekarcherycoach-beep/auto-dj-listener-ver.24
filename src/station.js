'use strict';
const path = require('path');
const EventEmitter = require('events');
const Sched = require('./schedule');
const Keys = require('./keys');
const { uid, readJson, writeJson } = require('./util');

const LIVE_ZONE = Object.assign({}, Sched.FALLBACK, { id: '_live', name: 'Live', color: '#E5484D', icon: 'mic', desc: '', xfade: '' });

function wrand(pairs) {
  let s = 0; for (const p of pairs) s += p[1];
  let x = Math.random() * s;
  for (const p of pairs) { x -= p[1]; if (x <= 0) return p[0]; }
  return pairs[pairs.length - 1][0];
}

class Station extends EventEmitter {
  constructor({ lib, dataDir, log }) {
    super();
    this.lib = lib; this.log = log;
    this.file = path.join(dataDir, 'programs.json');
    const st = readJson(this.file, null);
    if (st && Array.isArray(st.profiles) && st.profiles.length) {
      this.profiles = st.profiles.map(Sched.normProfile);
      this.current = st.current;
    } else {
      const t = Sched.TEMPLATES[0];
      const p = Sched.mkProfile(t.name, t.zones());
      this.profiles = [p]; this.current = p.id;
    }
    if (!this.profiles.some(p => p.id === this.current)) this.current = this.profiles[0].id;
    this.live = { on: false, since: 0, whenEmpty: 'auto', rules: null };
    this.queue = []; this.history = []; this.cur = null; this.pending = null;
    this.playedAt = new Map(); this.clockPos = {}; this.sinceJingle = 0; this.pickCount = 0;
    this.simOffset = 0; this.sim = null;
    this.remainingFn = () => 0;
    this._rb = null;
  }

  save() { try { writeJson(this.file, { profiles: this.profiles, current: this.current }); } catch (e) { this.log.warn('Δεν αποθηκεύτηκε το πρόγραμμα:', e.message); } }
  exportAll() { return { profiles: JSON.parse(JSON.stringify(this.profiles)), current: this.current }; }
  restoreAll(st) {
    if (!st || !Array.isArray(st.profiles) || !st.profiles.length) return false;
    this.profiles = st.profiles.slice(0, 50).map(Sched.normProfile);
    this.current = this.profiles.some(p => p.id === st.current) ? st.current : this.profiles[0].id;
    this.clockPos = {}; this.save(); this.rebuild(); return true;
  }
  prof() { return this.profiles.find(p => p.id === this.current) || this.profiles[0]; }
  rules() { return this.live.on && this.live.rules ? this.live.rules : this.prof().rules; }
  clock() { return new Date(Date.now() + this.simOffset); }
  zoneById(id) { return id === '_live' ? LIVE_ZONE : id === '_' ? Sched.FALLBACK : (this.prof().zones.find(z => z.id === id) || Sched.FALLBACK); }
  zoneNow() { return this.live.on ? LIVE_ZONE : Sched.zoneAt(this.prof(), this.clock()) || Sched.FALLBACK; }

  /* ---- διαχείριση προγραμμάτων ---- */
  select(id) {
    if (!this.profiles.some(p => p.id === id)) return false;
    this.current = id; this.clockPos = {}; this.save(); this.rebuild(); return true;
  }
  replaceCurrent(obj) {
    const p = Sched.normProfile(Object.assign({}, obj, { id: this.current }));
    const i = this.profiles.findIndex(x => x.id === this.current);
    this.profiles[i] = p; this.save(); this.scheduleRebuild(); return p;
  }
  add(obj, select) {
    const p = Sched.normProfile(obj); p.id = uid();
    p.zones.forEach(z => { z.id = uid(); });
    this.profiles.push(p);
    if (select) { this.current = p.id; this.clockPos = {}; this.rebuild(); }
    this.save(); return p;
  }
  remove(id) {
    if (this.profiles.length < 2) return false;
    this.profiles = this.profiles.filter(p => p.id !== id);
    if (this.current === id) { this.current = this.profiles[0].id; this.rebuild(); }
    this.save(); return true;
  }
  setSim(on, dayIdx, time) {
    if (!on) { this.simOffset = 0; this.sim = null; this.rebuild(); return; }
    const m = /^(\d\d):(\d\d)$/.exec(time || '21:30');
    const now = new Date(), di = (now.getDay() + 6) % 7, t = new Date(now);
    t.setDate(now.getDate() + (dayIdx - di)); t.setHours(+m[1], +m[2], 0, 0);
    this.simOffset = t.getTime() - now.getTime(); this.sim = { day: dayIdx, time };
    this.rebuild();
  }

  /* ---- επιλογή κομματιού ---- */
  zoneWeights(z) {
    const all = this.lib.genreList.filter(g => !this.lib.genreOff[g.name] && g.on > 0).map(g => g.name), w = {};
    const keys = Object.keys(z.genres || {}).filter(k => z.genres[k] > 0 && all.includes(this.lib.genreMap.get(k.toLowerCase()) || k));
    if (keys.length) keys.forEach(k => { w[this.lib.genreMap.get(k.toLowerCase()) || k] = z.genres[k]; });
    else all.forEach(n => { w[n] = 1; });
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
    const music = seq.filter(e => e.track.kind === 'music');
    const ids = music.map(e => e.track.id);
    const lastN = n => new Set(n > 0 ? ids.slice(-n) : []);
    const lastArt = n => new Set((n > 0 ? music.slice(-n) : []).map(e => e.track.artist.toLowerCase()));
    const w = this.zoneWeights(zone);
    if (!Object.keys(w).length) return null;
    let pool = this.lib.tracks.filter(t => this.lib.musicOk(t));
    if (!pool.length) return null;
    // Φάκελος ζώνης: παίζει μόνο κομμάτια από αυτόν (και τους υποφακέλους του)
    const inF = this.lib.inFolder(zone.folder);
    if (inF) {
      const fp = pool.filter(inF);
      if (fp.length) pool = fp;
      else if (!this._warnedFolder || this._warnedFolder[zone.id] !== zone.folder) {
        (this._warnedFolder = this._warnedFolder || {})[zone.id] = zone.folder;
        this.log && this.log.warn('Η ζώνη «' + zone.name + '»: ο φάκελος «' + zone.folder + '» δεν έχει κομμάτια. Παίζει όλη η βιβλιοθήκη.');
      }
    }
    const eOK = t => !t.energy || (t.energy >= zone.eMin && t.energy <= zone.eMax);
    const bOK = t => !(t.bpm > 0) || ((!zone.bMin || t.bpm >= zone.bMin) && (!zone.bMax || t.bpm <= zone.bMax));
    const yOK = t => !(t.year > 0) || ((!zone.yMin || t.year >= zone.yMin) && (!zone.yMax || t.year <= zone.yMax));
    // είδη της ζώνης που έχουν τουλάχιστον ένα κομμάτι μέσα στα όρια ενέργειας, BPM και έτους
    const elig = new Set(pool.filter(t => w[t.genre] > 0 && eOK(t) && bOK(t) && yOK(t)).map(t => t.genre));
    let target = null;
    const clk = (zone.clock || '').split(/[,;>\n]+/).map(s => s.trim()).filter(Boolean);
    if (clk.length) {
      const pos = this.clockPos[zone.id] || 0; this.clockPos[zone.id] = pos + 1;
      const tok = clk[pos % clk.length];
      if (tok !== '*' && tok !== '?') {
        const g = this.lib.genreMap.get(tok.toLowerCase());
        if (g && !this.lib.genreOff[g] && (!elig.size || elig.has(g))) target = g;
      }
    }
    if (!target) {
      let run = { g: null, n: 0 };
      for (let i = music.length - 1; i >= 0; i--) {
        const g = music[i].track.genre;
        if (run.g === null) run = { g, n: 1 }; else if (run.g === g) run.n++; else break;
      }
      let entries = Object.entries(w);
      if (elig.size) entries = entries.filter(([g]) => elig.has(g));
      const noRun = entries.filter(([g]) => !(R.maxGenreRun > 0 && run.g === g && run.n >= R.maxGenreRun));
      if (noRun.length) entries = noRun;
      target = wrand(entries);
    }
    const att = [t => t.genre === target && eOK(t) && bOK(t) && yOK(t), t => t.genre === target && eOK(t) && yOK(t), t => t.genre === target,
      t => w[t.genre] > 0 && eOK(t), t => w[t.genre] > 0, () => true];
    const A = lastN(R.noRepeatTracks), B = lastArt(R.artistSep), B2 = lastArt(Math.floor(R.artistSep / 2)), A5 = lastN(Math.min(5, R.noRepeatTracks || 5));
    const cutoff = Date.now() - R.noRepeatMin * 60000, ar = t => (t.artist || '').toLowerCase();
    const lastId = ids[ids.length - 1];
    const rf = [
      t => !A.has(t.id) && !(R.noRepeatMin > 0 && (this.playedAt.get(t.id) || 0) > cutoff) && !B.has(ar(t)),
      t => !A.has(t.id) && !B2.has(ar(t)),
      t => !A5.has(t.id),
      t => t.id !== lastId   // μικρή ζώνη: προτιμά επανάληψη από έξοδο εκτός ορίων
    ];
    let chosen = null;
    for (const f of att) {
      const base = pool.filter(f); if (!base.length) continue;
      for (const r of rf) { const c = base.filter(r); if (c.length) { chosen = c; break; } }
      if (chosen) break;
    }
    if (!chosen) { chosen = pool.filter(t => t.id !== lastId); if (!chosen.length) chosen = pool; }
    const prev = music.length ? music[music.length - 1].track : null, now = Date.now(), nov = R.novelty / 100;
    // Harmonic mixing: στην «αυστηρή» λειτουργία κρατάμε μόνο συμβατά keys όταν υπάρχουν
    const hOK = c => c === 1 || (c === 0.5 && R.harmonicBoost);
    if (R.harmonic > 0 && R.harmonicStrict && prev && prev.key) {
      const good = chosen.filter(t => t.key && hOK(Keys.compat(prev.key, t.key)));
      if (good.length) chosen = good;
    }
    // Πόσο πρόσφατα εμφανίζεται κάθε κομμάτι στην ακολουθία (ιστορικό + ουρά): όταν η βιβλιοθήκη ή η ζώνη είναι μικρή,
    // προτιμάται το κομμάτι που έχει να παιχτεί περισσότερο, ώστε οι επαναλήψεις να κυκλώνουν ομοιόμορφα.
    const dist = new Map(); ids.forEach((id, i) => dist.set(id, ids.length - i));
    let best = null, bs = -1e9;
    for (const t of chosen) {
      const lp = this.playedAt.get(t.id), stale = lp ? Math.min(1, (now - lp) / 21600000) : 1;
      const d = dist.get(t.id), recentPenalty = d ? 12 / d : 0;
      let bP = 0;
      if (prev && prev.bpm > 0 && t.bpm > 0 && R.maxBpmJump > 0) {
        const r = t.bpm / prev.bpm, j = Math.min(Math.abs(r - 1), Math.abs(r * 2 - 1), Math.abs(r / 2 - 1)) * 100;
        bP = Math.max(0, j - R.maxBpmJump) * 0.12;
      }
      let hB = 0;
      if (R.harmonic > 0 && prev && prev.key && t.key) { const c = Keys.compat(prev.key, t.key); hB = (R.harmonic / 100) * 5 * (c === 1 ? 1 : (c === 0.5 && R.harmonicBoost) ? 0.2 : -0.8); }
      const sc = Math.random() * 0.8 + nov * stale - this.energyPenalty(t, prev, zone, R) - bP - recentPenalty + hB;
      if (sc > bs) { bs = sc; best = t; }
    }
    return { track: best, note: target };
  }
  mkEntry(track, zone, note) {
    return { eid: uid(), track, zoneId: zone.id, zoneName: zone.name, color: zone.color, note: note || '', airAt: 0 };
  }
  estDur(en) {
    const R = this.rules(); let d = (en.track.len || 200) - R.introSkip;
    if (R.maxPlay > 0) d = Math.min(d, R.maxPlay);
    return Math.max(8, d);
  }
  nextAirDate() {
    const R = this.rules(), xf = R.mixMode === 'crossfade' ? R.xfade : 0;
    let sec = this.cur ? this.remainingFn() : 0;
    if (this.pending) sec += Math.max(5, this.estDur(this.pending) - xf);
    for (const q of this.queue) sec += Math.max(5, this.estDur(q) - xf);
    return new Date(this.clock().getTime() + sec * 1000);
  }
  makeEntry() {
    const R = this.rules(), when = this.nextAirDate();
    const seq = [...this.history.slice(-80), this.cur, this.pending, ...this.queue].filter(Boolean);
    const zone = this.live.on ? LIVE_ZONE : (Sched.zoneAt(this.prof(), when) || Sched.FALLBACK);
    let en;
    const jingles = R.jingleEvery > 0 ? this.lib.tracks.filter(t => t.kind === 'jingle' && t.enabled && !t.bad) : [];
    if (jingles.length && this.sinceJingle >= R.jingleEvery) {
      this.sinceJingle = 0;
      en = this.mkEntry(jingles[Math.floor(Math.random() * jingles.length)], zone, 'Jingle');
    } else {
      const pk = this.pickTrack(zone, seq, R); if (!pk) return null;
      this.sinceJingle++; this.pickCount++;
      en = this.mkEntry(pk.track, zone, pk.note);
    }
    en.airAt = when.getTime();
    return en;
  }
  fillQueue() {
    if (this.live.on) { this.emit('queue'); return; }   // στο live η ουρά την γεμίζει ο DJ
    const R = this.rules(); let guard = 0;
    while (this.queue.length + (this.pending ? 1 : 0) < R.queueSize && guard++ < 40) {
      const en = this.makeEntry(); if (!en) break; this.queue.push(en);
    }
    this.emit('queue');
  }
  rebuild() { this.queue = []; this.fillQueue(); }
  scheduleRebuild() { clearTimeout(this._rb); this._rb = setTimeout(() => this.rebuild(), 400); }
  /* ---- Live ---- */
  liveRules(patch) {
    const base = this.live.rules || this.prof().rules;
    const n = Sched.normProfile({ name: 'x', zones: [], rules: Object.assign({}, base, patch || {}) });
    return n.rules;
  }
  startLive(opts) {
    if (this.live.on) return false;
    this.live = { on: true, since: Date.now(), whenEmpty: opts && opts.whenEmpty === 'wait' ? 'wait' : 'auto', rules: JSON.parse(JSON.stringify(this.prof().rules)) };
    if (opts && opts.rules) this.live.rules = this.liveRules(opts.rules);
    this.queue = []; this.emit('queue'); this.emit('live'); return true;
  }
  stopLive() {
    if (!this.live.on) return false;
    this.live = { on: false, since: 0, whenEmpty: this.live.whenEmpty, rules: null };
    this.queue = []; this.fillQueue(); this.emit('live'); return true;
  }
  setLive(o) {
    if (!this.live.on) return false;
    if (o.whenEmpty === 'auto' || o.whenEmpty === 'wait') this.live.whenEmpty = o.whenEmpty;
    if (o.rules && typeof o.rules === 'object') this.live.rules = this.liveRules(o.rules);
    if (o.resetRules) this.live.rules = JSON.parse(JSON.stringify(this.prof().rules));
    this.emit('live'); return true;
  }
  liveAdd(track, where) {
    const en = this.mkEntry(track, LIVE_ZONE, 'Live');
    if (where === 'end') this.queue.push(en); else this.queue.unshift(en);
    en.airAt = this.nextAirDate().getTime(); this.emit('queue'); return en;
  }
  liveMove(eid, to) {
    const i = this.queue.findIndex(e => e.eid === eid); if (i < 0) return false;
    const [e] = this.queue.splice(i, 1);
    const j = to === 'top' ? 0 : to === 'bottom' ? this.queue.length : to === 'up' ? Math.max(0, i - 1) : Math.min(this.queue.length, i + 1);
    this.queue.splice(j, 0, e); this.emit('queue'); return true;
  }
  // Το κομμάτι που έχει ήδη προετοιμαστεί από τη μηχανή (pending) ξαναμπαίνει στην αρχή της ουράς (live) ή απορρίπτεται
  unTake(en, keep) {
    if (this.pending === en) this.pending = null;
    if (keep && this.live.on) this.queue.unshift(en);
    this.emit('queue');
  }
  manualNext(track) {
    const z = this.zoneNow(), en = this.mkEntry(track, z, 'Χειροκίνητα'); en.airAt = this.nextAirDate().getTime();
    this.queue.unshift(en); this.emit('queue'); return en;
  }
  replaceAt(eid) {
    const i = this.queue.findIndex(e => e.eid === eid); if (i < 0) return false;
    this.queue.splice(i, 1);
    const ne = this.makeEntry(); if (ne) this.queue.splice(i, 0, ne);
    this.emit('queue'); return true;
  }

  /* ---- σύνδεση με τη μηχανή ---- */
  takeNext() {
    if (!this.queue.length) {
      if (!this.live.on) this.fillQueue();
      else if (this.live.whenEmpty === 'auto') { const en = this.makeEntry(); if (en) this.queue.push(en); }
    }
    const en = this.queue.shift(); if (!en) return null;
    this.pending = en; this.fillQueue(); return en;
  }
  fail(en) {
    if (en && en.track) { en.track.bad = true; this.lib.refreshGenres(); this.log.warn('Δεν διαβάστηκε το αρχείο:', en.track.path); }
    if (this.pending === en) this.pending = null;
    this.fillQueue();
  }
  started(en) {
    if (this.cur) { this.history.push(this.cur); if (this.history.length > 150) this.history.shift(); }
    this.cur = en; if (this.pending === en) this.pending = null;
    en.startedAt = Date.now(); this.playedAt.set(en.track.id, Date.now());
    this.emit('track', en); this.fillQueue();
  }
  idle() { // η εκπομπή σταμάτησε
    if (this.cur) { this.history.push(this.cur); this.cur = null; }
    this.pending = null; this.rebuild(); this.emit('track', null);
  }
}
module.exports = { Station };
