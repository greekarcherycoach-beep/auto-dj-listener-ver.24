'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');
const os = require('os');
const { readJson, writeJson, expandHome, makeLogger, clamp, uid } = require('./util');
const Sched = require('./schedule');
const { Library, pub } = require('./library');
const Keys = require('./keys');
const { Station } = require('./station');
const { Engine } = require('./engine');
const { DuckDNS } = require('./duckdns');

const ROOT = path.resolve(__dirname, '..');
const CFG_FILE = process.env.AUTODJ_CONFIG || path.join(ROOT, 'config.json');
const DATA_DIR = process.env.AUTODJ_DATA || path.join(ROOT, 'data');

const DEFAULTS = {
  stationName: 'Auto DJ Radio',
  publicUrl: '',
  public: { bind: '127.0.0.1', port: 8080, trustProxy: true, tls: { cert: '', key: '' } },
  admin: { bind: '127.0.0.1', port: 8081 },
  duckdns: { enabled: false, domain: '', token: '', intervalMin: 5 },
  music: { folders: ['~/Music'], jingleFolder: '' },
  stream: { bitrate: 128, maxListeners: 20, pauseWhenEmpty: false, autoStart: true, normalize: true },
  invites: { defaultDays: 30, defaultMaxConcurrent: 2 },
  listener: { keyNotation: 'camelot', requests: true, show: { title: true, artist: true, album: true, genre: true, cover: true, key: false } },
  remote: { enabled: false, token: '' },
  ffmpegPath: '', ffprobePath: ''
};
function deepMerge(a, b) {
  const o = Array.isArray(a) ? a.slice() : Object.assign({}, a);
  for (const k in (b || {})) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a && typeof a[k] === 'object' && !Array.isArray(a[k])) o[k] = deepMerge(a[k], b[k]);
    else o[k] = b[k];
  }
  return o;
}

/* ---------- καταγραφή με μικρό αρχείο στη μνήμη για τη σελίδα διαχείρισης ---------- */
const base = makeLogger(); const logLines = [];
const tee = lvl => (...a) => { logLines.push({ t: Date.now(), l: lvl, m: a.map(String).join(' ') }); if (logLines.length > 300) logLines.shift(); base[lvl](...a); };
const log = { info: tee('info'), warn: tee('warn'), error: tee('error') };

/* ---------- ρυθμίσεις ---------- */
let firstRun = false;
if (!fs.existsSync(CFG_FILE)) { firstRun = true; writeJson(CFG_FILE, DEFAULTS); }
let cfg = deepMerge(DEFAULTS, readJson(CFG_FILE, {}));
const saveCfg = () => writeJson(CFG_FILE, cfg);

/* ---------- ffmpeg ---------- */
function checkTool(name, exe) {
  const r = spawnSync(exe, ['-version'], { encoding: 'utf8', windowsHide: true });
  return !r.error && r.status === 0;
}
const ffm = cfg.ffmpegPath || 'ffmpeg', ffp = cfg.ffprobePath || 'ffprobe';
if (!checkTool('ffmpeg', ffm) || !checkTool('ffprobe', ffp)) {
  console.error('\nΔεν βρέθηκε το ffmpeg (ή το ffprobe). Εγκατάστησέ το και ξαναξεκίνα:\n' +
    '  Windows: winget install Gyan.FFmpeg\n  macOS:   brew install ffmpeg\n  Linux:   sudo apt install ffmpeg\n' +
    'Αν είναι σε άλλον φάκελο, βάλε τη διαδρομή στα πεδία ffmpegPath και ffprobePath του config.json.\n');
  process.exit(1);
}
const mp3Ok = spawnSync(ffm, ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true });
if (!/libmp3lame/.test(mp3Ok.stdout || '')) { console.error('Το ffmpeg που βρέθηκε δεν έχει τον κωδικοποιητή libmp3lame. Εγκατάστησε πλήρη έκδοση.'); process.exit(1); }

/* ---------- πυρήνας ---------- */
const lib = new Library({ cfg, dataDir: DATA_DIR, log });
const station = new Station({ lib, dataDir: DATA_DIR, log });
const engine = new Engine({ station, cfg, log, hasListeners: () => listeners.size > 0 });
const ddns = new DuckDNS(log);
const startedAt = Date.now();

/* ---------- προσκλήσεις ---------- */
const INV_FILE = path.join(DATA_DIR, 'invites.json');
let invites = readJson(INV_FILE, []);
if (!Array.isArray(invites)) invites = [];
const saveInv = () => { try { writeJson(INV_FILE, invites); } catch (e) { log.warn('Δεν αποθηκεύτηκαν οι προσκλήσεις:', e.message); } };
let saveInvT = null; const saveInvSoon = () => { clearTimeout(saveInvT); saveInvT = setTimeout(saveInv, 2000); };
const invOk = i => !i.revoked && (!i.expires || i.expires > Date.now());
const invByToken = t => invites.find(i => i.token.length === t.length && crypto.timingSafeEqual(Buffer.from(i.token), Buffer.from(t)));
function newInvite({ name, days, maxConcurrent }) {
  const i = {
    id: uid(), token: crypto.randomBytes(24).toString('base64url'), name: String(name || 'Φίλος').trim().slice(0, 60) || 'Φίλος',
    created: Date.now(), expires: days > 0 ? Date.now() + days * 86400000 : 0,
    maxConcurrent: clamp(Math.round(+maxConcurrent) || 1, 1, 10), revoked: false, lastSeen: 0, lastIp: '', connects: 0, listenSec: 0
  };
  invites.push(i); saveInv(); return i;
}
function baseUrl() {
  if (cfg.publicUrl) return cfg.publicUrl.replace(/\/+$/, '');
  if (cfg.duckdns.domain) return 'https://' + String(cfg.duckdns.domain).replace(/\.duckdns\.org$/i, '') + '.duckdns.org';
  return (cfg.public.tls.cert ? 'https' : 'http') + '://localhost:' + cfg.public.port;
}
const invPub = i => ({
  id: i.id, name: i.name, created: i.created, expires: i.expires, maxConcurrent: i.maxConcurrent, revoked: i.revoked,
  valid: invOk(i), lastSeen: i.lastSeen, lastIp: i.lastIp, connects: i.connects, listenMin: Math.round(i.listenSec / 60),
  active: [...listeners.values()].filter(l => l.inv.id === i.id).length,
  link: baseUrl() + '/l/' + i.token, stream: baseUrl() + '/s/' + i.token + '.mp3'
});

/* ---------- playlists και αιτήματα ακροατών ---------- */
const PL_FILE = path.join(DATA_DIR, 'playlists.json');
let playlists = readJson(PL_FILE, []); if (!Array.isArray(playlists)) playlists = [];
const savePl = () => { try { writeJson(PL_FILE, playlists); } catch (e) { log.warn('Δεν αποθηκεύτηκαν οι playlists:', e.message); } };
const plItem = t => t.external ? { file: t.path, title: t.title, artist: t.artist, len: Math.round(t.len) } : { id: t.id, title: t.title, artist: t.artist, len: Math.round(t.len) };
const plPub = p => ({ id: p.id, name: p.name, count: p.items.length, len: p.items.reduce((s, i) => s + (i.len || 0), 0) });
async function plResolve(it) { return it.file ? await lib.external(it.file) : (lib.byId.get(it.id) || null); }
let requests = [];
const reqLast = new Map();
const reqPending = () => requests.filter(r => r.status === 'pending');
station.on('track', en => { if (en) for (const r of requests) if (r.status === 'accepted' && r.trackId === en.track.id) r.status = 'played'; });
function remoteLink() { return cfg.remote.token ? baseUrl() + '/remote/' + cfg.remote.token + '/' : ''; }

