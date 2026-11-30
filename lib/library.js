'use strict';
// Βιβλιοθήκη: σάρωση φακέλων, ετικέτες μέσω ffprobe, cache, επιλογή κομματιών.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { readJson, writeJson, log, warn } = require('./util');

const EXT = new Set(['.mp3', '.m4a', '.aac', '.flac', '.ogg', '.oga', '.opus', '.wav', '.wma', '.aiff', '.aif', '.mp4', '.webm']);
const CACHE_VER = 2;

const idOf = p => crypto.createHash('sha1').update(p).digest('hex').slice(0, 12);

function energyFromBpm(b) {
  if (!(b > 0)) return 0;
  if (b < 80) return 1;
  if (b < 100) return 2;
  if (b < 118) return 3;
  if (b < 132) return 4;
  return 5;
}

class Library {
  constructor(cfg, dataDir, program) {
    this.cfg = cfg;               // αναφορά στο config (musicDirs, jingleDirs, ffprobePath)
    this.program = program;       // αναφορά στο program.lib (genreCfg, trackOv)
    this.file = path.join(dataDir, 'library.json');
    this.tracks = [];             // βασικά δεδομένα από αρχεία
    this.byId = new Map();
    this.scan = { running: false, done: 0, total: 0, added: 0, failed: 0, last: 0, msg: '' };
    const c = readJson(this.file, null);
    if (c && c.version === CACHE_VER && Array.isArray(c.tracks)) {
      this.cache = new Map(c.tracks.map(t => [t.path, t]));
      this._index(c.tracks);
    } else this.cache = new Map();
  }

  _index(list) {
    this.tracks = list;
    this.byId = new Map(list.map(t => [t.id, t]));
  }

  /* ---- ενεργές ιδιότητες μετά τις παρακάμψεις του διαχειριστή ---- */
  view(t) {
    const L = this.program.lib || {};
    const ov = (L.trackOv && L.trackOv[t.id]) || {};
    const genre = (ov.genre || t.genre || 'Άγνωστο').trim() || 'Άγνωστο';
    const gc = (L.genreCfg && L.genreCfg[genre]) || {};
    const bpm = ov.bpm != null ? ov.bpm : t.bpm;
    let energy = ov.energy || gc.energy || energyFromBpm(bpm) || 3;
    const genreOn = gc.enabled !== false;
    return {
      id: t.id, kind: t.kind, path: t.path, title: ov.title || t.title, artist: ov.artist || t.artist,
      genre, bpm: bpm || 0, energy, year: t.year || 0, len: t.len,
      enabled: ov.enabled !== false && genreOn && !t.bad, trackOn: ov.enabled !== false, genreOn, bad: !!t.bad,
      overridden: Object.keys(ov).length > 0
    };
  }
  views(kind) { return this.tracks.filter(t => !kind || t.kind === kind).map(t => this.view(t)); }
  get(id) { const t = this.byId.get(id); return t ? this.view(t) : null; }
  markBad(id) { const t = this.byId.get(id); if (t) { t.bad = true; this._save(); } }

