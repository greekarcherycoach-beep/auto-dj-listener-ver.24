'use strict';
/* Μηχανή εκπομπής: αποκωδικοποιεί τα κομμάτια με ffmpeg, τα μιξάρει (crossfade) σε PCM σε πραγματικό χρόνο
   και στέλνει το αποτέλεσμα σε έναν encoder MP3. Ο encoder τροφοδοτεί όλους τους ακροατές. */
const { spawn } = require('child_process');
const EventEmitter = require('events');

const SR = 44100, BPF = 4;
const MAXBUF = 24 * SR * BPF;   // έως 24 δευτ. προαποκωδικοποίησης ανά κομμάτι
const dB = x => Math.pow(10, x / 20);

class Decoder {
  constructor(ffmpeg, file, { skip = 0, rate = 1, normalize = false } = {}) {
    this.chunks = []; this.buffered = 0; this.total = 0;
    this.ended = false; this.closed = false; this.failed = false; this.err = '';
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    if (skip > 0) args.push('-ss', String(skip));
    args.push('-i', file, '-vn');
    // Πρώτα στερεοφωνικό (ώστε και τα μονοφωνικά αρχεία να μετρηθούν σωστά), μετά ταχύτητα και ισοστάθμιση έντασης
    const af = ['aformat=channel_layouts=stereo'];
    if (Math.abs(rate - 1) > 0.0005) af.push('atempo=' + rate.toFixed(5));
    if (normalize) af.push('loudnorm=I=-16:LRA=11:TP=-1.5');
    args.push('-af', af.join(','));
    args.push('-f', 's16le', '-ar', String(SR), '-ac', '2', 'pipe:1');
    this.p = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.p.stdout.on('data', c => {
      this.chunks.push(c); this.buffered += c.length; this.total += c.length;
      if (this.buffered >= MAXBUF) this.p.stdout.pause();
    });
    this.p.stdout.on('end', () => { this.ended = true; });
    this.p.stderr.on('data', d => { if (this.err.length < 400) this.err += d.toString(); });
    this.p.on('error', e => { this.err = e.message; this.failed = true; this.ended = true; this.closed = true; });
    this.p.on('close', () => { this.closed = true; this.ended = true; if (this.total === 0) this.failed = true; });
  }
  // Επιστρέφει έως nFrames καρέ ως Int16Array (στερεοφωνικά, εναλλάξ)
  take(nFrames) {
    const bytes = Math.min(nFrames * BPF, this.buffered - (this.buffered % BPF));
    if (bytes <= 0) return new Int16Array(0);
    const arr = new Int16Array(bytes / 2), out = Buffer.from(arr.buffer);
    let off = 0;
    while (off < bytes) {
      const c = this.chunks[0], need = bytes - off;
      if (c.length <= need) { c.copy(out, off); off += c.length; this.chunks.shift(); }
      else { c.copy(out, off, 0, need); this.chunks[0] = c.subarray(need); off += need; }
    }
    this.buffered -= bytes;
    if (this.buffered < MAXBUF / 2 && !this.closed) { try { this.p.stdout.resume(); } catch (e) { /* ήδη κλειστό */ } }
    return arr;
  }
  get seconds() { return this.buffered / (SR * BPF); }
  kill() {
    this.chunks = []; this.buffered = 0;
    try { this.p.stdout.destroy(); } catch (e) { /* */ }
    try { this.p.kill('SIGKILL'); } catch (e) { /* */ }
  }
}

class Engine extends EventEmitter {
  constructor({ station, cfg, log, hasListeners }) {
    super();
    this.station = station; this.cfg = cfg; this.log = log;
    this.hasListeners = hasListeners || (() => true);
    this.ffmpeg = cfg.ffmpegPath || 'ffmpeg';
    this.onAir = false; this.cur = null; this.nxt = null; this.gapLeft = 0;
    this.t0 = 0; this.sent = 0; this.paused = false; this.skipping = false;
    this.underruns = 0; this.enc = null; this.encRestarts = 0; this.stopped = false;
    this.station.remainingFn = () => this.remainingSec();
  }