/* ---------- ακροατές και εκπομπή ---------- */
const listeners = new Map();
const NOW0 = { onAir: false, title: '', artist: '', album: '', genre: '', key: '', trackId: '', cover: false, zone: '', zoneId: '', color: '', since: 0, eid: '' };
let burst = [], burstBytes = 0, now = Object.assign({}, NOW0);
const fmtKey = k => Keys.formatKey(k, cfg.listener.keyNotation);
const METAINT = 16000;
const metaBlock = title => {
  const b = Buffer.from("StreamTitle='" + title.replace(/'/g, '`').slice(0, 220) + "';", 'utf8');
  const len = Math.ceil(b.length / 16), out = Buffer.alloc(1 + len * 16); out[0] = len; b.copy(out, 1); return out;
};
const icyTitle = () => now.onAir && now.title ? (now.artist && now.genre !== 'Jingle' ? now.artist + ' - ' + now.title : now.title) : cfg.stationName;

function updateNow() {
  const e = station.cur;
  if (e && engine.onAir) {
    const t = e.track;
    now = { onAir: true, title: t.title, artist: t.artist, album: t.album || '', genre: t.genre, key: t.key || '', trackId: t.id, cover: lib.coverState(t) !== 'no',
      zone: e.zoneName, zoneId: e.zoneId, color: e.color, since: e.startedAt || Date.now(), eid: e.eid };
    if (now.cover) lib.cover(t).then(b => { if (!b && now.trackId === t.id) now.cover = false; });
  } else now = Object.assign({}, NOW0);
}
station.on('track', () => { updateNow(); if (station.cur) log.info('▶', station.cur.track.artist, '-', station.cur.track.title, '[' + station.cur.zoneName + ']'); });
engine.on('state', updateNow);

engine.on('audio', chunk => {
  burst.push(chunk); burstBytes += chunk.length;
  const keep = Math.floor((cfg.stream.bitrate * 1000 / 8) * 2);
  while (burst.length > 1 && burstBytes - burst[0].length >= keep) burstBytes -= burst.shift().length;
  for (const c of listeners.values()) if (c.tier === 'high') sendTo(c, chunk);
  for (const t of Object.values(TIERS)) if (t.proc) { try { t.proc.stdin.write(chunk); } catch (e) { /* */ } }
});

/* ---------- χαμηλότερες ποιότητες (?q=medium|low): μετατροπή του κύριου stream, μόνο όσο υπάρχουν ακροατές ---------- */
const TIERS = {
  medium: { br: 96, args: ['-b:a', '96k'], proc: null, burst: [], bytes: 0, idle: null },
  low: { br: 48, args: ['-ac', '1', '-ar', '32000', '-b:a', '48k'], proc: null, burst: [], bytes: 0, idle: null }
};
function tierFor(q) { const t = TIERS[q]; return t && t.br < cfg.stream.bitrate ? q : 'high'; }
function startTier(name) {
  const t = TIERS[name]; if (t.proc) return; clearTimeout(t.idle); t.burst = []; t.bytes = 0;
  const p = spawn(ffm, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'mp3', '-i', 'pipe:0', '-c:a', 'libmp3lame'].concat(t.args, ['-id3v2_version', '0', '-write_xing', '0', '-flush_packets', '1', '-f', 'mp3', 'pipe:1']), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  t.proc = p;
  p.stdout.on('data', chunk => {
    t.burst.push(chunk); t.bytes += chunk.length;
    const keep = Math.floor(t.br * 1000 / 8 * 2);
    while (t.burst.length > 1 && t.bytes - t.burst[0].length >= keep) t.bytes -= t.burst.shift().length;
    for (const c of listeners.values()) if (c.tier === name) sendTo(c, chunk);
  });
  p.stderr.on('data', () => { /* αγνοούνται προειδοποιήσεις έναρξης */ });
  p.stdin.on('error', () => { /* */ });
  p.on('error', e => log.warn('Η ποιότητα ' + name + ' δεν ξεκίνησε:', e.message));
  p.on('exit', () => { if (t.proc === p) t.proc = null; if ([...listeners.values()].some(c => c.tier === name)) setTimeout(() => startTier(name), 1000); });
}
function stopTierLater(name) {
  const t = TIERS[name]; clearTimeout(t.idle);
  t.idle = setTimeout(() => { if (t.proc && ![...listeners.values()].some(c => c.tier === name)) { const p = t.proc; t.proc = null; try { p.stdin.end(); p.kill('SIGKILL'); } catch (e) { /* */ } } }, 30000);
  t.idle.unref();
}
function sendTo(c, chunk) {
  const res = c.res;
  if (res.destroyed || res.writableEnded) return;
  if (res.writableLength > 768 * 1024) { log.info('Αργός ακροατής αποσυνδέθηκε:', c.inv.name); res.destroy(); return; }
  c.bytes += chunk.length;
  if (!c.metaint) { res.write(chunk); return; }
  const parts = []; let off = 0;
  while (off < chunk.length) {
    const room = c.metaint - c.sinceMeta, take = Math.min(room, chunk.length - off);
    parts.push(chunk.subarray(off, off + take)); c.sinceMeta += take; off += take;
    if (c.sinceMeta === c.metaint) {
      const t = icyTitle();
      if (t !== c.lastMeta) { parts.push(metaBlock(t)); c.lastMeta = t; } else parts.push(Buffer.from([0]));
      c.sinceMeta = 0;
    }
  }
  res.write(Buffer.concat(parts));
}
setInterval(() => {   // κλείσιμο ακροατών με ανακληθείσα ή ληγμένη πρόσκληση
  for (const [id, c] of listeners) if (!invOk(c.inv)) { log.info('Αποσύνδεση ακροατή (η πρόσκληση δεν ισχύει):', c.inv.name); c.res.destroy(); listeners.delete(id); }
}, 15000).unref();

/* ---------- προστασία από δοκιμές διαρκών tokens ---------- */
const fails = new Map();
function clientIp(req) {
  let ip = req.socket.remoteAddress || '';
  if (cfg.public.trustProxy) { const x = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean); if (x.length) ip = x[x.length - 1]; }
  return ip.replace(/^::ffff:/, '');
}
function blocked(ip) { const f = fails.get(ip); return !!(f && f.until > Date.now()); }
function recordFail(ip) {
  const t = Date.now(); let f = fails.get(ip);
  if (!f || t - f.first > 600000) f = { n: 0, first: t, until: 0 };
  f.n++; if (f.n >= 15) { f.until = t + 600000; log.warn('Πολλές άκυρες προσπάθειες από', ip, '- προσωρινός αποκλεισμός.'); }
  fails.set(ip, f);
}
setInterval(() => { const t = Date.now(); for (const [k, f] of fails) if (t - f.first > 600000 && f.until < t) fails.delete(k); }, 60000).unref();

/* ---------- δημόσιος διακομιστής (ακροατές) ---------- */
const LISTEN_HTML = fs.readFileSync(path.join(ROOT, 'public', 'listen.html'));
const ASSETS = {};
for (const n of ['logo.jpg', 'icon.png', 'qr.js', 'icons.js']) { try { ASSETS[n] = fs.readFileSync(path.join(ROOT, 'public', n)); } catch (e) { /* προαιρετικό */ } }
function baseHeaders(extra) {
  return Object.assign({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' }, extra || {});
}
const plain = (res, code, msg) => { res.writeHead(code, baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8' })); res.end(msg || ''); };
const json = (res, code, obj, extra) => { res.writeHead(code, baseHeaders(Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extra))); res.end(JSON.stringify(obj)); };

function publicHandler(req, res) {
  try { publicRoute(req, res); } catch (e) {
    log.error('Δημόσιο αίτημα:', e.message);
    try { if (!res.headersSent) plain(res, 500, 'Error'); else res.destroy(); } catch (x) { /* */ }
  }
}
function publicRoute(req, res) {
  const ip = clientIp(req), p = (req.url || '/').split('?')[0];
  let m;
  if ((m = /^\/r\/([A-Za-z0-9_-]{20,64})\/(search|send)$/.exec(p))) { listenerRequest(req, res, ip, m[1], m[2]).catch(e => { try { json(res, 400, { error: String(e.message || e) }); } catch (x) { /* */ } }); return; }
  if ((m = /^\/remote\/([A-Za-z0-9_-]{20,80})(\/.*)?$/.exec(p))) { remoteRoute(req, res, ip, m[1], m[2] || '/').catch(e => { try { if (!res.headersSent) json(res, 500, { error: String(e.message || e) }); else res.destroy(); } catch (x) { /* */ } }); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') return plain(res, 405, 'Not allowed');
  if ((m = /^\/(l|s|n|c|p)\/([A-Za-z0-9_-]{20,64})(\.mp3)?\/?$/.exec(p))) {
    if (blocked(ip)) return plain(res, 429, 'Too many attempts. Try again later.');
    const inv = invByToken(m[2]);
    if (!inv) { recordFail(ip); return plain(res, 404, 'Not found'); }
    if (!invOk(inv)) {
      const msg = inv.revoked ? 'Η πρόσκληση έχει ανακληθεί.' : 'Η πρόσκληση έχει λήξει.';
      return m[1] === 'l' ? (res.writeHead(403, baseHeaders({ 'Content-Type': 'text/html; charset=utf-8' })), res.end('<meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font:16px system-ui;padding:2rem;max-width:30rem;margin:auto"><h2>' + msg + '</h2><p>Ζήτα νέα πρόσκληση από τον διαχειριστή του σταθμού.</p>'))
        : plain(res, 403, msg);
    }
    inv.lastSeen = Date.now(); inv.lastIp = ip; saveInvSoon();
    if (m[1] === 'l') {
      res.writeHead(200, baseHeaders({ 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; media-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" }));
      return res.end(req.method === 'HEAD' ? undefined : LISTEN_HTML);
    }
    if (m[1] === 'n') return json(res, 200, nowPublic(inv));
    if (m[1] === 'p') return json(res, 200, schedulePublic());
    if (m[1] === 'c') {
      const t = lib.byId.get(now.trackId) || lib.ext.get(now.trackId);
      if (!now.onAir || !t || !cfg.listener.show.cover) return plain(res, 404, 'No cover');
      lib.cover(t).then(b => {
        if (!b) return plain(res, 404, 'No cover');
        res.writeHead(200, baseHeaders({ 'Content-Type': 'image/jpeg', 'Content-Length': b.length, 'Cache-Control': 'private, max-age=3600' }));
        res.end(req.method === 'HEAD' ? undefined : b);
      }).catch(() => plain(res, 404, 'No cover'));
      return;
    }
    return handleStream(req, res, inv, ip, tierFor(new URL(req.url, 'http://x').searchParams.get('q')));
  }
  if ((m = /^\/a\/([A-Za-z0-9_-]{20,64})\/(logo\.jpg|icon\.png|qr\.js|icons\.js)$/.exec(p))) {
    const inv = invByToken(m[1]);
    if (!inv || !invOk(inv)) { recordFail(ip); return plain(res, 404, 'Not found'); }
    const f = ASSETS[m[2]]; if (!f) return plain(res, 404, 'Not found');
    res.writeHead(200, baseHeaders({ 'Content-Type': m[2].endsWith('.png') ? 'image/png' : m[2].endsWith('.js') ? 'text/javascript; charset=utf-8' : 'image/jpeg', 'Content-Length': f.length, 'Cache-Control': 'private, max-age=86400' }));
    return res.end(req.method === 'HEAD' ? undefined : f);
  }
  plain(res, 404, 'Not found');
}

/* ---------- αιτήματα ακροατών ---------- */
async function listenerRequest(req, res, ip, token, what) {
  if (blocked(ip)) return plain(res, 429, 'Too many attempts. Try again later.');
  const inv = invByToken(token);
  if (!inv || !invOk(inv)) { recordFail(ip); return plain(res, 404, 'Not found'); }
  if (!cfg.listener.requests) return json(res, 403, { error: 'Requests are turned off.' });
  if (what === 'search') {
    if (req.method !== 'GET') return plain(res, 405, 'Not allowed');
    const qq = (new URL(req.url, 'http://x').searchParams.get('q') || '').trim().toLowerCase();
    if (qq.length < 2) return json(res, 200, []);
    const out = [];
    for (const t of lib.tracks) {
      if (!lib.musicOk(t)) continue;
      if ((t.title + ' ' + t.artist).toLowerCase().includes(qq)) { out.push({ id: t.id, title: t.title, artist: t.artist }); if (out.length >= 15) break; }
    }
    return json(res, 200, out);
  }
  if (req.method !== 'POST') return plain(res, 405, 'Not allowed');
  const body = await readBody(req, 2048);
  const t = lib.byId.get(String(body.id || ''));
  if (!t || !lib.musicOk(t)) return json(res, 404, { error: 'Song not found.' });
  const last = reqLast.get(inv.id) || 0;
  if (Date.now() - last < 45000) return json(res, 429, { error: 'Please wait a little before the next request.' });
  const mine = reqPending().filter(r => r.invId === inv.id);
  if (mine.length >= 3) return json(res, 429, { error: 'You already have 3 requests waiting.' });
  if (reqPending().some(r => r.trackId === t.id)) return json(res, 409, { error: 'This song was already requested.' });
  if (reqPending().length >= 50) return json(res, 429, { error: 'The request list is full right now.' });
  reqLast.set(inv.id, Date.now());
  requests.push({ rid: uid(), trackId: t.id, title: t.title, artist: t.artist, by: inv.name, invId: inv.id, at: Date.now(), status: 'pending' });
  if (requests.length > 100) requests = requests.slice(-100);
  log.info('Αίτημα από', inv.name + ':', t.artist, '-', t.title);
  return json(res, 200, { ok: true });
}

/* ---------- απομακρυσμένη διαχείριση από το κινητό ---------- */
const REMOTE_OK = [
  ['GET', /^\/api\/(genres|playlists|requests|live\/tracks)$/], ['GET', /^\/api\/playlists\/[0-9a-f]{10}$/],
  ['POST', /^\/api\/skip$/], ['POST', /^\/api\/live\/(start|stop|add|move|remove|clear|playlist)$/],
  ['POST', /^\/api\/queue\/(top|remove|replace|add|rebuild)$/], ['POST', /^\/api\/playlists(\/[0-9a-f]{10})?$/], ['POST', /^\/api\/requests\/[0-9a-f]{10}$/]
];
function remoteState() {
  const st = stateView();
  return { stationName: st.stationName, onAir: st.onAir, clock: st.clock, live: { on: st.live.on, since: st.live.since, whenEmpty: st.live.whenEmpty }, now: st.now, next: st.next, queue: st.queue,
    zone: st.zone, listeners: st.listeners.length, requests: st.requests, history: st.history.slice(0, 5) };
}
async function remoteRoute(req, res, ip, token, sub) {
  if (blocked(ip)) return plain(res, 429, 'Too many attempts. Try again later.');
  const tk = cfg.remote && cfg.remote.token || '';
  const good = cfg.remote && cfg.remote.enabled && tk.length === token.length && crypto.timingSafeEqual(Buffer.from(tk), Buffer.from(token));
  if (!good) { recordFail(ip); return plain(res, 404, 'Not found'); }
  const hdr = { 'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
  if (sub === '/' || sub === '') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return plain(res, 405, 'Not allowed');
    res.writeHead(200, baseHeaders(Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, hdr)));
    return res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(path.join(ROOT, 'public', 'remote.html')));
  }
  if (sub === '/logo.jpg' && ASSETS['logo.jpg']) { res.writeHead(200, baseHeaders({ 'Content-Type': 'image/jpeg' })); return res.end(ASSETS['logo.jpg']); }
  if (!sub.startsWith('/api/')) return plain(res, 404, 'Not found');
  const u = new URL(req.url, 'http://x'), ap = sub;
  if (req.method === 'GET' && ap === '/api/state') return json(res, 200, remoteState());
  if (!REMOTE_OK.some(r => r[0] === req.method && r[1].test(ap))) return plain(res, 403, 'Not allowed');
  return api(req, res, ap, u.searchParams);
}

// Τι βλέπει ο ακροατής: μόνο όσα έχει επιτρέψει ο διαχειριστής
function nowPublic(inv) {
  const sh = cfg.listener.show;
  const o = { station: cfg.stationName, invite: inv.name, onAir: now.onAir, zone: now.zone, color: now.color, since: now.since, id: now.eid, keyNotation: cfg.listener.keyNotation };
  if (sh.title) o.title = now.title;
  if (sh.artist) o.artist = now.artist;
  if (sh.album && now.album) o.album = now.album;
  if (sh.genre) o.genre = now.genre;
  if (sh.key && now.key) { o.key = Keys.formatKey(now.key, 'camelot'); o.keyText = fmtKey(now.key); o.keyHue = Keys.keyHue(now.key); }
  o.cover = !!(sh.cover && now.cover);
  const z = now.onAir ? station.prof().zones.find(x => x.id === now.zoneId) : null;
  if (z) { o.zoneDesc = z.desc || ''; o.zoneIcon = z.icon || 'music'; o.zoneTheme = z.theme || ''; }
  if (now.onAir && now.zoneId === '_live') { o.live = true; o.zoneDesc = ''; o.zoneIcon = 'mic'; o.zoneTheme = ''; }
  o.requests = !!cfg.listener.requests;
  if (o.requests) o.myRequests = requests.filter(r => r.invId === inv.id).slice(-3).reverse().map(r => ({ title: r.title, status: r.status }));
  if (sh.title) o.history = station.history.filter(e => e.eid !== now.eid && e.track && e.track.genre !== 'Jingle' && e.track.title).slice(-10).reverse()
    .map(e => ({ id: e.eid, title: e.track.title, artist: sh.artist ? e.track.artist : '' }));
  { const es = engine.status(); o.pos = Math.round(es.posSec * 10) / 10; o.dur = Math.round(es.durSec * 10) / 10;
    const nx = es.next || station.queue[0];
    if (sh.title && nx && nx.track && nx.track.genre !== 'Jingle' && nx.track.title) o.next = { title: nx.track.title, artist: sh.artist ? nx.track.artist : '' }; }
  const di = (station.clock().getDay() + 6) % 7;
  o.program = station.prof().zones.filter(x => x.enabled && x.days[di]).sort((x, y) => (x.start === x.end ? '' : x.start).localeCompare(y.start === y.end ? '' : y.start))
    .map(x => ({ name: x.name, start: x.start, end: x.end, desc: x.desc || '' }));
  return o;
}

// Πρόγραμμα εβδομάδας για τον ακροατή: ζώνες με περιγραφή, ώρες και εικονίδιο
function schedulePublic() {
  const prof = station.prof(), cur = station.zoneNow();
  return { station: cfg.stationName, now: cur ? cur.id : '', zones: prof.zones.filter(z => z.enabled).map(z => ({
    id: z.id, name: z.name, color: z.color, days: z.days, start: z.start, end: z.end, desc: z.desc || '', icon: z.icon || 'music', theme: z.theme || '' })) };
}
function handleStream(req, res, inv, ip, tier) {
  tier = tier || 'high';
  if (listeners.size >= cfg.stream.maxListeners) return plain(res, 503, 'The station is full. Try again in a moment.');
  const mine = [...listeners.values()].filter(l => l.inv.id === inv.id);
  if (mine.length >= inv.maxConcurrent) {
    const same = mine.filter(l => l.ip === ip).sort((a, b) => a.since - b.since)[0];
    if (!same) return plain(res, 429, 'This invitation is already in use on ' + inv.maxConcurrent + ' device' + (inv.maxConcurrent === 1 ? '' : 's') + '.');
    same.res.destroy(); listeners.delete(same.id);
  }
  const wantMeta = req.headers['icy-metadata'] === '1';
  // Οι κεφαλίδες HTTP δέχονται μόνο latin1: στέλνουμε τα bytes UTF-8 ώστε οι players να δείξουν σωστά τα ελληνικά
  const headers = baseHeaders({ 'Content-Type': 'audio/mpeg', 'icy-name': Buffer.from(cfg.stationName, 'utf8').toString('latin1'), 'icy-br': String(tier === 'high' ? cfg.stream.bitrate : TIERS[tier].br), 'icy-pub': '0' });
  if (wantMeta) headers['icy-metaint'] = String(METAINT);
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  if (res.socket) { res.socket.setNoDelay(true); res.socket.setTimeout(0); }
  const c = { id: uid() + uid(), inv, res, ip, tier, since: Date.now(), bytes: 0, metaint: wantMeta ? METAINT : 0, sinceMeta: 0, lastMeta: null, ua: String(req.headers['user-agent'] || '').slice(0, 100) };
  if (tier !== 'high') startTier(tier);
  for (const b of (tier === 'high' ? burst : TIERS[tier].burst)) sendTo(c, b);
  listeners.set(c.id, c); inv.connects++;
  log.info('Ακροατής συνδέθηκε:', inv.name, '(' + ip + ') · συνολικά', listeners.size);
  const done = () => {
    if (!listeners.has(c.id)) return;
    listeners.delete(c.id); if (tier !== 'high') stopTierLater(tier); inv.listenSec += Math.round((Date.now() - c.since) / 1000); saveInvSoon();
    log.info('Ακροατής αποσυνδέθηκε:', inv.name, '· συνολικά', listeners.size);
  };
  res.on('close', done); res.on('error', done);
}

/* ---------- διακομιστής διαχείρισης (μόνο στο laptop) ---------- */
function readBody(req, limit = 3 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on('data', d => { size += d.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch (e) { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
function liveView() { return { on: station.live.on, since: station.live.since, whenEmpty: station.live.whenEmpty, rules: station.live.rules }; }
function stateView() {
  const prof = station.prof(), d = station.clock(), nc = Sched.nextChange(prof, d), zn = station.zoneNow();
  const entry = e => e ? { eid: e.eid, title: e.track.title, artist: e.track.artist, genre: e.track.genre, album: e.track.album || '', key: e.track.key || '', keyText: e.track.key ? fmtKey(e.track.key) : '', trackId: e.track.id, cover: e.track.art, bpm: e.track.bpm, energy: e.track.energy, kind: e.track.kind, zone: e.zoneName, color: e.color, airAt: e.airAt, note: e.note } : null;
  const st = engine.status();
  return {
    requests: reqPending().map(r => ({ rid: r.rid, title: r.title, artist: r.artist, by: r.by, at: r.at })), live: liveView(), stationName: cfg.stationName, onAir: engine.onAir, paused: st.paused, uptime: Math.round((Date.now() - startedAt) / 1000), clock: d.getTime(), sim: station.sim,
    now: station.cur ? Object.assign(entry(station.cur), { posSec: st.posSec, durSec: st.durSec }) : null,
    next: entry(st.next), queue: station.queue.map(entry), history: station.history.slice(-12).reverse().map(entry),
    zone: { name: zn.name, color: zn.color }, nextChange: nc && !station.live.on ? { at: nc.date.getTime(), zone: nc.zone ? nc.zone.name : 'Ελεύθερη ροή' } : null,
    listeners: [...listeners.values()].map(l => ({ id: l.id, name: l.inv.name, ip: l.ip, sec: Math.round((Date.now() - l.since) / 1000), kb: Math.round(l.bytes / 1024), ua: l.ua })),
    maxListeners: cfg.stream.maxListeners, bitrate: cfg.stream.bitrate,
    lib: { count: lib.tracks.filter(t => t.kind === 'music').length, jingles: lib.tracks.filter(t => t.kind === 'jingle').length, scanning: lib.scanning, progress: lib.progress, lastScan: lib.lastScan, genres: lib.genreList.length, error: lib.lastError, keys: lib.keyStats(), keyJob: lib.keyJob },
    profiles: station.profiles.map(p => ({ id: p.id, name: p.name })), current: station.current,
    invites: invites.map(invPub), baseUrl: baseUrl(), duckdns: ddns.status,
    engine: { underruns: st.underruns, encoderRestarts: st.encoderRestarts }
  };
}
const cfgView = () => ({
  stationName: cfg.stationName, publicUrl: cfg.publicUrl, stream: cfg.stream, music: cfg.music, invites: cfg.invites, listener: cfg.listener,
  duckdns: { enabled: cfg.duckdns.enabled, domain: cfg.duckdns.domain, intervalMin: cfg.duckdns.intervalMin, tokenSet: !!(cfg.duckdns.token || process.env.DUCKDNS_TOKEN) },
  net: { publicBind: cfg.public.bind, publicPort: cfg.public.port, tls: !!(cfg.public.tls.cert && cfg.public.tls.key), trustProxy: cfg.public.trustProxy, adminPort: cfg.admin.port }
});

async function api(req, res, p, q) {
  const M = req.method;
  const ok = (o) => json(res, 200, o || { ok: true });
  const bad = (m, code) => json(res, code || 400, { error: m });
  let m;
  if (M === 'GET' && p === '/api/state') return ok(stateView());
  if (M === 'GET' && p === '/api/level') return ok(engine.level());
  if (M === 'GET' && p === '/api/log') return ok(logLines.slice(-150));
  if (M === 'GET' && p === '/api/config') return ok(cfgView());
  if (M === 'GET' && p === '/api/backup') {
    const withSecrets = q.get('secrets') === '1';
    const c = cfgView(); const out = { stationName: c.stationName, publicUrl: c.publicUrl, stream: c.stream, music: c.music, invites: c.invites, listener: c.listener,
      duckdns: { enabled: c.duckdns.enabled, domain: c.duckdns.domain, intervalMin: c.duckdns.intervalMin } };
    if (withSecrets && cfg.duckdns.token) out.duckdns.token = cfg.duckdns.token;
    return ok({ format: 'autodj-backup', version: 1, savedAt: new Date().toISOString(), programs: station.exportAll(), library: lib.exportOv(), settings: out, invites: invites.map(i => Object.assign({}, i)), playlists: JSON.parse(JSON.stringify(playlists)) });
  }
  if (M === 'GET' && p === '/api/live/tracks') {
    const num = k => { const x = parseFloat(q.get(k)); return Number.isFinite(x) ? x : null; };
    const seq = [station.cur, station.pending, ...station.queue].filter(Boolean), ref = seq.length ? seq[seq.length - 1].track : null;
    const kind = q.get('kind') === 'jingle' ? 'jingle' : 'music', inF = lib.inFolder(q.get('folder') || ''), qq = (q.get('q') || '').trim().toLowerCase();
    const genre = q.get('genre') || '', cm = q.get('compat') || '', bMin = num('bMin'), bMax = num('bMax'), eMin = num('eMin'), eMax = num('eMax'), yMin = num('yMin'), yMax = num('yMax');
    const maxJump = num('maxJump');
    const inQ = new Set(seq.map(e => e.track.id));
    let items = lib.tracks.filter(t => t.kind === kind && t.enabled && !t.bad && (kind === 'jingle' || !lib.ov.genreOff[t.genre]));
    items = items.filter(t => (!genre || t.genre === genre) && (!inF || inF(t)) && (!qq || (t.title + ' ' + t.artist + ' ' + t.album + ' ' + t.genre).toLowerCase().includes(qq))
      && (bMin == null || t.bpm >= bMin) && (bMax == null || (t.bpm > 0 && t.bpm <= bMax)) && (eMin == null || t.energy >= eMin) && (eMax == null || (t.energy > 0 && t.energy <= eMax))
      && (yMin == null || t.year >= yMin) && (yMax == null || (t.year > 0 && t.year <= yMax)));
    const info = t => {
      const o = { keyCompat: null, bpmDiff: null, energyDiff: null };
      if (ref && ref.id !== t.id) {
        if (ref.key && t.key) o.keyCompat = Keys.compat(ref.key, t.key);
        if (ref.bpm > 0 && t.bpm > 0) { const r = t.bpm / ref.bpm; o.bpmDiff = Math.round(Math.min(Math.abs(r - 1), Math.abs(r * 2 - 1), Math.abs(r / 2 - 1)) * 1000) / 10; }
        if (ref.energy && t.energy) o.energyDiff = t.energy - ref.energy;
      }
      return o;
    };
    let rows = items.map(t => ({ t, m: info(t) }));
    if (ref && cm === '1') rows = rows.filter(r => r.m.keyCompat === 1);
    else if (ref && cm === 'boost') rows = rows.filter(r => r.m.keyCompat >= 0.5);
    if (ref && maxJump != null) rows = rows.filter(r => r.m.bpmDiff == null || r.m.bpmDiff <= maxJump);
    const score = r => (r.m.keyCompat === 1 ? 3 : r.m.keyCompat === 0.5 ? 1.5 : r.m.keyCompat === 0 ? -1 : 0) - (r.m.bpmDiff == null ? 1 : Math.min(r.m.bpmDiff, 30) / 6) - (r.m.energyDiff == null ? 0.5 : Math.abs(r.m.energyDiff) * 0.6) - (inQ.has(r.t.id) ? 5 : 0);
    const sort = q.get('sort') || (ref ? 'match' : 'title');
    const cmp = { match: (a, b) => score(b) - score(a), title: (a, b) => a.t.title.localeCompare(b.t.title), artist: (a, b) => a.t.artist.localeCompare(b.t.artist) || a.t.title.localeCompare(b.t.title),
      bpm: (a, b) => (a.t.bpm || 1e9) - (b.t.bpm || 1e9), energy: (a, b) => (a.t.energy || 9) - (b.t.energy || 9), key: (a, b) => (a.t.key || 'zz').localeCompare(b.t.key || 'zz', undefined, { numeric: true }), year: (a, b) => (b.t.year || 0) - (a.t.year || 0) };
    rows.sort(cmp[sort] || cmp.title);
    const off = Math.max(0, +q.get('offset') || 0), lim = clamp(+q.get('limit') || 60, 1, 200);
    return ok({ total: rows.length, ref: ref ? { id: ref.id, title: ref.title, artist: ref.artist, key: ref.key || '', keyText: ref.key ? fmtKey(ref.key) : '', bpm: ref.bpm, energy: ref.energy } : null,
      items: rows.slice(off, off + lim).map(r => Object.assign(pub(r.t, fmtKey), r.m, { queued: inQ.has(r.t.id) })) });
  }
  if (M === 'GET' && p === '/api/live/browse') {
    let dir = (q.get('path') || '').trim();
    const roots = () => { const r = [{ name: 'Αρχική', path: os.homedir() }]; if (process.platform === 'win32') for (const L of 'CDEFGHIJKLMNOPQRSTUVWXYZ') { const d = L + ':\\'; try { if (fs.existsSync(d)) r.push({ name: L + ':', path: d }); } catch (e) { /* */ } } return r; };
    if (!dir) return ok({ path: '', parent: null, dirs: roots(), files: [] });
    dir = path.resolve(expandHome(dir));
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return bad('Δεν ανοίγει ο φάκελος: ' + dir); }
    const dirs = [], files = [];
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) dirs.push({ name: e.name, path: path.join(dir, e.name) });
      else if (e.isFile() && lib.isAudio(e.name)) files.push({ name: e.name, path: path.join(dir, e.name) });
    }
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
    const parent = path.dirname(dir) !== dir ? path.dirname(dir) : '';
    return ok({ path: dir, parent, dirs: dirs.sort(byName).slice(0, 500), files: files.sort(byName).slice(0, 1000) });
  }
  if (M === 'GET' && p === '/api/playlists') return ok(playlists.map(plPub));
  if (M === 'GET' && (m = /^\/api\/playlists\/([0-9a-f]{10})$/.exec(p))) {
    const pl = playlists.find(x => x.id === m[1]); if (!pl) return bad('Άγνωστη playlist', 404);
    return ok(Object.assign(plPub(pl), { items: pl.items.map(i => ({ title: i.title, artist: i.artist, len: i.len || 0, external: !!i.file, missing: i.file ? !fs.existsSync(i.file) : !lib.byId.has(i.id) })) }));
  }
  if (M === 'GET' && p === '/api/requests') return ok(requests.slice(-50).reverse());
  if (M === 'GET' && p === '/api/remote') return ok({ enabled: !!cfg.remote.enabled, link: cfg.remote.enabled ? remoteLink() : '', hasToken: !!cfg.remote.token });
  if (M === 'GET' && p === '/api/folders') return ok(lib.folders());
  if (M === 'GET' && p === '/api/program') return ok(station.prof());
  if (M === 'GET' && p === '/api/genres') return ok(lib.genreList.map(g => Object.assign({}, g, { off: !!lib.genreOff[g.name] })));
  if (M === 'GET' && p === '/api/tracks') {
    const r = lib.list({ q: q.get('q') || '', genre: q.get('genre') || '', kind: q.get('kind') || '', key: q.get('key') || '', compat: q.get('compat') || '', offset: Math.max(0, +q.get('offset') || 0), limit: clamp(+q.get('limit') || 100, 1, 300) });
    return ok({ total: r.total, items: r.items.map(t => pub(t, fmtKey)) });
  }
  if (M === 'GET' && (m = /^\/api\/cover\/([0-9a-f]{12})$/.exec(p))) {
    const t = lib.byId.get(m[1]) || lib.ext.get(m[1]); const b = t ? await lib.cover(t) : null;
    if (!b) return plain(res, 404, 'No cover');
    res.writeHead(200, baseHeaders({ 'Content-Type': 'image/jpeg', 'Content-Length': b.length, 'Cache-Control': 'private, max-age=600' })); return res.end(b);
  }
  if (M !== 'GET') {
    if (req.headers['x-autodj'] !== '1') return bad('Απαιτείται κεφαλίδα X-AutoDJ', 403);
    const body = await readBody(req);
    if (p === '/api/air') { if (body.on) engine.goOnAir(); else engine.goOffAir(); return ok(); }
    if (p === '/api/skip') { return ok({ ok: await engine.skip() }); }
    if (p === '/api/queue/rebuild') { station.rebuild(); return ok(); }
    if (p === '/api/queue/top') { const i = station.queue.findIndex(e => e.eid === body.eid); if (i > 0) station.queue.unshift(station.queue.splice(i, 1)[0]); return ok(); }
    if (p === '/api/queue/remove') { station.queue = station.queue.filter(e => e.eid !== body.eid); station.fillQueue(); return ok(); }
    if (p === '/api/queue/replace') { station.replaceAt(body.eid); return ok(); }
    if (p === '/api/live/start') {
      if (!station.startLive({ whenEmpty: body.whenEmpty, rules: body.rules })) return bad('Το Live είναι ήδη ενεργό');
      engine.dropNext(false); updateNow(); log.info('● LIVE ξεκίνησε: το πρόγραμμα παρακάμπτεται.'); return ok(liveView());
    }
    if (p === '/api/live/stop') {
      if (!station.stopLive()) return bad('Το Live δεν είναι ενεργό');
      engine.dropNext(false); updateNow(); log.info('○ LIVE τελείωσε: επιστροφή στο πρόγραμμα.'); return ok(liveView());
    }
    if (p === '/api/live/config') { if (!station.setLive(body)) return bad('Το Live δεν είναι ενεργό'); return ok(liveView()); }
    if (p === '/api/live/add') {
      if (!station.live.on) return bad('Ξεκίνα πρώτα το Live');
      let t = null;
      if (body.file) { t = await lib.external(body.file); if (!t) return bad('Το αρχείο δεν διαβάστηκε (μη υποστηριζόμενο ή κατεστραμμένο).', 404); }
      else { t = lib.byId.get(body.id) || lib.ext.get(body.id); if (!t || t.bad || !t.enabled) return bad('Άγνωστο κομμάτι', 404); }
      const where = ['next', 'end', 'now'].includes(body.where) ? body.where : 'end';
      if (where !== 'end') engine.dropNext(true);
      const en = station.liveAdd(t, where === 'end' ? 'end' : 'next');
      if (where === 'now') await engine.skip();
      return ok({ eid: en.eid, title: t.title });
    }
    if (p === '/api/live/move') {
      if (!station.live.on) return bad('Ξεκίνα πρώτα το Live');
      if (station.pending && station.pending.eid === body.eid) { if (body.to === 'down' || body.to === 'bottom') engine.dropNext(true); return ok(); }
      if (body.to === 'top') engine.dropNext(true);
      return station.liveMove(body.eid, body.to) ? ok() : bad('Δεν βρέθηκε', 404);
    }
    if (p === '/api/live/remove') {
      if (station.pending && station.pending.eid === body.eid) { engine.dropNext(false); return ok(); }
      station.queue = station.queue.filter(e => e.eid !== body.eid); station.emit('queue'); return ok();
    }
    if (p === '/api/live/clear') { engine.dropNext(false); station.queue = []; station.emit('queue'); return ok(); }
    if (p === '/api/playlists') {
      const name = String(body.name || '').trim().slice(0, 60) || 'Playlist';
      let items = [];
      if (body.from === 'queue') items = [station.pending, ...station.queue].filter(Boolean).map(e => plItem(e.track));
      if (playlists.length >= 200) return bad('Πάρα πολλές playlists');
      const pl = { id: uid(), name, created: Date.now(), items }; playlists.push(pl); savePl(); return ok(plPub(pl));
    }
    if ((m = /^\/api\/playlists\/([0-9a-f]{10})$/.exec(p))) {
      const pl = playlists.find(x => x.id === m[1]); if (!pl) return bad('Άγνωστη playlist', 404);
      if (body.delete) { playlists = playlists.filter(x => x !== pl); savePl(); return ok(); }
      if (typeof body.name === 'string' && body.name.trim()) pl.name = body.name.trim().slice(0, 60);
      if (body.add) { const t = body.add.file ? await lib.external(body.add.file) : lib.byId.get(body.add.id); if (!t) return bad('Άγνωστο κομμάτι', 404); if (pl.items.length < 2000) pl.items.push(plItem(t)); }
      if (body.appendQueue) [station.pending, ...station.queue].filter(Boolean).forEach(e => { if (pl.items.length < 2000) pl.items.push(plItem(e.track)); });
      if (Number.isInteger(body.removeAt) && body.removeAt >= 0 && body.removeAt < pl.items.length) pl.items.splice(body.removeAt, 1);
      if (body.move && Number.isInteger(body.move.from) && Number.isInteger(body.move.to) && body.move.from >= 0 && body.move.from < pl.items.length) {
        const to = clamp(body.move.to, 0, pl.items.length - 1), [x] = pl.items.splice(body.move.from, 1); pl.items.splice(to, 0, x);
      }
      savePl(); return ok(plPub(pl));
    }
    if (p === '/api/live/playlist') {
      if (!station.live.on) return bad('Ξεκίνα πρώτα το Live');
      const pl = playlists.find(x => x.id === body.id); if (!pl) return bad('Άγνωστη playlist', 404);
      const mode = ['end', 'next', 'replace'].includes(body.mode) ? body.mode : 'end';
      let src = pl.items.slice(); if (body.shuffle) for (let i = src.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [src[i], src[j]] = [src[j], src[i]]; }
      const ts = []; let skipped = 0;
      for (const it of src) { const t = await plResolve(it); if (t && !t.bad && t.enabled) ts.push(t); else skipped++; }
      if (!ts.length) return bad('Η playlist δεν έχει διαθέσιμα κομμάτια.');
      if (mode === 'replace') { engine.dropNext(false); station.queue = []; } else if (mode === 'next') engine.dropNext(true);
      if (mode === 'next') ts.slice().reverse().forEach(t => station.liveAdd(t, 'next')); else ts.forEach(t => station.liveAdd(t, 'end'));
      return ok({ added: ts.length, skipped });
    }
    if ((m = /^\/api\/requests\/([0-9a-f]{10})$/.exec(p))) {
      const r = requests.find(x => x.rid === m[1]); if (!r || r.status !== 'pending') return bad('Το αίτημα δεν είναι διαθέσιμο', 404);
      if (body.action === 'reject') { r.status = 'rejected'; return ok(); }
      const t = lib.byId.get(r.trackId); if (!t || t.bad || !t.enabled) { r.status = 'rejected'; return bad('Το κομμάτι δεν είναι πια διαθέσιμο', 404); }
      const where = ['next', 'end', 'now'].includes(body.action) ? body.action : 'end';
      if (station.live.on) { if (where !== 'end') engine.dropNext(true); station.liveAdd(t, where === 'end' ? 'end' : 'next'); if (where === 'now') await engine.skip(); }
      else if (where === 'end') { const en = station.mkEntry(t, station.zoneNow(), 'Αίτημα'); station.queue.push(en); en.airAt = station.nextAirDate().getTime(); station.emit('queue'); }
      else { station.manualNext(t); if (where === 'now') await engine.skip(); }
      r.status = 'accepted'; return ok();
    }
    if (p === '/api/remote') {
      if (body.regenerate || (body.enabled && !cfg.remote.token)) cfg.remote.token = crypto.randomBytes(24).toString('base64url');
      if (body.enabled != null) cfg.remote.enabled = !!body.enabled;
      saveCfg(); return ok({ enabled: !!cfg.remote.enabled, link: cfg.remote.enabled ? remoteLink() : '', hasToken: !!cfg.remote.token });
    }
    if (p === '/api/queue/add') { const t = lib.byId.get(body.id); if (!t) return bad('Άγνωστο κομμάτι', 404); station.manualNext(t); return ok(); }
    if (p === '/api/sim') { station.setSim(!!body.on, clamp(+body.day || 0, 0, 6), String(body.time || '21:30')); return ok(); }
    if (p === '/api/program') { return ok(station.replaceCurrent(body)); }
    if (p === '/api/program/select') { return station.select(String(body.id)) ? ok() : bad('Άγνωστο πρόγραμμα', 404); }
    if (p === '/api/program/new') {
      const t = Sched.TEMPLATES[+body.template]; if (!t) return bad('Άγνωστο πρότυπο');
      return ok(station.add(Sched.mkProfile(t.name, t.zones()), true));
    }
    if (p === '/api/program/dup') { const c = JSON.parse(JSON.stringify(station.prof())); c.name += ' (αντίγραφο)'; return ok(station.add(c, true)); }
    if (p === '/api/program/import') {
      let o = body.data; if (typeof o === 'string') { try { o = JSON.parse(o); } catch (e) { return bad('Το κείμενο δεν είναι έγκυρο JSON'); } }
      if (!o || typeof o !== 'object' || !Array.isArray(o.zones)) return bad('Δεν μοιάζει με πρόγραμμα Auto DJ');
      return ok(station.add(o, true));
    }
    if (p === '/api/program/delete') { return station.remove(String(body.id || station.current)) ? ok() : bad('Χρειάζεται τουλάχιστον ένα πρόγραμμα'); }
    if (p === '/api/library/scan') { if (lib.scanning) return ok({ already: true }); lib.scan().then(() => station.rebuild()); return ok(); }
    if (p === '/api/keys/analyze') { if (lib.keyJob.running) return ok({ already: true }); lib.analyzeKeys({ force: !!body.force }).then(() => station.scheduleRebuild()); return ok(); }
    if (p === '/api/keys/stop') { lib.stopKeyAnalysis(); return ok(); }
    if (p === '/api/genres/off') { lib.setGenreOff(String(body.name), !!body.off); station.scheduleRebuild(); return ok(); }
    if ((m = /^\/api\/tracks\/([0-9a-f]{12})$/.exec(p))) { const t = lib.setTrack(m[1], body); if (!t) return bad('Άγνωστο κομμάτι', 404); station.scheduleRebuild(); return ok(pub(t, fmtKey)); }
    if (p === '/api/invites') {
      const i = newInvite({ name: body.name, days: body.days != null ? +body.days : cfg.invites.defaultDays, maxConcurrent: body.maxConcurrent != null ? body.maxConcurrent : cfg.invites.defaultMaxConcurrent });
      return ok(invPub(i));
    }
    if ((m = /^\/api\/invites\/([0-9a-f]{10})$/.exec(p))) {
      const i = invites.find(x => x.id === m[1]); if (!i) return bad('Άγνωστη πρόσκληση', 404);
      if (body.delete) { invites = invites.filter(x => x !== i); for (const [id, c] of listeners) if (c.inv === i) { c.res.destroy(); listeners.delete(id); } saveInv(); return ok(); }
      if ('revoked' in body) {
        i.revoked = !!body.revoked;
        if (i.revoked) for (const [id, c] of listeners) if (c.inv === i) { log.info('Ανάκληση: αποσύνδεση του', i.name); c.res.destroy(); listeners.delete(id); }
      }
      if (typeof body.name === 'string' && body.name.trim()) i.name = body.name.trim().slice(0, 60);
      if ('maxConcurrent' in body) i.maxConcurrent = clamp(Math.round(+body.maxConcurrent) || 1, 1, 10);
      if ('days' in body) i.expires = +body.days > 0 ? Date.now() + (+body.days) * 86400000 : 0;
      saveInv(); return ok(invPub(i));
    }
    if (p === '/api/kick') { const c = listeners.get(String(body.id)); if (c) { c.res.destroy(); listeners.delete(c.id); } return ok(); }
    if (p === '/api/restore') {
      const b = body.data;
      if (!b || b.format !== 'autodj-backup' || !b.programs || !Array.isArray(b.programs.profiles)) return bad('Το αρχείο δεν είναι αντίγραφο ασφαλείας του Auto DJ');
      try { // αυτόματο αντίγραφο της τρέχουσας κατάστασης πριν την επαναφορά
        const dir = path.join(DATA_DIR, 'backups'); fs.mkdirSync(dir, { recursive: true });
        writeJson(path.join(dir, 'before-restore-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json'), { format: 'autodj-backup', version: 1, programs: station.exportAll(), library: lib.exportOv() });
        const old = fs.readdirSync(dir).filter(f => f.startsWith('before-restore-')).sort(); old.slice(0, Math.max(0, old.length - 10)).forEach(f => { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* */ } });
      } catch (e) { log.warn('Δεν δημιουργήθηκε αυτόματο αντίγραφο:', e.message); }
      if (!station.restoreAll(b.programs)) return bad('Το αντίγραφο δεν περιέχει προγράμματα');
      if (b.library) lib.restoreOv(b.library);
      let nInv = 0;
      if (Array.isArray(b.invites) && body.invites !== false) { // συγχώνευση: οι υπάρχουσες προσκλήσεις που λείπουν από το αρχείο μένουν
        for (const r of b.invites.slice(0, 2000)) {
          if (!r || typeof r.token !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(r.token)) continue;
          const rec = { id: /^[0-9a-f]{10}$/.test(String(r.id)) ? r.id : uid(), token: r.token, name: String(r.name || 'Φίλος').trim().slice(0, 60) || 'Φίλος',
            created: +r.created || Date.now(), expires: +r.expires > 0 ? +r.expires : 0, maxConcurrent: clamp(Math.round(+r.maxConcurrent) || 1, 1, 10), revoked: !!r.revoked,
            lastSeen: +r.lastSeen || 0, lastIp: String(r.lastIp || '').slice(0, 64), connects: +r.connects || 0, listenSec: +r.listenSec || 0 };
          const ex = invites.find(x => x.token === rec.token);
          if (ex) { const keep = { id: ex.id, lastSeen: Math.max(ex.lastSeen, rec.lastSeen), connects: Math.max(ex.connects, rec.connects), listenSec: Math.max(ex.listenSec, rec.listenSec), lastIp: ex.lastIp || rec.lastIp }; Object.assign(ex, rec, keep); }
          else { while (invites.some(x => x.id === rec.id)) rec.id = uid(); invites.push(rec); }
          nInv++;
        }
        saveInv();
        for (const [id, c] of listeners) if (!invOk(c.inv)) { try { c.res.destroy(); } catch (e) { /* */ } listeners.delete(id); }
      }
      let nPl = 0;
      if (Array.isArray(b.playlists)) for (const r of b.playlists.slice(0, 200)) {
        if (!r || !Array.isArray(r.items)) continue;
        const rec = { id: /^[0-9a-f]{10}$/.test(String(r.id)) ? r.id : uid(), name: String(r.name || 'Playlist').slice(0, 60), created: +r.created || Date.now(),
          items: r.items.slice(0, 2000).filter(i => i && (typeof i.id === 'string' || typeof i.file === 'string')).map(i => ({ id: i.id, file: i.file, title: String(i.title || '').slice(0, 200), artist: String(i.artist || '').slice(0, 200), len: +i.len || 0 })) };
        const ix = playlists.findIndex(x => x.id === rec.id); if (ix >= 0) playlists[ix] = rec; else playlists.push(rec); nPl++;
      }
      if (nPl) savePl();
      let res = { warnings: [] };
      if (b.settings && body.settings !== false) { const st = Object.assign({}, b.settings); res = applyConfig(st); }
      return ok({ ok: true, programs: station.profiles.length, invites: nInv, playlists: nPl, warnings: res.warnings || [] });
    }
    if (p === '/api/config') return ok(applyConfig(body));
  }
  return bad('Άγνωστη διαδρομή', 404);
}
function applyConfig(b) {
  const warn = [];
  if (typeof b.stationName === 'string') cfg.stationName = b.stationName.trim().slice(0, 60) || 'Auto DJ Radio';
  if (typeof b.publicUrl === 'string') cfg.publicUrl = b.publicUrl.trim().replace(/\/+$/, '');
  if (b.stream) {
    const s = b.stream;
    if (s.bitrate != null) { const br = clamp(Math.round(+s.bitrate) || 128, 64, 320); if (br !== cfg.stream.bitrate) { cfg.stream.bitrate = br; burst = []; burstBytes = 0; engine.restartEncoder(); } }
    if (s.maxListeners != null) cfg.stream.maxListeners = clamp(Math.round(+s.maxListeners) || 20, 1, 500);
    if (s.pauseWhenEmpty != null) cfg.stream.pauseWhenEmpty = !!s.pauseWhenEmpty;
    if (s.autoStart != null) cfg.stream.autoStart = !!s.autoStart;
    if (s.normalize != null) cfg.stream.normalize = !!s.normalize;
  }
  if (b.listener) {
    const l = b.listener;
    if (['camelot', 'openkey', 'musical', 'both'].includes(l.keyNotation)) cfg.listener.keyNotation = l.keyNotation;
    if (l.requests != null) cfg.listener.requests = !!l.requests;
    if (l.show && typeof l.show === 'object') for (const k of Object.keys(cfg.listener.show)) if (k in l.show) cfg.listener.show[k] = !!l.show[k];
  }
  if (b.invites) {
    if (b.invites.defaultDays != null) cfg.invites.defaultDays = clamp(Math.round(+b.invites.defaultDays) || 0, 0, 3650);
    if (b.invites.defaultMaxConcurrent != null) cfg.invites.defaultMaxConcurrent = clamp(Math.round(+b.invites.defaultMaxConcurrent) || 1, 1, 10);
  }
  if (b.music) {
    if (Array.isArray(b.music.folders)) {
      cfg.music.folders = b.music.folders.map(s => String(s).trim()).filter(Boolean).slice(0, 20);
      cfg.music.folders.forEach(f => { if (!fs.existsSync(expandHome(f))) warn.push('Ο φάκελος δεν βρέθηκε: ' + f); });
    }
    if (typeof b.music.jingleFolder === 'string') { cfg.music.jingleFolder = b.music.jingleFolder.trim(); if (cfg.music.jingleFolder && !fs.existsSync(expandHome(cfg.music.jingleFolder))) warn.push('Ο φάκελος jingle δεν βρέθηκε.'); }
  }
  if (b.duckdns) {
    const d = b.duckdns;
    if (d.enabled != null) cfg.duckdns.enabled = !!d.enabled;
    if (typeof d.domain === 'string') cfg.duckdns.domain = d.domain.trim().replace(/^https?:\/\//, '').replace(/\.duckdns\.org.*$/i, '');
    if (typeof d.token === 'string' && d.token.trim()) cfg.duckdns.token = d.token.trim();
    if (d.intervalMin != null) cfg.duckdns.intervalMin = clamp(Math.round(+d.intervalMin) || 5, 1, 120);
    ddns.configure(cfg.duckdns);
  }
  saveCfg();
  return { ok: true, warnings: warn, cfg: cfgView() };
}

const ADMIN_HTML = () => fs.readFileSync(path.join(ROOT, 'admin', 'admin.html'));
async function adminHandler(req, res) {
  try {
    // Προστασία από DNS rebinding και ξένες σελίδες: δεκτά μόνο τοπικά ονόματα
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return plain(res, 403, 'Forbidden');
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) return plain(res, 403, 'Forbidden');
    const u = new URL(req.url, 'http://localhost'), p = u.pathname;
    if ((p === '/qr.js' || p === '/icons.js') && ASSETS[p.slice(1)]) { res.writeHead(200, baseHeaders({ 'Content-Type': 'text/javascript; charset=utf-8' })); return res.end(ASSETS[p.slice(1)]); }
    if (p === '/' || p === '/index.html') { res.writeHead(200, baseHeaders({ 'Content-Type': 'text/html; charset=utf-8' })); return res.end(ADMIN_HTML()); }
    if (p === '/schedule.js') { res.writeHead(200, baseHeaders({ 'Content-Type': 'application/javascript; charset=utf-8' })); return res.end(fs.readFileSync(path.join(ROOT, 'src', 'schedule.js'))); }
    if (p.startsWith('/api/')) return await api(req, res, p, u.searchParams);
    plain(res, 404, 'Not found');
  } catch (e) {
    log.error('Admin:', e.message);
    if (!res.headersSent) json(res, 500, { error: 'Εσωτερικό σφάλμα: ' + e.message });
  }
}

/* ---------- εκκίνηση ---------- */
function makePublicServer() {
  const t = cfg.public.tls;
  if (t.cert && t.key) {
    const load = () => ({ cert: fs.readFileSync(expandHome(t.cert)), key: fs.readFileSync(expandHome(t.key)) });
    const srv = https.createServer(Object.assign({ minVersion: 'TLSv1.2' }, load()), publicHandler);
    setInterval(() => { try { srv.setSecureContext(load()); } catch (e) { log.warn('Δεν ανανεώθηκε το πιστοποιητικό:', e.message); } }, 12 * 3600 * 1000).unref();
    return srv;
  }
  return http.createServer(publicHandler);
}
async function main() {
  const pub_ = makePublicServer();
  pub_.on('clientError', (e, s) => { try { s.destroy(); } catch (x) { /* */ } });
  pub_.keepAliveTimeout = 5000;
  await new Promise((resolve, reject) => { pub_.once('error', reject); pub_.listen(cfg.public.port, cfg.public.bind, resolve); }).catch(e => {
    console.error('\nΔεν ανοίγει η θύρα ' + cfg.public.port + ' (' + e.code + '). ' + (e.code === 'EACCES' ? 'Οι θύρες κάτω από 1024 θέλουν δικαιώματα διαχειριστή. Χρησιμοποίησε Caddy μπροστά (δες README) ή αύξησε τη θύρα.' : e.code === 'EADDRINUSE' ? 'Η θύρα χρησιμοποιείται ήδη από άλλο πρόγραμμα.' : e.message) + '\n');
    process.exit(1);
  });
  const adm = http.createServer(adminHandler);
  await new Promise((resolve, reject) => { adm.once('error', reject); adm.listen(cfg.admin.port, cfg.admin.bind, resolve); }).catch(e => {
    console.error('Δεν ανοίγει η θύρα διαχείρισης ' + cfg.admin.port + ' (' + e.code + ').'); process.exit(1);
  });
  engine.on('fatal', () => process.exit(1));
  engine.start();
  ddns.configure(cfg.duckdns);
  log.info('Auto DJ ξεκίνησε.');
  log.info('Διαχείριση (μόνο σε αυτό το laptop): http://localhost:' + cfg.admin.port);
  log.info('Δημόσιος σταθμός:', (cfg.public.tls.cert ? 'https' : 'http') + '://' + cfg.public.bind + ':' + cfg.public.port, '· σύνδεσμοι προσκλήσεων:', baseUrl() + '/l/…');
  if (firstRun) log.info('Δημιουργήθηκε το config.json. Άνοιξε τη διαχείριση, ρύθμισε φακέλους μουσικής και φτιάξε προσκλήσεις.');
  await lib.scan();
  station.rebuild();
  if (cfg.stream.autoStart && lib.tracks.some(t => lib.musicOk(t))) engine.goOnAir();
  else if (!lib.tracks.some(t => lib.musicOk(t))) log.warn('Δεν βρέθηκε μουσική. Πρόσθεσε φακέλους από τη σελίδα διαχείρισης (Ρυθμίσεις) και πάτα «Σάρωση».');
  const stop = () => { log.info('Τερματισμός…'); saveInv(); ddns.stop(); engine.shutdown(); for (const c of listeners.values()) c.res.destroy(); setTimeout(() => process.exit(0), 300); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
process.on('uncaughtException', e => log.error('Απρόβλεπτο σφάλμα:', e.stack || e.message));
process.on('unhandledRejection', e => log.error('Απρόβλεπτο σφάλμα:', e && e.stack || e));
main();
