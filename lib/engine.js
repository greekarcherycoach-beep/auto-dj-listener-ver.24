'use strict';
// Μηχανή εκπομπής: αποκωδικοποίηση με ffmpeg, μίξη σε πραγματικό χρόνο, κωδικοποίηση MP3, διανομή.
const { spawn } = require('child_process');
const { log, warn, clamp } = require('./util');

const SR = 44100, BPF = 4;                 // frames/δευτ., bytes/frame (s16 stereo)
const LEAD = 2 * SR;                       // πόσο μπροστά από το ρολόι παράγουμε ήχο
const MAXBUF = 30 * SR * BPF;              // μέγιστος προ-αποκωδικοποιημένος ήχος ανά deck
const MIN_READY = 1 * SR * BPF;            // πόσο ήχο θέλουμε πριν θεωρήσουμε το deck έτοιμο
const METAINT = 16000;

/* ============================== Hub: διανομή ακροατών ============================== */
class Hub {
  constructor(opts) {
    this.opts = opts;            // { name, bitrate }
    this.clients = new Map();    // id -> client
    this.ring = [];              // τελευταία κομμάτια mp3 για άμεση εκκίνηση νέων ακροατών
    this.ringBytes = 0;
    this.title = '';
    this.bytesSent = 0;
    this.seq = 0;
  }
  burstBytes() { return Math.round(this.opts.bitrate * 1000 / 8 * 3); }
  add(res, info, icy) {
    const id = ++this.seq;
    const c = Object.assign({ id, res, icy: !!icy, count: 0, lastTitle: null, since: Date.now(), bytes: 0 }, info);
    this.clients.set(id, c);
    const burst = Buffer.concat(this.ring);
    if (burst.length) this._send(c, burst);
    return c;
  }
  remove(id) { return this.clients.delete(id); }
  push(chunk) {
    this.ring.push(chunk); this.ringBytes += chunk.length;
    const cap = this.burstBytes();
    while (this.ring.length > 1 && this.ringBytes - this.ring[0].length >= cap) this.ringBytes -= this.ring.shift().length;
    for (const c of this.clients.values()) this._send(c, chunk);
  }
  _meta(c) {
    if (this.title === c.lastTitle) return Buffer.from([0]);
    c.lastTitle = this.title;
    const s = Buffer.from("StreamTitle='" + this.title.replace(/'/g, '’').replace(/[;\r\n]/g, ' ') + "';", 'utf8');
    const len = Math.min(255, Math.ceil(s.length / 16));
    const b = Buffer.alloc(1 + len * 16);
    b[0] = len; s.copy(b, 1, 0, len * 16);
    return b;
  }
  _send(c, chunk) {
    const res = c.res;
    if (res.destroyed || res.writableEnded) { this.clients.delete(c.id); return; }
    if (res.writableLength > 2 * 1024 * 1024) { this.kick(c.id, 'αργός ακροατής'); return; }
    try {
      if (!c.icy) { res.write(chunk); }
      else {
        let off = 0;
        while (off < chunk.length) {
          const take = Math.min(METAINT - c.count, chunk.length - off);
          res.write(chunk.subarray(off, off + take)); c.count += take; off += take;
          if (c.count === METAINT) { res.write(this._meta(c)); c.count = 0; }
        }
      }
      c.bytes += chunk.length; this.bytesSent += chunk.length;
    } catch (e) { this.clients.delete(c.id); }
  }
  kick(id, why) {
    const c = this.clients.get(id);
    if (!c) return;
    this.clients.delete(id);
    try { c.res.destroy(); } catch (e) { }
    if (c.onKick) c.onKick(why);
  }
  closeAll() { for (const id of [...this.clients.keys()]) this.kick(id, 'τέλος εκπομπής'); this.ring = []; this.ringBytes = 0; }
}

/* ============================== Deck: ένα κομμάτι σε αποκωδικοποίηση ============================== */
class Deck {
  constructor(engine, entry, o) {
    this.engine = engine; this.entry = entry;
    this.rate = o.rate || 1;
    this.fi = o.fi; this.fo = o.fo;
    this.tr = o.tr;                         // { overlap, delay }
    this.curve = o.curve; this.gain = o.gain || 1;
    this.limit = o.limitFrames;
    this.played = 0;
    this.started = false;
    this.chunks = []; this.bytes = 0;
    this.eof = false; this.failed = false; this.err = '';
    this.bornAt = Date.now();
    this.bpmEff = (entry.track.bpm || 0) * this.rate;
    this._spawn(o);
  }
  _spawn(o) {
    const t = this.entry.track;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    if (o.skip > 0) args.push('-ss', String(o.skip));
    args.push('-i', t.path, '-vn');
    const f = [];
    if (this.rate !== 1) f.push('atempo=' + this.rate.toFixed(5));
    if (o.normalize === 'loudnorm') f.push('loudnorm=I=-16:TP=-1.5:LRA=11');
    else if (o.normalize === 'dynaudnorm') f.push('dynaudnorm=f=250:g=15');
    if (f.length) args.push('-af', f.join(','));
    args.push('-f', 's16le', '-acodec', 'pcm_s16le', '-ar', String(SR), '-ac', '2', 'pipe:1');
    let p;
    try { p = spawn(this.engine.cfg.ffmpegPath || 'ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
    catch (e) { this.failed = true; this.err = e.message; return; }
    this.proc = p;
    p.on('error', e => { this.failed = true; this.err = e.message; });
    p.stderr.on('data', d => { if (this.err.length < 300) this.err += d.toString(); });
    p.stdout.on('data', c => {
      this.chunks.push(c); this.bytes += c.length;
      if (this.bytes >= MAXBUF) p.stdout.pause();
    });
    p.on('close', code => {
      this.eof = true;
      if (this.bytes === 0 && (code !== 0 || true)) this.failed = true;   // καμία έξοδος = αποτυχία
    });
  }
  get ready() { return !this.failed && (this.bytes >= MIN_READY || (this.eof && this.bytes > 0)); }
  get remaining() { return this.limit - this.played; }
  read(frames) {
    const want = Math.min(frames * BPF, this.bytes - (this.bytes % BPF));
    const out = Buffer.alloc(want);
    let o = 0;
    while (o < want && this.chunks.length) {
      const c = this.chunks[0], take = Math.min(c.length, want - o);
      c.copy(out, o, 0, take); o += take;
      if (take === c.length) this.chunks.shift(); else this.chunks[0] = c.subarray(take);
    }
    this.bytes -= want;
    if (this.proc && this.bytes < MAXBUF / 2 && !this.eof) { try { this.proc.stdout.resume(); } catch (e) { } }
    return out;
  }
  kill() {
    this.chunks = []; this.bytes = 0;
    if (this.proc) { try { this.proc.stdout.destroy(); } catch (e) { } try { this.proc.kill('SIGKILL'); } catch (e) { } }
  }
  env(i) {                                   // κέρδος στο frame i του τρέχοντος chunk
    let g = this.gain;
    const p = this.played + i;
    if (p < this.fi) { const x = p / this.fi; g *= this.curve === 'equal' ? Math.sin(x * Math.PI / 2) : x; }
    const r = this.limit - p;
    if (r < this.fo) { const x = Math.max(0, r) / this.fo; g *= this.curve === 'equal' ? Math.sin(x * Math.PI / 2) : x; }
    return g;
  }
}

/* ============================== Engine ============================== */
class Engine {
  constructor(cfg, scheduler, hub) {
    this.cfg = cfg; this.sch = scheduler; this.hub = hub;
    this.onAir = false;
    this.cur = null; this.nxt = null;
    this.enc = null; this.t0 = 0; this.framesOut = 0;
    this.skipPending = false;
    this.waitSince = 0;
    this.lastFill = 0;
    this.stats = { underruns: 0, failedTracks: 0, encoderRestarts: 0 };
    this.sch.remainingCur = () => this.cur ? Math.max(0, this.cur.remaining) / SR : 0;
  }

  /* ---------- έλεγχος ---------- */
  start() {
    if (this.onAir) return;
    this.onAir = true;
    this._startEncoder();
    this.t0 = process.hrtime.bigint(); this.framesOut = 0;
    this.sch.fill();
    this.timer = setInterval(() => this._pump(), 20);
    log('Εκπομπή: ON AIR');
  }
  stop() {
    if (!this.onAir) return;
    this.onAir = false;
    clearInterval(this.timer);
    for (const d of [this.cur, this.nxt]) if (d) d.kill();
    this.cur = null; this.nxt = null;
    this.sch.cur = null; this.sch.pending = null;
    if (this.enc) { const e = this.enc; this.enc = null; try { e.stdin.destroy(); e.kill('SIGKILL'); } catch (x) { } }
    this.hub.closeAll();
    this.sch.rebuild();
    log('Εκπομπή: OFF AIR');
  }
  skip() {
    if (!this.onAir || !this.cur) return false;
    if (this.nxt && this.nxt.started) return false;       // γίνεται ήδη μετάβαση
    this.skipPending = true;
    if (!this.nxt) this._prepareNext(true);
    return true;
  }

  /* ---------- κωδικοποιητής ---------- */
  _startEncoder() {
    const br = String(this.cfg.bitrate || 128) + 'k';
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 's16le', '-ar', String(SR), '-ac', '2', '-i', 'pipe:0',
      '-c:a', 'libmp3lame', '-b:a', br, '-write_xing', '0', '-id3v2_version', '0', '-flush_packets', '1', '-f', 'mp3', 'pipe:1'];
    const p = spawn(this.cfg.ffmpegPath || 'ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.enc = p;
    p.stdout.on('data', c => this.hub.push(c));
    p.stderr.on('data', d => warn('encoder:', d.toString().trim().slice(0, 200)));
    p.stdin.on('error', () => { });
    p.on('close', code => {
      if (this.enc === p && this.onAir) {
        this.stats.encoderRestarts++;
        warn('Ο κωδικοποιητής σταμάτησε (' + code + '). Επανεκκίνηση σε 1 δευτ.');
        this.enc = null;
        setTimeout(() => { if (this.onAir && !this.enc) this._startEncoder(); }, 1000);
      }
    });
  }

  /* ---------- ρυθμός ---------- */
  _pump() {
    if (!this.onAir) return;
    const elapsed = Number((process.hrtime.bigint() - this.t0) / 1000000n) / 1000;
    const target = Math.floor(elapsed * SR) + LEAD;
    if (!this.enc || this.enc.stdin.writableLength > 1024 * 1024) return;
    let budget = SR;                       // το πολύ 1 δευτ. ήχου ανά κλήση
    while (this.framesOut < target && budget > 0) {
      const n = Math.min(4096, target - this.framesOut);
      let pcm;
      try { pcm = this._step(n); }
      catch (e) { warn('Σφάλμα μηχανής:', e.stack || e.message); pcm = Buffer.alloc(n * BPF); }
      this.framesOut += pcm.length / BPF; budget -= pcm.length / BPF;
      this.enc.stdin.write(pcm);
    }
    if (Date.now() - this.lastFill > 1500) { this.lastFill = Date.now(); this.sch.fill(); }
    this._updateTitle();
  }

  /* ---------- δημιουργία deck για το επόμενο κομμάτι ---------- */
  _prepareNext(force) {
    if (this.nxt) return;
    const sch = this.sch, R = sch.rules();
    const entry = sch.queue[0];
    if (!entry) { sch.fill(); return; }
    const cur = this.cur;
    const zone = sch.zoneById(entry.zoneId);
    const xfSec = (zone.xfade !== '' && zone.xfade != null) ? +zone.xfade : R.xfade;
    if (!force && cur) {
      const pre = (R.mixMode === 'crossfade' ? xfSec : 0) + 25;
      if (cur.remaining > pre * SR) return;
    }
    const t = entry.track;
    const isMusic = t.kind === 'music';
    let rate = 1;
    if (R.tempoSync && cur && cur.bpmEff > 0 && t.bpm > 0) {
      const r = cur.bpmEff / t.bpm;
      if (Math.abs(r - 1) <= R.tempoLimit / 100) rate = clamp(r, 0.5, 2);
    }
    const skip = isMusic ? Math.min(R.introSkip, Math.max(0, t.len - 10)) : 0;
    let secs = t.len - skip;
    if (isMusic && R.maxPlay > 0) secs = Math.min(secs, R.maxPlay);
    const limitFrames = Math.max(SR, Math.floor(secs / rate * SR));

    let overlap = 0, delay = 0, fi = 220, fo = 220;
    if (this.skipPending) {
      overlap = Math.floor(Math.min(xfSec > 0 ? xfSec : 2.5, 2.5) * SR); fi = fo = overlap;
    } else if (R.mixMode === 'crossfade') {
      const cap = Math.min(cur ? cur.limit * 0.4 : Infinity, limitFrames * 0.4);
      overlap = Math.floor(Math.min(xfSec * SR, cap));
      fi = fo = overlap;
      if (overlap < 220) { overlap = 0; fi = fo = 220; }
    } else if (R.mixMode === 'gap') {
      fo = SR; fi = Math.floor(0.25 * SR); delay = Math.floor(R.gap * SR);
    }
    const deck = new Deck(this, entry, {
      rate, skip, normalize: R.normalize, curve: R.curve, limitFrames, fi, fo,
      gain: Math.pow(10, (zone.gain || 0) / 20), tr: { overlap, delay }
    });
    sch.queue.shift();
    sch.pending = entry;
    this.nxt = deck;
    if (cur) cur.fo = Math.max(1, fo);
    this.waitSince = Date.now();
    sch.fill();
  }

  _dropFailed(deck) {
    this.stats.failedTracks++;
    warn('Αδυναμία ανάγνωσης: ' + deck.entry.track.path + (deck.err ? ' (' + deck.err.trim().split('\n')[0].slice(0, 120) + ')' : ''));
    this.sch.lib.markBad(deck.entry.track.id);
    deck.kill();
    if (this.nxt === deck) { this.nxt = null; this.sch.pending = null; }
    this.skipPending = this.skipPending && !!this.cur;
    this.sch.rebuild();
  }

  /* ---------- ένα βήμα μίξης ---------- */
  _step(maxN) {
    const sch = this.sch;
    // 1. δεν υπάρχει τρέχον κομμάτι
    if (!this.cur) {
      if (!this.nxt) this._prepareNext(true);
      const d = this.nxt;
      if (!d) return Buffer.alloc(maxN * BPF);
      if (d.failed) { this._dropFailed(d); return Buffer.alloc(maxN * BPF); }
      if (!d.ready) {
        if (Date.now() - this.waitSince > 20000) { d.failed = true; d.err = 'λήξη χρόνου αναμονής'; }
        return Buffer.alloc(maxN * BPF);
      }
      if (d.tr.delay > 0) {
        const n = Math.min(maxN, d.tr.delay); d.tr.delay -= n;
        return Buffer.alloc(n * BPF);
      }
      this.cur = d; this.nxt = null; d.started = true;
      sch.cur = d.entry; sch.pending = null; sch.started(d.entry);
      sch.fill();
    }
    const cur = this.cur;
    // 2. προετοιμασία επόμενου
    if (!this.nxt) this._prepareNext(false);
    let nxt = this.nxt;
    if (nxt && nxt.failed) { this._dropFailed(nxt); nxt = null; }

    // 3. εκκίνηση επόμενου
    if (nxt && !nxt.started && nxt.ready) {
      if (this.skipPending) {
        this.skipPending = false;
        const ov = Math.max(nxt.tr.overlap, 1);
        cur.limit = Math.min(cur.limit, cur.played + ov); cur.fo = ov;
      }
      if (cur.remaining <= nxt.tr.overlap && nxt.tr.overlap > 0) {
        nxt.started = true; sch.started(nxt.entry);
      }
    }

    // 4. μέγεθος chunk ώστε τα όρια να πέφτουν ακριβώς
    let n = Math.min(maxN, Math.max(1, cur.remaining));
    if (nxt && !nxt.started && nxt.tr.overlap > 0) {
      const until = cur.remaining - nxt.tr.overlap;
      if (until > 0) n = Math.min(n, until);
    }
    n = Math.max(1, Math.floor(n));

    // 5. μίξη
    const acc = new Float64Array(n * 2);
    const addDeck = (d) => {
      const buf = d.read(n);
      const m = buf.length / BPF;
      if (m < n && !d.eof) this.stats.underruns++;
      const s16 = new Int16Array(buf.buffer, buf.byteOffset, m * 2);
      const static_ = d.played >= d.fi && d.remaining - n >= d.fo;
      if (static_) { const g = d.gain; for (let i = 0; i < m * 2; i++) acc[i] += s16[i] * g; }
      else for (let i = 0; i < m; i++) { const g = d.env(i); acc[2 * i] += s16[2 * i] * g; acc[2 * i + 1] += s16[2 * i + 1] * g; }
      d.played += m;
      if (d.eof) d.limit = Math.min(d.limit, d.played + Math.floor(d.bytes / BPF));
    };
    addDeck(cur);
    if (nxt && nxt.started) addDeck(nxt);
    const out = Buffer.alloc(n * BPF);
    const o16 = new Int16Array(out.buffer, out.byteOffset, n * 2);
    for (let i = 0; i < n * 2; i++) { const v = acc[i]; o16[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v; }

    // 6. τέλος τρέχοντος κομματιού
    if (cur.remaining <= 0 || (cur.eof && cur.bytes === 0 && cur.played >= cur.limit)) {
      sch.finished(cur.entry); cur.kill();
      if (nxt && nxt.started) { this.cur = nxt; this.nxt = null; sch.cur = nxt.entry; sch.pending = null; sch.fill(); }
      else { this.cur = null; sch.cur = null; }
    }
    return out;
  }

  /* ---------- πληροφορίες ---------- */
  nowDeck() {
    if (this.nxt && this.nxt.started && this.nxt.played >= this.nxt.fi / 2) return this.nxt;
    return this.cur;
  }
  nowInfo() {
    const d = this.nowDeck();
    if (!d) return null;
    return { entry: d.entry, elapsed: d.played / SR, duration: d.limit / SR, rate: d.rate, bpm: Math.round(d.bpmEff) };
  }
  _updateTitle() {
    const d = this.nowDeck();
    let title = this.cfg.stationName || 'Auto DJ';
    if (d && d.entry.track.kind === 'music') title = d.entry.track.artist + ' - ' + d.entry.track.title;
    this.hub.title = title;
  }
}

module.exports = { Engine, Hub, SR };
