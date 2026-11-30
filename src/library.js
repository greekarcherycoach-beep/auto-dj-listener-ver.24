'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { clamp, readJson, writeJson, expandHome } = require('./util');
const Keys = require('./keys');
const { analyzeKey } = require('./keydetect');

const AUDIO_EXT = new Set(['.mp3', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.wav', '.flac', '.wma', '.aiff', '.aif']);
const CACHE_VERSION = 2;
const KEY_TAGS = ['tkey', 'initialkey', 'initial_key', 'initial key', 'key', 'musical_key'];
const FOLDER_ART = /^(cover|folder|front|albumart|album|artwork|art)\.(jpe?g|png|webp)$/i;

function energyFromBpm(b) {
  if (!(b > 0)) return 3;
  if (b <= 75) return 1;
  if (b <= 95) return 2;
  if (b <= 115) return 3;
  if (b <= 130) return 4;
  return 5;
}
const idOf = p => crypto.createHash('sha1').update(path.resolve(p).toLowerCase()).digest('hex').slice(0, 12);

function probe(ffprobe, file) {
  return new Promise(resolve => {
    execFile(ffprobe, ['-v', 'error', '-show_entries', 'format=duration:format_tags:stream=codec_type:stream_disposition=attached_pic', '-of', 'json', file],
      { timeout: 25000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, out) => {
        if (err) return resolve(null);
        try {
          const j = JSON.parse(out), f = j.format || {}, tags = {};
          for (const k in (f.tags || {})) tags[k.toLowerCase()] = String(f.tags[k]);
          const art = (j.streams || []).some(s => s.codec_type === 'video' && s.disposition && s.disposition.attached_pic === 1);
          resolve({ duration: parseFloat(f.duration) || 0, tags, art });
        } catch (e) { resolve(null); }
      });
  });
}
function cleanGenre(g) {
  if (!g) return '';
  g = String(g).split(/[;\u0000]/)[0].replace(/^\(\d+\)/, '').trim();
  if (!g || /^\d+$/.test(g)) return '';
  return g.slice(0, 60);
}

class Library {
  constructor({ cfg, dataDir, log }) {
    this.cfg = cfg; this.log = log; this.dataDir = dataDir;
    this.cacheFile = path.join(dataDir, 'library-cache.json');
    this.ovFile = path.join(dataDir, 'overrides.json');
    this.keysFile = path.join(dataDir, 'keys.json');
    this.coverDir = path.join(dataDir, 'covers');
    this.ov = Object.assign({ tracks: {}, genreOff: {} }, readJson(this.ovFile, {}));
    this.ov.tracks = this.ov.tracks || {}; this.ov.genreOff = this.ov.genreOff || {};
    this.cache = readJson(this.cacheFile, {});
    this.autoKeys = readJson(this.keysFile, {});
    this.tracks = []; this.byId = new Map(); this.ext = new Map();
    this.scanning = false; this.progress = { done: 0, total: 0 }; this.lastScan = null; this.lastError = '';
    this.genreList = []; this.genreMap = new Map();
    this.keyJob = { running: false, done: 0, total: 0 };
    this.coverMem = new Map(); this.coverPending = new Map(); this.dirImages = new Map();
  }
  isAudio(f) { return AUDIO_EXT.has(path.extname(String(f)).toLowerCase()); }
  // Κομμάτι από οποιονδήποτε φάκελο (εκτός βιβλιοθήκης): διαβάζεται μία φορά και δεν προστίθεται στη βιβλιοθήκη.
  async external(file) {
    file = path.resolve(expandHome(String(file || '')));
    if (!this.isAudio(file)) return null;
    const old = this.ext.get(idOf(file)); let st;
    try { st = await fsp.stat(file); } catch (e) { return null; }
    if (!st.isFile()) return null;
    if (old && old.sig === st.size + ':' + st.mtimeMs) return old;
    const pr = await probe(this.cfg.ffprobePath || 'ffprobe', file);
    if (!pr) return null;
    const t = this._build({ p: file, root: path.dirname(file), jingle: false }, { tags: pr.tags, art: pr.art, duration: pr.duration, size: st.size, mtime: st.mtimeMs });
    t.key = t.keyTag || null; t.keySrc = t.keyTag ? 'tag' : ''; t.external = true; t._base = null;
    this.ext.set(t.id, t);
    if (this.ext.size > 300) this.ext.delete(this.ext.keys().next().value);
    return t;
  }
  exportOv() { return JSON.parse(JSON.stringify(this.ov)); }
  restoreOv(o) {
    if (!o || typeof o !== 'object') return;
    const g = {}; if (o.genreOff && typeof o.genreOff === 'object') for (const k of Object.keys(o.genreOff)) if (o.genreOff[k]) g[String(k).slice(0, 80)] = true;
    this.ov.genreOff = g; this.saveOv();
  }
  saveOv() { try { writeJson(this.ovFile, this.ov); } catch (e) { this.log.warn('Δεν αποθηκεύτηκαν οι ρυθμίσεις βιβλιοθήκης:', e.message); } }
  saveKeys() { try { writeJson(this.keysFile, this.autoKeys); } catch (e) { this.log.warn('Δεν αποθηκεύτηκαν τα keys:', e.message); } }

  async _walk(dir, out, depth) {
    if (depth > 12) return;
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await this._walk(full, out, depth + 1);
      else if (e.isFile() && AUDIO_EXT.has(path.extname(e.name).toLowerCase())) out.push(full);
    }
  }

  async scan() {
    if (this.scanning) return false;
    this.scanning = true; this.lastError = '';
    const t0 = Date.now();
    try {
      const folders = (this.cfg.music.folders || []).map(expandHome).filter(Boolean);
      const jf = expandHome(this.cfg.music.jingleFolder || '');
      const jobs = [];
      for (const f of folders) {
        const files = []; await this._walk(f, files, 0);
        if (!files.length) this.log.warn('Δεν βρέθηκαν αρχεία ήχου στον φάκελο:', f);
        files.forEach(p => jobs.push({ p, root: f, jingle: false }));
      }
      if (jf) { const files = []; await this._walk(jf, files, 0); files.forEach(p => jobs.push({ p, root: jf, jingle: true })); }
      this.progress = { done: 0, total: jobs.length };
      const ffprobe = this.cfg.ffprobePath || 'ffprobe';
      const result = []; const newCache = {};
      let idx = 0;
      const worker = async () => {
        while (idx < jobs.length) {
          const job = jobs[idx++];
          let st; try { st = await fsp.stat(job.p); } catch (e) { this.progress.done++; continue; }
          let meta = this.cache[job.p];
          if (!meta || meta.v !== CACHE_VERSION || meta.size !== st.size || meta.mtime !== st.mtimeMs) {
            const pr = await probe(ffprobe, job.p);
            meta = pr ? { v: CACHE_VERSION, size: st.size, mtime: st.mtimeMs, duration: pr.duration, tags: pr.tags, art: pr.art }
              : { v: CACHE_VERSION, size: st.size, mtime: st.mtimeMs, duration: 0, tags: {}, art: false, bad: true };
          }
          newCache[job.p] = meta;
          result.push(this._build(job, meta));
          this.progress.done++;
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
      this.cache = newCache;
      try { writeJson(this.cacheFile, newCache); } catch (e) { /* μόνο cache */ }
      result.sort((a, b) => a.path.localeCompare(b.path));
      this.tracks = result;
      this.dirImages.clear();
      this._reindex();
      this.lastScan = { at: Date.now(), ms: Date.now() - t0, count: result.length };
      this.log.info(`Βιβλιοθήκη: ${result.length} κομμάτια, ${this.genreList.length} είδη (${((Date.now() - t0) / 1000).toFixed(1)} δευτ.)`);
      return true;
    } catch (e) {
      this.lastError = e.message; this.log.error('Σάρωση βιβλιοθήκης:', e.message); return false;
    } finally { this.scanning = false; }
  }

  _build(job, meta) {
    const t = meta.tags || {}, file = job.p;
    const base = path.basename(file, path.extname(file)).replace(/^\d{1,3}[\s._-]+/, '');
    let artist = t.artist || t.album_artist || t.albumartist || '', title = t.title || '';
    if (!title) { const ix = base.indexOf(' - '); if (ix > 0 && !artist) { artist = base.slice(0, ix).trim(); title = base.slice(ix + 3).trim(); } else title = base; }
    if (!artist) artist = 'Άγνωστος καλλιτέχνης';
    const rel = path.relative(job.root, path.dirname(file));
    const folder = rel ? rel.split(path.sep)[0] : '';
    const genre = cleanGenre(t.genre) || (job.jingle ? 'Jingle' : (folder || 'Χωρίς είδος'));
    const bpm = Math.round(parseFloat(t.tbpm || t.bpm || '') || 0);
    const year = parseInt(String(t.date || t.year || t.tdrc || '').slice(0, 4), 10) || 0;
    let keyTag = null;
    for (const k of KEY_TAGS) { if (t[k]) { keyTag = Keys.parseKey(t[k]); if (keyTag) break; } }
    return { id: idOf(file), kind: job.jingle ? 'jingle' : 'music', path: file, title, artist, genre,
      album: String(t.album || '').trim().slice(0, 120), keyTag, art: !!meta.art, sig: meta.size + ':' + meta.mtime,
      bpm: bpm > 40 && bpm < 260 ? bpm : 0, year: year > 1900 && year < 2100 ? year : 0,
      len: meta.duration || 0, energy: energyFromBpm(bpm), enabled: !meta.bad, bad: !!meta.bad };
  }

  // Εφαρμογή προσωπικών διορθώσεων και κανονικοποίηση ονομάτων ειδών (χωρίς διάκριση πεζών/κεφαλαίων)
  _reindex() {
    const canon = new Map();
    for (const t of this.tracks) {
      const o = this.ov.tracks[t.id];
      if (!t._base) t._base = { title: t.title, artist: t.artist, album: t.album, genre: t.genre, bpm: t.bpm, energy: t.energy, year: t.year, enabled: t.enabled };
      Object.assign(t, t._base);
      let manual = null;
      if (o) {
        if (typeof o.title === 'string' && o.title) t.title = o.title;
        if (typeof o.artist === 'string' && o.artist) t.artist = o.artist;
        if (typeof o.album === 'string' && o.album) t.album = o.album;
        if (typeof o.genre === 'string' && o.genre) t.genre = o.genre;
        if (o.bpm >= 0 && o.bpm != null) t.bpm = o.bpm;
        if (o.energy >= 1 && o.energy <= 5) t.energy = o.energy;
        if (typeof o.enabled === 'boolean') t.enabled = o.enabled;
        if (typeof o.key === 'string') manual = Keys.parseKey(o.key);
      }
      const auto = this.autoKeys[t.id];
      const autoKey = auto && auto.sig === t.sig ? auto.key : null;
      if (manual) { t.key = manual; t.keySrc = 'manual'; }
      else if (t.keyTag) { t.key = t.keyTag; t.keySrc = 'tag'; }
      else if (autoKey) { t.key = autoKey; t.keySrc = 'auto'; }
      else { t.key = null; t.keySrc = ''; }
      if (t.kind === 'music') {
        const k = t.genre.toLowerCase();
        if (!canon.has(k)) canon.set(k, t.genre);
        t.genre = canon.get(k);
      }
    }
    this.byId = new Map(this.tracks.map(t => [t.id, t]));
    this.refreshGenres();
  }
  refreshGenres() {
    const m = new Map();
    for (const t of this.tracks) {
      if (t.kind !== 'music' || t.bad) continue;
      let g = m.get(t.genre);
      if (!g) { g = { name: t.genre, count: 0, on: 0, sec: 0, bpmSum: 0, bpmN: 0 }; m.set(t.genre, g); }
      g.count++; if (t.enabled && !t.bad) { g.on++; g.sec += t.len > 0 ? t.len : 180; }
      if (t.bpm > 0) { g.bpmSum += t.bpm; g.bpmN++; }
    }
    this.genreList = [...m.values()].sort((a, b) => a.name.localeCompare(b.name, 'el'));
    this.genreMap = new Map(this.genreList.map(g => [g.name.toLowerCase(), g.name]));
  }
  setTrack(id, patch) {
    const t = this.byId.get(id); if (!t) return null;
    const o = this.ov.tracks[id] || (this.ov.tracks[id] = {});
    if ('enabled' in patch) o.enabled = !!patch.enabled;
    if ('energy' in patch) o.energy = clamp(Math.round(+patch.energy) || 3, 1, 5);
    if ('bpm' in patch) o.bpm = clamp(Math.round(+patch.bpm) || 0, 0, 260);
    for (const k of ['title', 'artist', 'album', 'genre']) if (k in patch) o[k] = String(patch[k] || '').trim().slice(0, 120);
    if ('key' in patch) { const k = Keys.parseKey(patch.key); if (k) o.key = k; else delete o.key; }
    this.saveOv(); this._reindex();
    return t;
  }
  setGenreOff(name, off) { if (off) this.ov.genreOff[name] = true; else delete this.ov.genreOff[name]; this.saveOv(); }
  get genreOff() { return this.ov.genreOff; }
  musicOk(t) { return t.kind === 'music' && t.enabled && !t.bad && !this.ov.genreOff[t.genre]; }

  list({ q = '', genre = '', offset = 0, limit = 100, kind = '', key = '', compat = '' } = {}) {
    q = q.trim().toLowerCase();
    const ck = compat ? Keys.parseKey(compat) : null;
    const all = this.tracks.filter(t => (!genre || t.genre === genre) && (!kind || t.kind === kind) &&
      (!key || (key === 'none' ? !t.key : t.key === Keys.parseKey(key))) &&
      (!ck || (t.key && Keys.compat(ck, t.key) >= 1)) &&
      (!q || (t.title + ' ' + t.artist + ' ' + t.album + ' ' + t.genre).toLowerCase().includes(q)));
    return { total: all.length, items: all.slice(offset, offset + limit) };
  }

  /* ---------- φάκελοι (για ζώνες που παίζουν από συγκεκριμένο φάκελο) ---------- */
  _fkey(p) { return path.resolve(p).toLowerCase(); }
  // Επιστρέφει συνάρτηση που ελέγχει αν ένα κομμάτι ανήκει στον φάκελο (ή σε υποφάκελό του). Δέχεται απόλυτη διαδρομή ή σχετική με τους φακέλους μουσικής.
  inFolder(f) {
    f = String(f || '').trim();
    if (!f) return null;
    const ex = expandHome(f);
    const cands = path.isAbsolute(ex) ? [ex] : (this.cfg.music.folders || []).map(r => path.join(expandHome(r), ex));
    const keys = cands.map(c => this._fkey(c) + path.sep);
    return t => { const p = this._fkey(t.path); return keys.some(k => p.startsWith(k)); };
  }
  // Όλοι οι φάκελοι που περιέχουν μουσική, με πλήθος κομματιών (συμπεριλαμβανομένων των υποφακέλων)
  folders() {
    const m = new Map(), roots = (this.cfg.music.folders || []).map(r => path.resolve(expandHome(r)));
    for (const t of this.tracks) {
      if (t.kind !== 'music' || t.bad) continue;
      let d = path.dirname(path.resolve(t.path));
      const root = roots.find(r => this._fkey(d + path.sep).startsWith(this._fkey(r) + path.sep));
      for (;;) {
        m.set(d, (m.get(d) || 0) + 1);
        if (!root || this._fkey(d) === this._fkey(root)) break;
        const up = path.dirname(d); if (up === d) break; d = up;
      }
    }
    return [...m.entries()].map(([p, count]) => {
      const root = roots.find(r => this._fkey(p + path.sep).startsWith(this._fkey(r) + path.sep));
      const rel = root ? path.relative(root, p).split(path.sep).join('/') : p;
      return { path: p, name: rel ? rel : path.basename(p) + ' (όλος ο φάκελος)', rootName: root ? path.basename(root) : '', count };
    }).sort((a, b) => a.path.localeCompare(b.path));
  }

  /* ---------- αυτόματη ανάλυση τονικότητας ---------- */
  keyStats() {
    const m = this.tracks.filter(t => t.kind === 'music' && !t.bad);
    return { withKey: m.filter(t => t.key).length, total: m.length, tag: m.filter(t => t.keySrc === 'tag').length, auto: m.filter(t => t.keySrc === 'auto').length, manual: m.filter(t => t.keySrc === 'manual').length };
  }
  async analyzeKeys({ force = false } = {}) {
    if (this.keyJob.running) return false;
    const todo = this.tracks.filter(t => t.kind === 'music' && !t.bad && t.keySrc !== 'tag' && t.keySrc !== 'manual' && (force || t.keySrc !== 'auto'));
    this.keyJob = { running: true, done: 0, total: todo.length };
    this.log.info('Ανάλυση τονικότητας για', todo.length, 'κομμάτια…');
    const ffmpeg = this.cfg.ffmpegPath || 'ffmpeg'; let i = 0, sinceSave = 0;
    const worker = async () => {
      while (i < todo.length && this.keyJob.running) {
        const t = todo[i++];
        try {
          const r = await analyzeKey(ffmpeg, t.path, t.len);
          if (r && r.key) { this.autoKeys[t.id] = { key: r.key, conf: +r.confidence.toFixed(3), sig: t.sig }; if (++sinceSave >= 25) { this.saveKeys(); sinceSave = 0; } }
        } catch (e) { /* συνεχίζουμε με το επόμενο */ }
        this.keyJob.done++;
      }
    };
    try { await Promise.all([worker(), worker()]); } finally {
      this.saveKeys(); this._reindex(); this.keyJob.running = false;
      this.log.info('Η ανάλυση τονικότητας τελείωσε:', JSON.stringify(this.keyStats()));
    }
    return true;
  }
  stopKeyAnalysis() { this.keyJob.running = false; }

  /* ---------- εξώφυλλα ---------- */
  _dirImages(dir) {
    let v = this.dirImages.get(dir);
    if (v === undefined) {
      try { v = fs.readdirSync(dir).filter(f => FOLDER_ART.test(f)).sort().map(f => path.join(dir, f)); } catch (e) { v = []; }
      this.dirImages.set(dir, v);
    }
    return v;
  }
  coverState(t) {
    if (!t) return 'no';
    const m = this.coverMem.get(t.id); if (m) return m;
    if (fs.existsSync(path.join(this.coverDir, t.id + '.jpg'))) { this.coverMem.set(t.id, 'yes'); return 'yes'; }
    if (fs.existsSync(path.join(this.coverDir, t.id + '.none'))) { this.coverMem.set(t.id, 'no'); return 'no'; }
    if (!t.art && !this._dirImages(path.dirname(t.path)).length) return 'no';
    return 'unknown';
  }
  _extract(src) {
    return new Promise(resolve => {
      const p = spawn(this.cfg.ffmpegPath || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', src, '-an', '-map', '0:v:0', '-frames:v', '1',
        '-vf', "scale='min(640,iw)':-2", '-q:v', '3', '-f', 'mjpeg', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const parts = []; let size = 0;
      p.stdout.on('data', d => { size += d.length; if (size < 6e6) parts.push(d); });
      const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* */ } }, 20000);
      p.on('error', () => { clearTimeout(t); resolve(null); });
      p.on('close', () => { clearTimeout(t); const b = Buffer.concat(parts); resolve(b.length > 400 && b[0] === 0xFF && b[1] === 0xD8 ? b : null); });
    });
  }
  // Επιστρέφει Buffer JPEG ή null. Το αποτέλεσμα (και η απουσία) αποθηκεύεται, ώστε να γίνεται μία φορά ανά κομμάτι.
  cover(t) {
    if (!t) return Promise.resolve(null);
    const jpg = path.join(this.coverDir, t.id + '.jpg');
    if (this.coverMem.get(t.id) === 'yes') { try { return Promise.resolve(fs.readFileSync(jpg)); } catch (e) { this.coverMem.delete(t.id); } }
    if (this.coverMem.get(t.id) === 'no') return Promise.resolve(null);
    if (this.coverPending.has(t.id)) return this.coverPending.get(t.id);
    const job = (async () => {
      try { if (fs.existsSync(jpg)) { this.coverMem.set(t.id, 'yes'); return fs.readFileSync(jpg); } } catch (e) { /* */ }
      const sources = [];
      if (t.art) sources.push(t.path);
      sources.push(...this._dirImages(path.dirname(t.path)));
      for (const s of sources) {
        const b = await this._extract(s);
        if (b) {
          try { fs.mkdirSync(this.coverDir, { recursive: true }); fs.writeFileSync(jpg, b); } catch (e) { /* χωρίς cache */ }
          this.coverMem.set(t.id, 'yes'); return b;
        }
      }
      try { fs.mkdirSync(this.coverDir, { recursive: true }); fs.writeFileSync(path.join(this.coverDir, t.id + '.none'), ''); } catch (e) { /* */ }
      this.coverMem.set(t.id, 'no'); return null;
    })().finally(() => this.coverPending.delete(t.id));
    this.coverPending.set(t.id, job);
    return job;
  }
}
function pub(t, fmtKey) {
  return { id: t.id, kind: t.kind, title: t.title, artist: t.artist, album: t.album, genre: t.genre, bpm: t.bpm, energy: t.energy,
    year: t.year, len: Math.round(t.len), enabled: t.enabled, bad: t.bad, file: path.basename(t.path),
    key: t.key || '', keyText: t.key ? (fmtKey ? fmtKey(t.key) : t.key) : '', keySrc: t.keySrc || '', cover: !!(t.art) };
}
module.exports = { Library, pub, energyFromBpm };