  genres() {
    const m = new Map();
    for (const t of this.tracks) {
      if (t.kind !== 'music') continue;
      const v = this.view(t);
      let g = m.get(v.genre);
      if (!g) { g = { name: v.genre, count: 0, on: 0, bpmSum: 0, bpmN: 0 }; m.set(v.genre, g); }
      g.count++; if (v.enabled) g.on++;
      if (v.bpm > 0) { g.bpmSum += v.bpm; g.bpmN++; }
    }
    const L = this.program.lib || {};
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name, 'el')).map(g => {
      const gc = (L.genreCfg && L.genreCfg[g.name]) || {};
      return { name: g.name, count: g.count, on: g.on, bpm: g.bpmN ? Math.round(g.bpmSum / g.bpmN) : 0, enabled: gc.enabled !== false, energy: gc.energy || 0 };
    });
  }

  query({ q = '', genre = '', kind = '', offset = 0, limit = 100 }) {
    const s = String(q).trim().toLowerCase();
    const out = [];
    let total = 0;
    for (const t of this.tracks) {
      if (kind && t.kind !== kind) continue;
      const v = this.view(t);
      if (genre && v.genre !== genre) continue;
      if (s && !(v.title + ' ' + v.artist + ' ' + path.basename(t.path)).toLowerCase().includes(s)) continue;
      if (total >= offset && out.length < limit) out.push(v);
      total++;
    }
    return { total, tracks: out };
  }

  /* ---- σάρωση ---- */
  _save() {
    try { writeJson(this.file, { version: CACHE_VER, tracks: this.tracks }); } catch (e) { warn('Αποτυχία αποθήκευσης βιβλιοθήκης:', e.message); }
  }

  _probe(file) {
    return new Promise(resolve => {
      execFile(this.cfg.ffprobePath || 'ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', file],
        { timeout: 20000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, out) => {
          if (err) return resolve(null);
          try { resolve(JSON.parse(out)); } catch (e) { resolve(null); }
        });
    });
  }

  _walk(root, found, depth = 0) {
    let ents;
    try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(root, e.name);
      if (e.isDirectory()) { if (depth < 12) this._walk(p, found, depth + 1); }
      else if (e.isFile() && EXT.has(path.extname(e.name).toLowerCase())) found.push(p);
    }
  }

  async rescan() {
    if (this.scan.running) return false;
    const sc = this.scan;
    Object.assign(sc, { running: true, done: 0, total: 0, added: 0, failed: 0, msg: 'Αναζήτηση αρχείων…' });
    try {
      const jobs = [];
      const seen = new Set();
      const add = (dirs, kind) => {
        for (const d of dirs || []) {
          if (!d) continue;
          const root = path.resolve(d);
          if (!fs.existsSync(root)) { warn('Ο φάκελος δεν υπάρχει:', root); continue; }
          const files = [];
          this._walk(root, files);
          for (const f of files) { if (!seen.has(f)) { seen.add(f); jobs.push({ f, kind, root }); } }
        }
      };
      add(this.cfg.musicDirs, 'music');
      add(this.cfg.jingleDirs, 'jingle');
      sc.total = jobs.length;
      const out = [];
      let next = 0;
      const worker = async () => {
        while (next < jobs.length) {
          const j = jobs[next++];
          try {
            const st = fs.statSync(j.f);
            const key = j.f;
            const c = this.cache.get(key);
            if (c && c.size === st.size && c.mtime === st.mtimeMs && c.kind === j.kind && c.root === j.root) {
              out.push(c);
            } else {
              const pr = await this._probe(j.f);
              if (!pr || !pr.format) { sc.failed++; }
              else out.push(this._makeTrack(j, st, pr));
              if (pr && pr.format) sc.added++;
            }
          } catch (e) { sc.failed++; }
          sc.done++;
          if (sc.done % 20 === 0) sc.msg = `Ανάγνωση ${sc.done} από ${sc.total}…`;
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      out.sort((a, b) => a.path.localeCompare(b.path));
      this.cache = new Map(out.map(t => [t.path, t]));
      this._index(out);
      this._save();
      sc.last = Date.now();
      sc.msg = `Βρέθηκαν ${out.filter(t => t.kind === 'music').length} κομμάτια` + (sc.failed ? ` (${sc.failed} αρχεία δεν διαβάστηκαν)` : '') + '.';
      log('Βιβλιοθήκη:', sc.msg);
    } catch (e) {
      sc.msg = 'Σφάλμα σάρωσης: ' + e.message; warn(sc.msg);
    } finally { sc.running = false; }
    return true;
  }

  _makeTrack(j, st, pr) {
    const tags = {};
    for (const k in (pr.format.tags || {})) tags[k.toLowerCase()] = String(pr.format.tags[k]);
    const base = path.basename(j.f, path.extname(j.f)).replace(/^\d{1,3}[\s._-]+/, '');
    let artist = (tags.artist || tags.album_artist || '').trim();
    let title = (tags.title || '').trim();
    if (!title) {
      title = base;
      const ix = base.indexOf(' - ');
      if (ix > 0) { if (!artist) artist = base.slice(0, ix).trim(); title = base.slice(ix + 3).trim(); }
    }
    if (!artist) artist = 'Άγνωστος καλλιτέχνης';
    let genre = (tags.genre || '').split(/[;/]/)[0].replace(/^\(\d+\)/, '').trim();
    if (!genre || /^\d+$/.test(genre)) {
      const rel = path.relative(j.root, path.dirname(j.f));
      genre = rel && !rel.startsWith('..') ? rel.split(path.sep)[0] : '';
      if (!genre) genre = j.kind === 'jingle' ? 'Jingle' : 'Άγνωστο';
    }
    let bpm = parseFloat(tags.tbpm || tags.bpm || tags.tempo || '');
    bpm = bpm > 40 && bpm < 260 ? Math.round(bpm) : 0;
    const y = parseInt(String(tags.date || tags.year || tags.tyer || tags.tdrc || '').slice(0, 4), 10);
    return {
      id: idOf(j.f), path: j.f, root: j.root, kind: j.kind, size: st.size, mtime: st.mtimeMs,
      title, artist, genre, bpm, year: y > 1900 && y < 2100 ? y : 0,
      len: Math.max(1, parseFloat(pr.format.duration) || 0)
    };
  }
}

module.exports = { Library };