  /* ---- encoder ---- */
  _spawnEncoder() {
    const br = Math.max(32, Math.min(320, +this.cfg.stream.bitrate || 128));
    const p = spawn(this.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 's16le', '-ar', String(SR), '-ac', '2', '-i', 'pipe:0',
      '-c:a', 'libmp3lame', '-b:a', br + 'k', '-id3v2_version', '0', '-write_xing', '0', '-flush_packets', '1',
      '-f', 'mp3', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    p.stdout.on('data', c => this.emit('audio', c));
    p.stderr.on('data', d => this.log.warn('encoder:', d.toString().trim().slice(0, 200)));
    p.stdin.on('error', () => { /* το κλείσιμο το χειρίζεται το exit */ });
    p.on('error', e => { this.log.error('Δεν ξεκίνησε το ffmpeg:', e.message, '— έλεγξε ότι είναι εγκατεστημένο.'); this.emit('fatal', e); });
    p.on('exit', code => {
      if (this.enc === p) this.enc = null;
      if (!this.stopped) {
        this.encRestarts++; this.log.warn('Ο encoder σταμάτησε (κωδ. ' + code + '). Επανεκκίνηση…');
        setTimeout(() => { if (!this.stopped && !this.enc) this.enc = this._spawnEncoder(); }, 1000);
      }
    });
    return p;
  }
  start() {
    this.stopped = false;
    if (!this.enc) this.enc = this._spawnEncoder();
    this.t0 = process.hrtime.bigint(); this.sent = 0;
    if (!this.timer) this.timer = setInterval(() => { try { this._tick(); } catch (e) { this.log.error('Σφάλμα μηχανής:', e.stack || e.message); } }, 40);
  }
  shutdown() {
    this.stopped = true; clearInterval(this.timer); this.timer = null;
    this._releaseAll();
    if (this.enc) { try { this.enc.stdin.end(); } catch (e) { /* */ } try { this.enc.kill('SIGKILL'); } catch (e) { /* */ } this.enc = null; }
  }
  restartEncoder() {
    if (this.enc) { const old = this.enc; this.enc = null; try { old.kill('SIGKILL'); } catch (e) { /* */ } }
    this.enc = this._spawnEncoder();
  }

  /* ---- έλεγχος ---- */
  goOnAir() { if (this.onAir) return; this.onAir = true; this.log.info('Η εκπομπή ξεκίνησε.'); this.emit('state'); }
  goOffAir() {
    if (!this.onAir) return;
    this.onAir = false; this._releaseAll(); this.gapLeft = 0;
    this.station.idle(); this.log.info('Η εκπομπή σταμάτησε.'); this.emit('state');
  }
  _releaseAll() {
    for (const it of [this.cur, this.nxt, this._gapItem]) if (it) it.dec.kill();
    this.cur = null; this.nxt = null; this._gapItem = null;
  }
  remainingSec() { return this.cur ? Math.max(0, (this.cur.playFrames - this.cur.pos) / SR) : 0; }
  status() {
    // Κατά το crossfade το νέο κομμάτι έχει ήδη ανακοινωθεί: δείχνουμε τον δικό του χρόνο και όχι του προηγούμενου
    const incoming = this.nxt && this.nxt.announced ? this.nxt : null;
    const c = incoming || this.cur;
    const upcoming = this.nxt && !this.nxt.announced ? this.nxt : null;
    return { onAir: this.onAir, paused: this.paused, posSec: c ? c.pos / SR : 0, durSec: c ? c.playFrames / SR : 0,
      next: upcoming ? upcoming.entry : null, underruns: this.underruns, encoderRestarts: this.encRestarts };
  }

  /* ---- κομμάτια ---- */
  _makeItem(entry, prev) {
    const R = this.station.rules(), zone = this.station.zoneById(entry.zoneId), tr = entry.track;
    let rate = 1;
    if (R.tempoSync && prev && prev.entry.track.bpm > 0 && tr.bpm > 0) {
      const r = prev.entry.track.bpm * prev.rate / tr.bpm;
      if (Math.abs(r - 1) <= R.tempoLimit / 100) rate = r;
    }
    const skip = Math.min(R.introSkip, Math.max(0, (tr.len || 0) - 10));
    let dur = (tr.len > 0 ? tr.len - skip : 180);
    if (R.maxPlay > 0) dur = Math.min(dur, R.maxPlay);
    dur = Math.max(2, dur);
    const dec = new Decoder(this.ffmpeg, tr.path, { skip, rate, normalize: this.cfg.stream.normalize !== false });
    return { entry, dec, rate, pos: 0, playFrames: Math.floor(dur / rate * SR), gain: dB(zone.gain || 0),
      fadeIn: 0, tail: 0, xf: 0, fadeStart: Infinity, announced: false };
  }
  _prepareNext(now) {
    const c = this.cur, st = this.station, R = st.rules();
    const en = st.takeNext(); if (!en) return null;
    const it = this._makeItem(en, c);
    this.nxt = it;
    let xfSec = 0;
    if (R.mixMode === 'crossfade') {
      const zone = st.zoneById(en.zoneId);
      xfSec = (zone.xfade !== '' && zone.xfade != null) ? +zone.xfade : R.xfade;
      xfSec = Math.max(0, Math.min(xfSec, (c.playFrames / SR) / 2, (it.playFrames / SR) / 2));
    }
    let xf = Math.floor(xfSec * SR), fs = c.playFrames - xf;
    if (c.pos > fs) { fs = c.pos; xf = c.playFrames - c.pos; }
    if (xf < SR * 0.3) { xf = 0; fs = Infinity; }
    c.xf = xf; c.fadeStart = xf ? fs : Infinity;
    c.tail = R.mixMode === 'gap' ? SR : Math.floor(SR * 0.08);
    return it;
  }
  _promoteFirst() {
    let it = this.nxt; this.nxt = null;
    if (!it) { const en = this.station.takeNext(); if (!en) return false; it = this._makeItem(en, null); }
    it.fadeIn = Math.floor(SR * 1.2); it.tail = Math.floor(SR * 0.08);
    this.cur = it; it.announced = true; this.station.started(it.entry);
    return true;
  }
  _endCur() {
    const c = this.cur; c.dec.kill();
    const R = this.station.rules();
    this.cur = null;
    if (R.mixMode === 'gap') this.gapLeft = Math.floor(R.gap * SR);
    if (this.nxt) {
      const n = this.nxt; this.nxt = null; this.cur = n;
      n.tail = R.mixMode === 'gap' ? SR : Math.floor(SR * 0.08);
      if (!n.announced) { n.announced = true; this.station.started(n.entry); }
      if (this.gapLeft > 0) { this._gapItem = n; this.cur = null; }
    }
  }

  /* ---- ρολόι και παραγωγή ---- */
  _tick() {
    if (this.stopped) return;
    // Παύση όταν δεν υπάρχουν ακροατές (προαιρετικό)
    const idle = this.cfg.stream.pauseWhenEmpty && !this.hasListeners();
    if (idle) { this.paused = true; return; }
    if (this.paused) { this.paused = false; this.t0 = process.hrtime.bigint(); this.sent = 0; this.emit('state'); }
    const lead = SR;                                   // 1 δευτ. μπροστά, ως απορροφητής καθυστερήσεων
    const elapsed = Math.floor(Number(process.hrtime.bigint() - this.t0) / 1e9 * SR);
    let due = elapsed + lead - this.sent;
    if (due > SR * 5) { this.t0 = process.hrtime.bigint(); this.sent = 0; due = lead; }   // μεγάλη καθυστέρηση: επαναρρύθμιση
    if (due < SR * 0.02) return;
    if (this.onAir) this._housekeeping();
    const out = this._produce(due);
    this.sent += due;
    if (this.enc && !this.enc.stdin.destroyed && this.enc.stdin.writableLength < 4 * 1024 * 1024) {
      this.enc.stdin.write(Buffer.from(out.buffer));
    }
  }
  _housekeeping() {
    const st = this.station;
    // Αποτυχημένο κομμάτι στην προετοιμασία
    if (this.nxt && this.nxt.dec.failed) {
      this.log.warn('Αποτυχία ανάγνωσης:', this.nxt.entry.track.path, this.nxt.dec.err.trim().slice(0, 160));
      const bad = this.nxt; this.nxt = null; bad.dec.kill(); st.fail(bad.entry);
      if (this.cur) { this.cur.xf = 0; this.cur.fadeStart = Infinity; }
    }
    if (this.cur && this.cur.dec.failed) {
      this.log.warn('Αποτυχία ανάγνωσης στην αναπαραγωγή:', this.cur.entry.track.path);
      st.fail(this.cur.entry); this.cur.playFrames = this.cur.pos;
    }
    const c = this.cur;
    if (c && !this.nxt && !this.skipping) {
      const left = (c.playFrames - c.pos) / SR;
      const lookahead = (st.rules().mixMode === 'crossfade' ? st.rules().xfade : 0) + 20;
      if (left <= lookahead) this._prepareNext();
    }
    // Αν ο decoder τελείωσε νωρίτερα από ό,τι προβλεπόταν, κλείνουμε το κομμάτι
    if (c && c.dec.ended && c.dec.buffered < BPF * 2 && c.pos < c.playFrames - SR * 0.05) {
      c.playFrames = c.pos + Math.floor(SR * 0.05);
    }
  }
  _gain(c, i, pos) {
    let g = c.gain;
    if (pos < c.fadeIn) g *= pos / c.fadeIn;
    const r = c.playFrames - pos;
    if (r < c.tail) g *= Math.max(0, r) / c.tail;
    return g;
  }
  _produce(n) {
    const out = new Int16Array(n * 2);
    let o = 0, guard = 0;
    const R = this.station.rules();
    while (o < n && guard++ < 200) {
      const rem = n - o;
      if (!this.onAir) break;
      if (!this.cur) {
        if (this.gapLeft > 0) {
          const k = Math.min(rem, this.gapLeft); this.gapLeft -= k; o += k;
          if (this.gapLeft <= 0 && this._gapItem) { this.cur = this._gapItem; this._gapItem = null; }
          continue;
        }
        if (!this._promoteFirst()) break;     // δεν υπάρχει τίποτα για να παιχτεί: σιωπή
      }
      const c = this.cur, nx = this.nxt, left = c.playFrames - c.pos;
      if (left <= 0) { this._endCur(); continue; }
      if (nx && c.xf > 0 && c.pos >= c.fadeStart) {
        // περιοχή crossfade
        const k = Math.min(rem, left);
        const a = c.dec.take(k), b = nx.dec.take(k);
        const eq = R.curve === 'equal';
        if (!nx.announced) { nx.announced = true; this.station.started(nx.entry); }
        for (let i = 0; i < k; i++) {
          let t = (c.pos + i - c.fadeStart) / c.xf; if (t < 0) t = 0; else if (t > 1) t = 1;
          const go = eq ? Math.cos(t * Math.PI / 2) : 1 - t, gi = eq ? Math.sin(t * Math.PI / 2) : t;
          const ga = go * c.gain, gb = gi * nx.gain, oi = (o + i) * 2, ai = i * 2;
          let l = 0, r = 0;
          if (ai < a.length) { l += a[ai] * ga; r += a[ai + 1] * ga; }
          if (ai < b.length) { l += b[ai] * gb; r += b[ai + 1] * gb; }
          out[oi] = l > 32767 ? 32767 : l < -32768 ? -32768 : l;
          out[oi + 1] = r > 32767 ? 32767 : r < -32768 ? -32768 : r;
        }
        if ((a.length < k * 2 && !c.dec.ended) || (b.length < k * 2 && !nx.dec.ended && nx.dec.total > 0)) this.underruns++;
        c.pos += k; nx.pos += k; o += k;
        if (c.pos >= c.playFrames) { c.dec.kill(); this.cur = nx; this.nxt = null; nx.tail = R.mixMode === 'gap' ? SR : Math.floor(SR * 0.08); }
        continue;
      }
      const stop = (nx && c.xf > 0) ? c.fadeStart : c.playFrames;
      const k = Math.min(rem, stop - c.pos);
      const a = c.dec.take(k);
      const simple = c.pos >= c.fadeIn && (c.playFrames - c.pos) > c.tail + k;
      for (let i = 0; i < k; i++) {
        const ai = i * 2; if (ai >= a.length) break;
        const g = simple ? c.gain : this._gain(c, i, c.pos + i), oi = (o + i) * 2;
        let l = a[ai] * g, r = a[ai + 1] * g;
        out[oi] = l > 32767 ? 32767 : l < -32768 ? -32768 : l;
        out[oi + 1] = r > 32767 ? 32767 : r < -32768 ? -32768 : r;
      }
      if (a.length < k * 2 && !c.dec.ended && c.dec.total > 0) this.underruns++;   // η αρχική καθυστέρηση του ffmpeg δεν μετράει
      c.pos += k; o += k;
      if (c.pos >= c.playFrames) this._endCur();
    }
    // επίπεδο L/R για τα VU του studio: peak και RMS (ballistics τύπου VU)
    let pl = 0, pr = 0, sl = 0, sr = 0;
    for (let i = 0; i < out.length; i += 2) { const x = out[i], y = out[i + 1]; const a = x < 0 ? -x : x, b = y < 0 ? -y : y; if (a > pl) pl = a; if (b > pr) pr = b; sl += x * x; sr += y * y; }
    const nn = Math.max(1, out.length / 2), lv = this.lvl || (this.lvl = { l: 0, r: 0, pl: 0, pr: 0, rl: 0, rr: 0 });
    pl /= 32768; pr /= 32768; const rl = Math.sqrt(sl / nn) / 32768, rr = Math.sqrt(sr / nn) / 32768;
    lv.l = pl > lv.l ? pl : lv.l * 0.80; lv.r = pr > lv.r ? pr : lv.r * 0.80;
    lv.rl = rl > lv.rl ? lv.rl + (rl - lv.rl) * 0.55 : lv.rl * 0.88; lv.rr = rr > lv.rr ? lv.rr + (rr - lv.rr) * 0.55 : lv.rr * 0.88;
    lv.pl = pl > lv.pl ? pl : lv.pl * 0.97; lv.pr = pr > lv.pr ? pr : lv.pr * 0.97;
    return out;
  }
  level() { const l = this.lvl; return l && this.onAir && !this.paused ? { l: +l.l.toFixed(3), r: +l.r.toFixed(3), rl: +l.rl.toFixed(3), rr: +l.rr.toFixed(3), pl: +l.pl.toFixed(3), pr: +l.pr.toFixed(3) } : { l: 0, r: 0, rl: 0, rr: 0, pl: 0, pr: 0 }; }

  /* ---- επόμενο κομμάτι άμεσα (με σύντομο crossfade) ---- */
  // Ακυρώνει το προετοιμασμένο επόμενο κομμάτι (π.χ. όταν αλλάζει η λειτουργία Live). keep = ξαναμπαίνει στην αρχή της ουράς.
  dropNext(keep) {
    const n = this.nxt, c = this.cur;
    if (!n || n.announced) return false;
    this.nxt = null; try { n.dec.kill(); } catch (x) { /* */ }
    if (c) { c.xf = 0; c.fadeStart = Infinity; }
    this.station.unTake(n.entry, keep); return true;
  }
  async skip() {
    if (!this.onAir || !this.cur || this.skipping) return false;
    this.skipping = true;
    try {
      for (let attempt = 0; attempt < 3 && this.cur; attempt++) {
        if (!this.nxt) { if (!this._prepareNext()) return false; }
        const nx = this.nxt, t0 = Date.now();
        while (nx.dec.seconds < 0.8 && !nx.dec.ended && Date.now() - t0 < 4000) await new Promise(r => setTimeout(r, 40));
        if (nx.dec.failed) { this.nxt = null; nx.dec.kill(); this.station.fail(nx.entry); continue; }
        const c = this.cur; if (!c || this.nxt !== nx) return false;
        const xf = Math.min(Math.floor(2 * SR), Math.max(0, c.playFrames - c.pos));
        if (xf < SR * 0.2) return true;     // το κομμάτι τελειώνει ούτως ή άλλως
        c.xf = xf; c.fadeStart = c.pos; c.playFrames = c.pos + xf;
        return true;
      }
      return false;
    } finally { this.skipping = false; }
  }
}
module.exports = { Engine, SR };
