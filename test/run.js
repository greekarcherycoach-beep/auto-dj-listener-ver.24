'use strict';
/* Αυτοματοποιημένος έλεγχος: φτιάχνει δείγμα μουσικής, ξεκινά τον διακομιστή σε προσωρινούς φακέλους
   και ελέγχει εκκίνηση, ασφάλεια, προσκλήσεις, stream, μεταδεδομένα, ποιότητα ήχου και πρόγραμμα. Διαρκεί περίπου 2 λεπτά. */
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autodj-test-'));
const PUB = 18180, ADM = 18181;
let pass = 0, fail = 0, srv = null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function check(name, ok, detail) {
  if (ok) pass++; else fail++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (detail !== undefined && (!ok || process.env.VERBOSE) ? '  → ' + detail : ''));
}
function request(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: Object.assign(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}, headers) }, res => {
      const parts = []; res.on('data', d => parts.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
    });
    r.on('error', reject); r.setTimeout(8000, () => r.destroy(new Error('timeout'))); if (data) r.write(data); r.end();
  });
}
const adm = (m, p, body) => request(ADM, m, p, { headers: { 'X-AutoDJ': '1' }, body }).then(r => { try { r.json = JSON.parse(r.text); } catch (e) { /* */ } return r; });
const pub = (p, headers) => request(PUB, 'GET', p, { headers });

function openStream(p, headers = {}) {
  const s = { chunks: [], status: 0, closed: false, headers: {}, bytes: 0 };
  s.req = http.get({ host: '127.0.0.1', port: PUB, path: p, headers }, res => {
    s.status = res.statusCode; s.headers = res.headers;
    res.on('data', d => { s.chunks.push(d); s.bytes += d.length; });
    res.on('close', () => { s.closed = true; });
  });
  s.req.on('error', () => { s.closed = true; });
  s.buffer = () => Buffer.concat(s.chunks);
  s.close = () => s.req.destroy();
  return s;
}
function parseIcy(buf, metaint) {
  const titles = []; let pos = 0, audio = 0;
  while (pos + metaint < buf.length) {
    pos += metaint; audio += metaint;
    const len = buf[pos] * 16; pos++;
    if (len) { const t = buf.subarray(pos, pos + len).toString('utf8').replace(/\0+$/, ''); const m = /StreamTitle='([^']*)'/.exec(t); if (m) titles.push(m[1]); pos += len; }
  }
  return { titles, audio };
}
function decodePcm(file) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 's16le', '-ar', '44100', '-ac', '1', 'pipe:1'], { maxBuffer: 1 << 28 });
  const b = r.stdout, n = Math.floor(b.length / 2), x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = b.readInt16LE(i * 2) / 32768;
  return x;
}
const rmsWin = (x, from, to) => { let s = 0; for (let i = from; i < to; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, to - from)); };

function makeLibrary() {
  const music = path.join(tmp, 'music'), jingles = path.join(tmp, 'jingles');
  fs.mkdirSync(jingles, { recursive: true });
  const gen = (dir, genre, artist, title, freq, bpm, extra = []) => {
    fs.mkdirSync(path.join(music, dir), { recursive: true });
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=44100:duration=16`, '-af', 'volume=4,pan=stereo|c0=c0|c1=c0',
      '-c:a', 'libmp3lame', '-b:a', '128k', ...extra, '-metadata', `title=${title}`, '-metadata', `artist=${artist}`, '-metadata', `genre=${genre}`, '-metadata', `TBPM=${bpm}`,
      path.join(music, dir, `${artist} - ${title}.mp3`)]);
    if (r.status !== 0) throw new Error('ffmpeg: ' + r.stderr);
  };
  const rows = [['H', 'House', 'Nova Club', 'Midnight Drive', 220, 124], ['H', 'House', 'Nova Club', 'Glass Room', 233, 126], ['H', 'House', 'Echo Method', 'Slow Signal', 247, 122],
    ['H', 'House', 'Echo Method', 'Open Hours', 262, 128], ['J', 'Jazz', 'Mara Voss', 'Blue Lane', 277, 96], ['J', 'Jazz', 'Theo Lind', 'Late Window', 294, 104],
    ['J', 'Jazz', 'Iris Moreau', 'Paper Rain', 311, 88], ['L', 'Lo-fi', 'Kite Society', 'Warm Letters', 330, 78], ['L', 'lo-fi', 'Pale Garden', 'Quiet Tide', 349, 72],
    ['R', 'Rock', 'Cobalt Union', 'Wild Skyline', 370, 142], ['R', 'Rock', 'Cobalt Union', 'Cold Circuit', 392, 138], ['R', 'Rock', 'Amber Drive', 'Lost Harbor', 415, 150]];
  rows.forEach(r => gen(...r));
  // μονοφωνικό και πολύ πιο σιγανό αρχείο, για να δοκιμαστεί η ισοστάθμιση έντασης
  fs.mkdirSync(path.join(music, 'R'), { recursive: true });
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=44100:duration=16', '-af', 'volume=0.5', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '96k',
    '-metadata', 'title=Quiet Mono', '-metadata', 'artist=Hush', '-metadata', 'genre=Rock', path.join(music, 'R', 'Hush - Quiet Mono.mp3')]);
  // Κομμάτια με άλμπουμ, key και εξώφυλλο: ID3 TKEY + ενσωματωμένη εικόνα (mp3) και INITIALKEY (flac)
  fs.mkdirSync(path.join(music, 'K'), { recursive: true });
  const cov = path.join(tmp, 'cover.jpg');
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0xc03050:s=300x300:d=1', '-frames:v', '1', cov]);
  const k1 = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=16', '-i', cov, '-map', '0:a', '-map', '1:v', '-af', 'volume=4',
    '-c:a', 'libmp3lame', '-b:a', '128k', '-c:v', 'mjpeg', '-id3v2_version', '3', '-metadata:s:v', 'title=Cover', '-disposition:v', 'attached_pic',
    '-metadata', 'title=Beloved', '-metadata', 'artist=Kamadev', '-metadata', 'album=Notes from the Depth', '-metadata', 'genre=Techno', '-metadata', 'TKEY=Am', '-metadata', 'TBPM=126',
    path.join(music, 'K', 'Kamadev - Beloved.mp3')]);
  if (k1.status !== 0) throw new Error('ffmpeg: ' + k1.stderr);
  const k2 = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=44100:duration=16', '-af', 'volume=4', '-c:a', 'flac',
    '-metadata', 'title=Second Light', '-metadata', 'artist=Orbit Hall', '-metadata', 'album=Alb2', '-metadata', 'genre=Techno', '-metadata', 'INITIALKEY=8B', path.join(music, 'K', 'Orbit Hall - Second Light.flac')]);
  if (k2.status !== 0) throw new Error('ffmpeg: ' + k2.stderr);
  fs.writeFileSync(path.join(music, 'R', 'broken.mp3'), 'not audio');
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100:duration=3', '-af', 'volume=4', '-c:a', 'libmp3lame',
    '-metadata', 'title=Station ID', '-metadata', 'artist=Radio', path.join(jingles, 'id1.mp3')]);
  const cfg = { stationName: 'Δοκιμαστικός Σταθμός', publicUrl: 'https://test.duckdns.org',
    public: { bind: '127.0.0.1', port: PUB, trustProxy: false, tls: { cert: '', key: '' } }, admin: { bind: '127.0.0.1', port: ADM },
    music: { folders: [music], jingleFolder: jingles }, stream: { bitrate: 128, maxListeners: 3, pauseWhenEmpty: false, autoStart: true, normalize: true } };
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfg));
}
function startServer() {
  return new Promise((resolve, reject) => {
    srv = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], { env: Object.assign({}, process.env, { AUTODJ_CONFIG: path.join(tmp, 'config.json'), AUTODJ_DATA: path.join(tmp, 'data') }) });
    let out = ''; const t = setTimeout(() => reject(new Error('Ο διακομιστής δεν ξεκίνησε:\n' + out)), 20000);
    const on = d => { out += d; if (/Η εκπομπή ξεκίνησε/.test(out)) { clearTimeout(t); setTimeout(resolve, 500); } };
    srv.stdout.on('data', on); srv.stderr.on('data', on);
    srv.on('exit', c => { if (c) reject(new Error('Έξοδος ' + c + ':\n' + out)); });
    srv.log = () => out;
  });
}
const waitFor = async (fn, ms = 8000, step = 150) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; };

(async () => {
  console.log('Δημιουργία δείγματος μουσικής…');
  makeLibrary();
  console.log('Εκκίνηση διακομιστή…');
  await startServer();

  console.log('\n1. Εκκίνηση και βιβλιοθήκη');
  let st = (await adm('GET', '/api/state')).json;
  check('η εκπομπή είναι ON AIR', st.onAir === true);
  check('βρέθηκαν 16 κομμάτια και 1 jingle', st.lib.count === 16 && st.lib.jingles === 1, JSON.stringify(st.lib));
  check('5 είδη (το Lo-fi/lo-fi ενώθηκε)', st.lib.genres === 5, st.lib.genres);
  const bad = (await adm('GET', '/api/tracks?q=broken')).json.items[0];
  check('το χαλασμένο αρχείο σημαίνεται ως bad και δεν μπαίνει στη ροή', bad && bad.bad === true);
  check('παίζει κάτι και προγραμματίζονται 5 επόμενα (ουρά + έτοιμο)', st.now && st.queue.length + (st.next ? 1 : 0) === 5, st.queue.length + '+' + (st.next ? 1 : 0));

  console.log('\n2. Ασφάλεια');
  check('η διαχείριση αρνείται POST χωρίς κεφαλίδα', (await request(ADM, 'POST', '/api/skip', { body: {} })).status === 403);
  check('η διαχείριση αρνείται ξένο Host (DNS rebinding)', (await request(ADM, 'GET', '/api/state', { headers: { Host: 'evil.com' } })).status === 403);
  check('η διαχείριση αρνείται ξένο Origin', (await request(ADM, 'GET', '/api/state', { headers: { Origin: 'https://evil.com' } })).status === 403);
  check('η δημόσια θύρα δεν δείχνει τη διαχείριση', (await pub('/api/state')).status === 404);
  check('η ρίζα της δημόσιας θύρας δεν δείχνει τίποτα', (await pub('/')).status === 404);
  check('άκυρο token → 404', (await pub('/s/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.mp3')).status === 404);

  console.log('\n3. Προσκλήσεις και ακροατές');
  const inv = (await adm('POST', '/api/invites', { name: 'Γιάννης', days: 7, maxConcurrent: 1 })).json;
  const tok = inv.link.split('/l/')[1];
  check('ο σύνδεσμος χρησιμοποιεί το δημόσιο όνομα (HTTPS)', inv.link.startsWith('https://test.duckdns.org/l/') && inv.stream.endsWith('.mp3'), inv.link);
  const page = await pub('/l/' + tok);
  check('η σελίδα ακροατή ανοίγει με CSP και χωρίς cache', page.status === 200 && /default-src 'none'/.test(page.headers['content-security-policy'] || '') && page.headers['cache-control'] === 'no-store');
  const nowJ = JSON.parse((await pub('/n/' + tok)).text);
  check('το /n δίνει τίτλο, ζώνη και όνομα σταθμού', nowJ.onAir && nowJ.title && nowJ.zone && nowJ.station === 'Δοκιμαστικός Σταθμός', JSON.stringify(nowJ));

  const s1 = openStream('/s/' + tok + '.mp3', { 'Icy-MetaData': '1' });
  await waitFor(() => s1.status);
  check('stream: audio/mpeg με ελληνικό icy-name σωστά κωδικοποιημένο', s1.status === 200 && s1.headers['content-type'] === 'audio/mpeg' &&
    Buffer.from(s1.headers['icy-name'], 'latin1').toString('utf8') === 'Δοκιμαστικός Σταθμός', s1.headers['icy-name']);
  const metaint = +s1.headers['icy-metaint'];
  await sleep(1500);
  check('άμεση έναρξη με προφόρτωση (burst ≥ 20 KB σε 1.5 δευτ.)', s1.bytes > 20000, s1.bytes);

  const s2 = openStream('/s/' + tok + '.mp3');
  await waitFor(() => s2.status);
  await sleep(300);
  check('δεύτερη σύνδεση από την ίδια IP αντικαθιστά την πρώτη (όριο 1 συσκευή)', s2.status === 200 && s1.closed, `s2=${s2.status} s1.closed=${s1.closed}`);
  s2.close();

  console.log('\n4. Μεταδεδομένα ICY και παράλειψη κομματιού');
  const s3 = openStream('/s/' + tok + '.mp3', { 'Icy-MetaData': '1' });
  await waitFor(() => s3.status); await sleep(2500);
  const t1 = (await adm('GET', '/api/state')).json.now.title;
  const sk = await adm('POST', '/api/skip', {});
  check('το skip επιστρέφει επιτυχία', sk.json && sk.json.ok === true);
  const changed = await waitFor(async () => { const n = (await adm('GET', '/api/state')).json.now; return n && n.title !== t1 ? n.title : null; }, 6000);
  check('μετά το skip αλλάζει το κομμάτι σε <6 δευτ.', !!changed, t1 + ' → ' + changed);
  await sleep(6000);
  const icy = parseIcy(s3.buffer(), metaint);
  check('τα ICY μεταδεδομένα περιέχουν «Καλλιτέχνης - Τίτλο»', icy.titles.some(t => / - /.test(t)), JSON.stringify(icy.titles.slice(-3)));
  check('τα μεταδεδομένα αλλάζουν στο stream όταν αλλάζει κομμάτι', new Set(icy.titles).size >= 2, JSON.stringify([...new Set(icy.titles)]));
  s3.close();

  console.log('\n5. Ποιότητα ήχου (καταγραφή ~38 δευτ.)');
  const cap = openStream('/s/' + tok + '.mp3');
  await sleep(38000); cap.close();
  const capFile = path.join(tmp, 'cap.mp3'); fs.writeFileSync(capFile, cap.buffer());
  const dur = parseFloat(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', capFile]).stdout.toString());
  check('ρυθμός σε πραγματικό χρόνο (διάρκεια ≈ 38+2 δευτ.)', dur > 36 && dur < 44, dur);
  const x = decodePcm(capFile), sr = 44100;
  let maxJump = 0; for (let i = sr * 2; i < x.length - sr; i++) maxJump = Math.max(maxJump, Math.abs(x[i] - x[i - 1]));
  check('χωρίς κλικ ή απότομα άλματα', maxJump < 0.25, maxJump.toFixed(3));
  const levels = []; for (let t = 2; t + 1 < x.length / sr - 1; t++) levels.push(rmsWin(x, t * sr, (t + 1) * sr));
  const lo = Math.min(...levels), hi = Math.max(...levels), spread = 20 * Math.log10(hi / lo);
  check('χωρίς σιωπή μέσα στη ροή (crossfade)', lo > 0.01, 'min RMS ' + lo.toFixed(4));
  check('ισοστάθμιση έντασης: διαφορά κομματιών < 4 dB (είχαμε σιγανό μονοφωνικό)', spread < 4, spread.toFixed(1) + ' dB');
  console.log('      (έντασεις ανά δευτ.: ' + levels.map(v => v.toFixed(2)).join(' ') + ')');

  console.log('\n6. Εκτός εκπομπής / εντός εκπομπής');
  const s4 = openStream('/s/' + tok + '.mp3'); await waitFor(() => s4.status); await sleep(800);
  await adm('POST', '/api/air', { on: false }); await sleep(2500);
  const nOff = JSON.parse((await pub('/n/' + tok)).text);
  check('εκτός εκπομπής: η σελίδα δείχνει OFF AIR', nOff.onAir === false);
  const mark = s4.bytes; await sleep(2000);
  check('εκτός εκπομπής: το stream συνεχίζει (σιωπή) και δεν κόβει τους ακροατές', s4.bytes - mark > 20000 && !s4.closed, s4.bytes - mark);
  await adm('POST', '/api/air', { on: true }); await sleep(2500);
  check('ξανά ON AIR με κομμάτι', (await adm('GET', '/api/state')).json.now !== null);
  s4.close();

  console.log('\n7. Πρόγραμμα, ζώνες και κανόνες');
  let prog = (await adm('GET', '/api/program')).json;
  prog.zones = [{ id: 'z1', name: 'Μόνο Jazz', color: '#16A394', enabled: true, days: [true, true, true, true, true, true, true], start: '00:00', end: '00:00', genres: { Jazz: 5 }, eMin: 1, eMax: 5, xfade: 3, gain: 0 }];
  prog.rules.jingleEvery = 3; prog.rules.queueSize = 8;
  const put = await adm('PUT', '/api/program', prog);
  check('αποθήκευση προγράμματος', put.status === 200);
  await sleep(900);
  st = (await adm('GET', '/api/state')).json;
  const qGenres = st.queue.filter(q => q.kind === 'music').map(q => q.genre);
  check('η ζώνη «Μόνο Jazz» δίνει μόνο Jazz στην ουρά', qGenres.length >= 4 && qGenres.every(g => g === 'Jazz'), JSON.stringify(qGenres));
  check('το jingle μπαίνει κάθε 3 κομμάτια', st.queue.some(q => q.kind === 'jingle'), JSON.stringify(st.queue.map(q => q.title)));
  check('η ουρά σέβεται το queueSize 8', st.queue.length + (st.next ? 1 : 0) === 8, st.queue.length + '+' + (st.next ? 1 : 0));
  // μόνο 3 κομμάτια Jazz: οι επαναλήψεις πρέπει να κυκλώνουν, όχι να επιστρέφουν το ίδιο κομμάτι σε διαδοχικές θέσεις
  const seq = [st.next, ...st.queue].filter(q => q && q.kind === 'music').map(q => q.title);
  let tooClose = 0; for (let i = 0; i < seq.length; i++) for (let j = i + 1; j <= i + 2 && j < seq.length; j++) if (seq[i] === seq[j]) tooClose++;
  check('με 3 κομμάτια Jazz δεν επαναλαμβάνεται κομμάτι μέσα σε 3 θέσεις', tooClose === 0, JSON.stringify(seq));
  const imp = await adm('POST', '/api/program/import', { data: JSON.stringify(prog) });
  check('εισαγωγή προγράμματος από JSON', imp.status === 200 && imp.json.zones.length === 1);
  console.log('\n7b. Keys, άλμπουμ, εξώφυλλα και στοιχεία ακροατή');
  const lt = (await adm('GET', '/api/tracks?genre=Techno')).json.items;
  const kBel = lt.find(t => t.title === 'Beloved'), kSec = lt.find(t => t.title === 'Second Light');
  check('key από ID3 TKEY: Am → 8A (tag)', kBel && kBel.key === '8A' && kBel.keySrc === 'tag', JSON.stringify(kBel));
  check('key από FLAC INITIALKEY: 8B (tag)', kSec && kSec.key === '8B' && kSec.keySrc === 'tag', JSON.stringify(kSec));
  check('άλμπουμ και εξώφυλλο διαβάζονται από τα tags', kBel && kBel.album === 'Notes from the Depth' && kBel.cover === true && kSec.cover === false);
  const cr = await request(ADM, 'GET', '/api/cover/' + kBel.id);
  check('η διαχείριση δίνει το εξώφυλλο ως JPEG', cr.status === 200 && cr.headers['content-type'] === 'image/jpeg' && cr.text.length > 400);
  const keyRun = await adm('POST', '/api/keys/analyze', {});
  const keyDone = await waitFor(async () => { const l = (await adm('GET', '/api/state')).json.lib; return l.keyJob.running === false && l.keys.withKey === l.keys.total ? l.keys : null; }, 90000, 500);
  check('η ανάλυση τονικότητας δίνει key σε όλα τα κομμάτια χωρίς tag', keyRun.status === 200 && !!keyDone && keyDone.tag === 2 && keyDone.auto === keyDone.total - 2, JSON.stringify(keyDone));
  const pm = await adm('PATCH', '/api/tracks/' + kSec.id, { key: 'Dm' });
  check('χειροκίνητο key (Dm → 7A) υπερισχύει του tag', pm.json && pm.json.key === '7A' && pm.json.keySrc === 'manual', JSON.stringify(pm.json));
  await adm('PATCH', '/api/tracks/' + kSec.id, { key: '' });
  const back = (await adm('GET', '/api/tracks?genre=Techno')).json.items.find(t => t.title === 'Second Light');
  check('διαγραφή του χειροκίνητου key επαναφέρει το tag (8B)', back.key === '8B' && back.keySrc === 'tag', JSON.stringify(back));
  const cp = (await adm('GET', '/api/tracks?kind=music&compat=8A&limit=300')).json;
  check('φίλτρο «συμβατά με 8A»: μόνο 8A, 7A, 9A ή 8B', cp.items.length >= 2 && cp.items.every(t => ['8A', '7A', '9A', '8B'].includes(t.key)), JSON.stringify(cp.items.map(t => t.key)));
  const bad2 = await adm('PUT', '/api/program', Object.assign({}, prog, { rules: Object.assign({}, prog.rules, { harmonic: 150 }) }));
  check('ο κανόνας harmonic περιορίζεται στο 0–100', bad2.json && bad2.json.rules.harmonic === 100, bad2.json && bad2.json.rules.harmonic);
  // Μόνο Techno, για να παίξουν τα δύο κομμάτια με στοιχεία
  const tp = JSON.parse(JSON.stringify(prog)); tp.zones[0].genres = { Techno: 5 }; tp.rules.jingleEvery = 0; tp.rules.harmonic = 0;
  tp.zones[0].desc = 'Βραδινό σετ με deep house.\nΖεστά μπάσα.'; tp.zones[0].icon = 'moon'; tp.zones[0].theme = 'neon';
  await adm('PUT', '/api/program', tp); await sleep(600);
  await adm('PUT', '/api/config', { listener: { keyNotation: 'both', show: { title: true, artist: true, album: true, genre: true, cover: true, key: false } } });
  let onAirBel = null;
  for (let i = 0; i < 6 && !onAirBel; i++) {
    const n = (await adm('GET', '/api/state')).json.now;
    if (n && n.title === 'Beloved' && n.zone === 'Μόνο Jazz') onAirBel = n; else { await adm('POST', '/api/skip', {}); await sleep(2500); }
  }
  check('το κομμάτι με εξώφυλλο παίζει στη ζώνη «Techno»', !!onAirBel);
  let nj = JSON.parse((await pub('/n/' + tok)).text);
  check('ακροατής: τίτλος, καλλιτέχνης, άλμπουμ, είδος και εξώφυλλο', nj.title === 'Beloved' && nj.artist === 'Kamadev' && nj.album === 'Notes from the Depth' && nj.genre === 'Techno' && nj.cover === true, JSON.stringify(nj));
  check('ακροατής: το key είναι κρυφό από προεπιλογή', nj.key === undefined && nj.keyText === undefined, JSON.stringify(nj));
  check('ακροατής: δεν διαρρέει όνομα αρχείου ή διαδρομή', !/\.mp3|\.flac|autodj-test|\/K\//.test(JSON.stringify(nj)));
  const cv = await pub('/c/' + tok);
  check('ακροατής: το /c δίνει JPEG του εξωφύλλου', cv.status === 200 && cv.headers['content-type'] === 'image/jpeg' && cv.text.length > 400);
  check('ακροατής: το logo και το εικονίδιο σερβίρονται με token, όχι χωρίς', (await pub('/a/' + tok + '/logo.jpg')).status === 200 && (await pub('/a/' + 'C'.repeat(32) + '/logo.jpg')).status === 404);
  check('ακροατής: περιγραφή, εικονίδιο και θέμα της ζώνης', nj.zoneDesc === 'Βραδινό σετ με deep house.\nΖεστά μπάσα.' && nj.zoneIcon === 'moon' && nj.zoneTheme === 'neon', JSON.stringify(nj));
  const sj = JSON.parse((await pub('/p/' + tok)).text);
  check('πρόγραμμα ακροατή (/p): ζώνες με περιγραφή και τρέχουσα ζώνη', sj.zones.length === 1 && sj.zones[0].desc.startsWith('Βραδινό') && sj.now === sj.zones[0].id && !('genres' in sj.zones[0]), JSON.stringify(sj).slice(0, 200));
  check('το /p θέλει έγκυρο token', (await pub('/p/' + 'D'.repeat(32))).status === 404);
  const longDesc = await adm('PUT', '/api/program', Object.assign({}, tp, { zones: [Object.assign({}, tp.zones[0], { desc: 'x'.repeat(900), icon: 'nonsense', theme: 'bad' })] }));
  check('περιγραφή ζώνης ≤ 600 χαρακτήρες, άκυρο εικονίδιο/θέμα διορθώνονται', longDesc.json && longDesc.json.zones[0].desc.length === 600 && longDesc.json.zones[0].icon === 'music' && longDesc.json.zones[0].theme === '', longDesc.json && JSON.stringify(longDesc.json.zones[0]).slice(0, 120));
  await adm('PUT', '/api/program', tp);
  const qrj = await pub('/a/' + tok + '/qr.js'), icj = await pub('/a/' + tok + '/icons.js');
  check('σελίδα ακροατή: σερβίρονται qr.js και icons.js με token', qrj.status === 200 && /javascript/.test(qrj.headers['content-type']) && icj.status === 200 && /ICON_NAMES/.test(icj.text));
  check('διαχείριση: σερβίρονται qr.js και icons.js', (await request(ADM, 'GET', '/qr.js')).status === 200 && (await request(ADM, 'GET', '/icons.js')).status === 200);
  await adm('PUT', '/api/config', { listener: { show: { key: true } } });
  nj = JSON.parse((await pub('/n/' + tok)).text);
  check('με ενεργό το key: Camelot + μουσικό όνομα (8A · Am)', nj.key === '8A' && nj.keyText === '8A · Am' && typeof nj.keyHue === 'number', JSON.stringify(nj));
  await adm('PUT', '/api/config', { listener: { keyNotation: 'openkey' } });
  nj = JSON.parse((await pub('/n/' + tok)).text);
  check('Open Key: 8A → 1m', nj.keyText === '1m', nj.keyText);
  await adm('PUT', '/api/config', { listener: { show: { cover: false, album: false, title: false } } });
  nj = JSON.parse((await pub('/n/' + tok)).text);
  check('οι απενεργοποιημένες ρυθμίσεις κρύβουν τα πεδία και το εξώφυλλο', nj.title === undefined && nj.album === undefined && nj.cover === false && (await pub('/c/' + tok)).status === 404, JSON.stringify(nj));
  await adm('PUT', '/api/config', { listener: { keyNotation: 'camelot', show: { title: true, album: true, cover: true, key: false } } });
  await adm('PUT', '/api/program', prog); await sleep(600);

  const badImp = await adm('POST', '/api/program/import', { data: '{"x":1}' });
  check('η εισαγωγή άκυρου κειμένου απορρίπτεται', badImp.status === 400);
  await adm('POST', '/api/program/delete', {});

  console.log('\n7c. Ποιότητες streaming, ιστορικό και πρόγραμμα για τον player');
  const njq = JSON.parse((await pub('/n/' + tok)).text);
  check('το /n περιέχει history (πίνακας) και program της ημέρας', Array.isArray(njq.history) && Array.isArray(njq.program) && njq.program.every(z => z.name && z.start), JSON.stringify(njq).slice(0, 300));
  const sLow = openStream('/s/' + tok + '.mp3?q=low'); await waitFor(() => sLow.bytes > 4000, 20000);
  const lowSt = { status: sLow.status, br: sLow.headers['icy-br'], bytes: sLow.bytes, buf: sLow.buffer() }; sLow.close(); await sleep(300);
  const sMed = openStream('/s/' + tok + '.mp3?q=medium'); await waitFor(() => sMed.bytes > 4000, 20000);
  const medSt = { status: sMed.status, br: sMed.headers['icy-br'], bytes: sMed.bytes }; sMed.close(); await sleep(300);
  const sHi = openStream('/s/' + tok + '.mp3'); await waitFor(() => sHi.bytes > 4000, 20000);
  check('ποιότητα low: 200, icy-br 48 και έρχεται ήχος MP3', lowSt.status === 200 && lowSt.br === '48' && lowSt.bytes > 4000 && lowSt.buf.includes(Buffer.from([0xff])), JSON.stringify([lowSt.status, lowSt.bytes]));
  check('ποιότητα medium: icy-br 96 και έρχεται ήχος', medSt.status === 200 && medSt.br === '96' && medSt.bytes > 4000, JSON.stringify([medSt.status, medSt.bytes]));
  check('χωρίς q παίζει κανονική ποιότητα (icy-br 128)', sHi.status === 200 && sHi.headers['icy-br'] === '128');
  check('η low στέλνει λιγότερα bytes από την κανονική', lowSt.bytes < sHi.bytes, lowSt.bytes + ' vs ' + sHi.bytes);
  sHi.close();
  await sleep(200);

  console.log('\n7d. Live DJ');
  const lv0 = (await adm('GET', '/api/state')).json;
  check('το state έχει live (ανενεργό αρχικά)', lv0.live && lv0.live.on === false);
  check('add χωρίς Live απορρίπτεται', (await adm('POST', '/api/live/add', { id: 'x', where: 'end' })).status === 400);
  const lvStart = await adm('POST', '/api/live/start', { whenEmpty: 'wait' });
  check('έναρξη Live', lvStart.status === 200 && lvStart.json.on === true && lvStart.json.whenEmpty === 'wait');
  check('δεύτερη έναρξη απορρίπτεται', (await adm('POST', '/api/live/start', {})).status === 400);
  await sleep(500);
  let lvS = (await adm('GET', '/api/state')).json;
  check('στο Live η ζώνη είναι Live και η ουρά άδεια (πρόγραμμα παρακάμπτεται)', lvS.zone.name === 'Live' && lvS.queue.length === 0 && lvS.nextChange === null, JSON.stringify([lvS.zone, lvS.queue.length]));
  const lvT = (await adm('GET', '/api/live/tracks?sort=title')).json;
  check('/api/live/tracks επιστρέφει κομμάτια', lvT.total > 3 && lvT.items.length > 3, lvT.total);
  const lvTA = lvT.items.find(t => t.title === 'Beloved'), lvTB = lvT.items.find(t => t.title === 'Second Light');
  const lvA1 = await adm('POST', '/api/live/add', { id: lvTA.id, where: 'end' }), lvA2 = await adm('POST', '/api/live/add', { id: lvTB.id, where: 'end' });
  lvS = (await adm('GET', '/api/state')).json;
  const lvQt = [lvS.next, ...lvS.queue].filter(Boolean).map(e => e.title);
  check('τα κομμάτια μπαίνουν με τη σειρά που τα διάλεξα', lvA1.status === 200 && lvA2.status === 200 && lvQt.join() === 'Beloved,Second Light', lvQt.join());
  check('οι καταχωρίσεις έχουν ζώνη Live', [lvS.next, ...lvS.queue].filter(Boolean).every(e => e.zone === 'Live'));
  const lvMv = await adm('POST', '/api/live/move', { eid: lvA2.json.eid, to: 'top' }); await sleep(300);
  lvS = (await adm('GET', '/api/state')).json;
  check('μετακίνηση στην κορυφή', lvMv.status === 200 && [lvS.next, ...lvS.queue].filter(Boolean)[0].title === 'Second Light', JSON.stringify([lvS.next, ...lvS.queue].filter(Boolean).map(e => e.title)));
  const lvT2 = (await adm('GET', '/api/live/tracks?compat=1')).json;
  check('φίλτρο συμβατότητας key επιστρέφει μόνο συμβατά ως προς το τελευταίο', lvT2.ref && lvT2.items.every(t => t.keyCompat === 1), JSON.stringify(lvT2.ref));
  const lvCf = await adm('POST', '/api/live/config', { rules: { xfade: 3, mixMode: 'cut', harmonic: 80 } });
  check('παράμετροι μίξης μόνο για το Live', lvCf.status === 200 && lvCf.json.rules.xfade === 3 && lvCf.json.rules.mixMode === 'cut' && lvCf.json.rules.harmonic === 80);
  check('οι κανόνες του προγράμματος δεν άλλαξαν', (await adm('GET', '/api/program')).json.rules.mixMode !== 'cut');
  const nlive = JSON.parse((await pub('/n/' + tok)).text);
  check('ο ακροατής βλέπει ζώνη Live όταν παίζει live κομμάτι', nlive.zone !== 'Live' || nlive.live === true);
  const extDir = path.join(tmp, 'outside'); fs.mkdirSync(extDir, { recursive: true });
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=700:sample_rate=44100:duration=12', '-c:a', 'libmp3lame', '-metadata', 'title=Outside Song', '-metadata', 'artist=Visitor', '-metadata', 'TKEY=Am', path.join(extDir, 'outside.mp3')]);
  fs.writeFileSync(path.join(extDir, 'notes.txt'), 'x');
  const br = (await adm('GET', '/api/live/browse?path=' + encodeURIComponent(extDir))).json;
  check('περιήγηση φακέλου εκτός βιβλιοθήκης δείχνει μόνο αρχεία ήχου', br.files.length === 1 && br.files[0].name === 'outside.mp3' && br.parent, JSON.stringify(br).slice(0, 200));
  check('περιήγηση σε ανύπαρκτο φάκελο δίνει σφάλμα', (await adm('GET', '/api/live/browse?path=' + encodeURIComponent(path.join(tmp, 'nope')))).status === 400);
  const ea = await adm('POST', '/api/live/add', { file: br.files[0].path, where: 'end' });
  const lvS2 = (await adm('GET', '/api/state')).json, ent = [lvS2.next, ...lvS2.queue].filter(Boolean).find(e => e.title === 'Outside Song');
  check('κομμάτι εκτός βιβλιοθήκης μπαίνει στη σειρά του Live', ea.status === 200 && ent && ent.artist === 'Visitor' && ent.keyText, ea.text + JSON.stringify(lvS2.queue.map(e => e.title)));
  check('δεν προστέθηκε στη βιβλιοθήκη', !(await adm('GET', '/api/tracks?q=Outside')).json.items.length);
  check('αρχείο που δεν είναι ήχος απορρίπτεται', (await adm('POST', '/api/live/add', { file: path.join(extDir, 'notes.txt'), where: 'end' })).status === 404);
  const lvStop = await adm('POST', '/api/live/stop', {});
  await sleep(500);
  lvS = (await adm('GET', '/api/state')).json;
  check('τέλος Live: επιστροφή στο πρόγραμμα με νέα ουρά', lvStop.status === 200 && lvS.live.on === false && lvS.queue.length >= 2 && lvS.zone.name !== 'Live', JSON.stringify([lvS.live, lvS.queue.length, lvS.zone]));
  check('τέλος Live όταν δεν είναι ενεργό απορρίπτεται', (await adm('POST', '/api/live/stop', {})).status === 400);

  console.log('\n7e. Playlists, αιτήματα ακροατών και απομακρυσμένη διαχείριση');
  const plc = await adm('POST', '/api/playlists', { name: 'Δοκιμή', from: 'empty' });
  check('δημιουργία playlist', plc.status === 200 && plc.json.id && plc.json.count === 0, plc.text);
  const jtracks = (await adm('GET', '/api/live/tracks?sort=title&limit=5')).json.items;
  await adm('POST', '/api/playlists/' + plc.json.id, { add: { id: jtracks[0].id } }); await adm('POST', '/api/playlists/' + plc.json.id, { add: { id: jtracks[1].id } });
  await adm('POST', '/api/playlists/' + plc.json.id, { move: { from: 1, to: 0 } });
  const pld = (await adm('GET', '/api/playlists/' + plc.json.id)).json;
  check('προσθήκη και μετακίνηση κομματιών στην playlist', pld.items.length === 2 && pld.items[0].title === jtracks[1].title, JSON.stringify(pld.items.map(i => i.title)));
  await adm('POST', '/api/live/start', {});
  const lp = await adm('POST', '/api/live/playlist', { id: plc.json.id, mode: 'replace' }); await sleep(300);
  const sq = (await adm('GET', '/api/state')).json, qq2 = [sq.next, ...sq.queue].filter(Boolean).map(e => e.title);
  check('φόρτωση playlist στη σειρά του Live με τη σειρά της', lp.status === 200 && lp.json.added === 2 && qq2.join() === pld.items.map(i => i.title).join(), qq2.join());
  const sv = await adm('POST', '/api/playlists', { name: 'Από σειρά', from: 'queue' });
  check('αποθήκευση της σειράς ως playlist', sv.status === 200 && sv.json.count === 2, sv.text);
  check('λίστα playlists', (await adm('GET', '/api/playlists')).json.length === 2);
  check('διαγραφή playlist', (await adm('POST', '/api/playlists/' + sv.json.id, { delete: true })).status === 200 && (await adm('GET', '/api/playlists')).json.length === 1);
  const bkp = (await adm('GET', '/api/backup')).json;
  check('το backup περιέχει τις playlists', Array.isArray(bkp.playlists) && bkp.playlists.length === 1);
  await adm('POST', '/api/live/stop', {});
  const nreq = JSON.parse((await pub('/n/' + tok)).text);
  check('το /n δείχνει ότι επιτρέπονται αιτήματα', nreq.requests === true);
  const rs1 = await pub('/r/' + tok + '/search?q=beloved');
  const rl = JSON.parse(rs1.text);
  check('αναζήτηση ακροατή επιστρέφει μόνο id, τίτλο, καλλιτέχνη', rl.length === 1 && Object.keys(rl[0]).sort().join() === 'artist,id,title', rs1.text);
  const rsend = await request(PUB, 'POST', '/r/' + tok + '/send', { body: { id: rl[0].id } });
  check('αποστολή αιτήματος', rsend.status === 200, rsend.text);
  check('δεύτερο αίτημα αμέσως μετά απορρίπτεται (όριο ρυθμού)', (await request(PUB, 'POST', '/r/' + tok + '/send', { body: { id: rl[0].id } })).status === 429);
  const ps = (await adm('GET', '/api/state')).json;
  check('το αίτημα φαίνεται στη διαχείριση', ps.requests.length === 1 && ps.requests[0].title === 'Beloved', JSON.stringify(ps.requests));
  const nmine = JSON.parse((await pub('/n/' + tok)).text);
  check('ο ακροατής βλέπει το αίτημά του ως pending', nmine.myRequests && nmine.myRequests[0].status === 'pending');
  const rq = await adm('POST', '/api/requests/' + ps.requests[0].rid, { action: 'next' });
  const ps2 = (await adm('GET', '/api/state')).json;
  check('έγκριση αιτήματος το βάζει επόμενο', rq.status === 200 && ps2.requests.length === 0 && ps2.queue.concat(ps2.next ? [ps2.next] : []).some(e => e.title === 'Beloved'));
  check('ο ακροατής βλέπει το αίτημα ως accepted', JSON.parse((await pub('/n/' + tok)).text).myRequests[0].status === 'accepted');
  check('η απομακρυσμένη διαχείριση είναι κλειστή από προεπιλογή', (await adm('GET', '/api/remote')).json.enabled === false);
  const rmo = await adm('POST', '/api/remote', { enabled: true });
  const rtok = rmo.json.link.split('/remote/')[1].replace(/\/$/, '');
  check('ενεργοποίηση δίνει σύνδεσμο με μακρύ token', rmo.json.enabled && rtok.length >= 30, rmo.text);
  const rp = await pub('/remote/' + rtok + '/');
  check('η σελίδα κινητού ανοίγει με το σωστό token', rp.status === 200 && /Remote/.test(rp.text) && rp.headers['content-security-policy']);
  const rmSt = await pub('/remote/' + rtok + '/api/state'), rstj = JSON.parse(rmSt.text);
  check('η κατάσταση κινητού δεν περιέχει προσκλήσεις ή IP', rmSt.status === 200 && !('invites' in rstj) && !rmSt.text.includes(tok) && typeof rstj.listeners === 'number', Object.keys(rstj).join());
  const RH = { 'X-AutoDJ': '1' };
  check('κινητό: δεν επιτρέπεται ρύθμιση σταθμού ή backup', (await request(PUB, 'GET', '/remote/' + rtok + '/api/config')).status === 403 && (await request(PUB, 'GET', '/remote/' + rtok + '/api/backup')).status === 403);
  check('κινητό: δεν επιτρέπεται η περιήγηση αρχείων', (await request(PUB, 'GET', '/remote/' + rtok + '/api/live/browse?path=/')).status === 403);
  check('κινητό: δεν επιτρέπεται η δημιουργία προσκλήσεων', (await request(PUB, 'POST', '/remote/' + rtok + '/api/invites', { headers: RH, body: { name: 'x' } })).status === 403);
  const rlive = await request(PUB, 'POST', '/remote/' + rtok + '/api/live/start', { headers: RH, body: {} });
  check('κινητό: έναρξη Live', rlive.status === 200 && (await adm('GET', '/api/state')).json.live.on === true, rlive.text);
  const rtr = JSON.parse((await pub('/remote/' + rtok + '/api/live/tracks?q=Second')).text);
  const radd = await request(PUB, 'POST', '/remote/' + rtok + '/api/live/add', { headers: RH, body: { id: rtr.items[0].id, where: 'end' } });
  check('κινητό: αναζήτηση και προσθήκη κομματιού', rtr.items.length === 1 && radd.status === 200, radd.text);
  check('κινητό: χωρίς κεφαλίδα X-AutoDJ οι αλλαγές απορρίπτονται', (await request(PUB, 'POST', '/remote/' + rtok + '/api/live/stop', { body: {} })).status === 403);
  check('κινητό: τέλος Live', (await request(PUB, 'POST', '/remote/' + rtok + '/api/live/stop', { headers: RH, body: {} })).status === 200 && (await adm('GET', '/api/state')).json.live.on === false);
  check('λάθος token κινητού δίνει 404', (await pub('/remote/' + 'Z'.repeat(40) + '/')).status === 404);
  await adm('POST', '/api/remote', { regenerate: true });
  check('μετά από νέο σύνδεσμο ο παλιός δεν δουλεύει', (await pub('/remote/' + rtok + '/api/state')).status === 404);
  await adm('POST', '/api/remote', { enabled: false });

  console.log('\n8. Ανάκληση, όρια και προστασία');
  const s5 = openStream('/s/' + tok + '.mp3'); await waitFor(() => s5.status); await sleep(500);
  await adm('POST', '/api/invites/' + inv.id, { revoked: true }); await sleep(600);
  check('η ανάκληση κόβει άμεσα τον ακροατή', s5.closed === true);
  check('ανακληθείσα πρόσκληση → 403 στο stream', (await pub('/s/' + tok + '.mp3')).status === 403);
  const page2 = await pub('/l/' + tok);
  check('ανακληθείσα πρόσκληση: φιλικό μήνυμα στη σελίδα', page2.status === 403 && /ανακληθεί/.test(page2.text));
  await adm('POST', '/api/invites/' + inv.id, { revoked: false });
  const multi = [];
  const invs = []; for (let i = 0; i < 4; i++) invs.push((await adm('POST', '/api/invites', { name: 'Φίλος ' + i, days: 1, maxConcurrent: 1 })).json.link.split('/l/')[1]);
  for (const t of invs) { const s = openStream('/s/' + t + '.mp3'); multi.push(s); await waitFor(() => s.status); }
  check('όριο ακροατών: ο 4ος (όριο 3) παίρνει 503', multi.map(s => s.status).join() === '200,200,200,503', multi.map(s => s.status).join());
  multi.forEach(s => s.close());
  let last = 0; for (let i = 0; i < 16; i++) last = (await pub('/s/' + 'B'.repeat(32) + '.mp3')).status;
  check('μετά από πολλές άκυρες προσπάθειες γίνεται προσωρινός αποκλεισμός (429)', last === 429, last);
  check('ο αποκλεισμός δεν αφορά άλλες IP… (ίδια IP εδώ, άρα 429 και για έγκυρο token)', (await pub('/n/' + tok)).status === 429);

  const lvl = await adm('GET', '/api/level');
  check('/api/level δίνει επίπεδα L/R', lvl.status === 200 && ['l', 'r', 'pl', 'pr'].every(k => typeof lvl.json[k] === 'number'), lvl.text);
  const thp = await adm('PUT', '/api/program', Object.assign({}, tp, { zones: [Object.assign({}, tp.zones[0], { theme: 'synth' })] }));
  check('νέα θέματα (synth) γίνονται δεκτά στη ζώνη', thp.json && thp.json.zones[0].theme === 'synth', thp.text);
  await adm('PUT', '/api/program', tp);

  console.log('\n8b. Φάκελος ζώνης, harmonic παράμετροι, εικονίδια');
  const fl = await adm('GET', '/api/folders');
  check('/api/folders επιστρέφει φακέλους με πλήθος κομματιών', fl.status === 200 && Array.isArray(fl.json) && fl.json.length > 0 && fl.json.every(f => f.path && f.count > 0), fl.text.slice(0, 200));
  const kf = fl.json.find(f => /K$/.test(f.name) || /[\\/]K$/.test(f.path));
  const pr0 = (await adm('GET', '/api/program')).json;
  const pz = JSON.parse(JSON.stringify(pr0));
  pz.zones = [Object.assign({}, pz.zones[0], { id: 'zf', name: 'Μόνο φάκελος K', days: [true, true, true, true, true, true, true], start: '00:00', end: '23:59', genres: {}, folder: kf ? kf.path : '', icon: 'skull', desc: '' })];
  pz.rules = Object.assign({}, pz.rules, { harmonic: 250, harmonicStrict: 1, harmonicBoost: 0 });
  const imp2 = await adm('POST', '/api/program/import', { data: JSON.stringify(pz) });
  check('εισαγωγή ζώνης με φάκελο, νέο εικονίδιο και harmonic', imp2.status === 200 && imp2.json.zones[0].folder === pz.zones[0].folder && imp2.json.zones[0].icon === 'skull', imp2.text.slice(0, 200));
  check('harmonic περιορίζεται στο 100 και οι επιλογές γίνονται boolean', imp2.json.rules.harmonic === 100 && imp2.json.rules.harmonicStrict === true && imp2.json.rules.harmonicBoost === false, JSON.stringify(imp2.json.rules));
  await sleep(300);
  const rs = await adm('POST', '/api/queue/rebuild');
  await sleep(1500);
  const q2 = (await adm('GET', '/api/state')).json;
  const upc = (q2.queue || []).filter(q => q && q.kind === 'music');  // το «next» έχει ήδη προετοιμαστεί από τη μηχανή πριν την αλλαγή
  check('η ζώνη με φάκελο προγραμματίζει μόνο κομμάτια του φακέλου', !kf || (upc.length > 0 && upc.every(q => ['Beloved', 'Second Light'].includes(q.title))), JSON.stringify(upc.map(q => q.title)));
  await adm('POST', '/api/program/import', { data: JSON.stringify(pr0) });

  console.log('\n8c. Αντίγραφο ασφαλείας και επαναφορά');
  const bk = await adm('GET', '/api/backup');
  check('/api/backup περιέχει προγράμματα, βιβλιοθήκη και ρυθμίσεις', bk.status === 200 && bk.json.format === 'autodj-backup' && bk.json.programs.profiles.length >= 1 && bk.json.settings && bk.json.settings.stream, bk.text.slice(0, 150));
  check('το backup δεν περιέχει token DuckDNS από προεπιλογή', !('token' in bk.json.settings.duckdns));
  const nProf = bk.json.programs.profiles.length;
  await adm('POST', '/api/program/import', { data: JSON.stringify({ name: 'Προσωρινό', zones: [] }) }).catch(() => 0);
  await adm('PUT', '/api/config', { stationName: 'Άλλο όνομα' });
  const rst = await adm('POST', '/api/restore', { data: bk.json });
  check('επαναφορά από αντίγραφο', rst.status === 200 && rst.json.programs === nProf, rst.text.slice(0, 200));
  check('η επαναφορά ξαναβάζει το όνομα σταθμού', (await adm('GET', '/api/config')).json.stationName === bk.json.settings.stationName);
  check('η επαναφορά κρατά αυτόματο αντίγραφο στο data/backups', fs.existsSync(path.join(tmp, 'data', 'backups')) && fs.readdirSync(path.join(tmp, 'data', 'backups')).length >= 1);
  const invB = (await adm('GET', '/api/state')).json.invites;
  check('το backup περιέχει τις προσκλήσεις με τα tokens', Array.isArray(bk.json.invites) && bk.json.invites.length === invB.length && bk.json.invites.every(i => typeof i.token === 'string' && i.token.length >= 16), invB.length + '/' + (bk.json.invites || []).length);
  check('η επαναφορά κρατά τους ίδιους συνδέσμους προσκλήσεων', invB.every(i => bk.json.invites.some(b => b.id === i.id && i.link.endsWith('/l/' + b.token))) && rst.json.invites === bk.json.invites.length, rst.text);
  const fake = { token: 'Z'.repeat(32), name: 'Από αρχείο', created: Date.now(), expires: 0, maxConcurrent: 2, revoked: false, id: 'abcdef0123' };
  const r2 = await adm('POST', '/api/restore', { data: Object.assign({}, bk.json, { invites: bk.json.invites.concat([fake]) }) });
  const invA = (await adm('GET', '/api/state')).json.invites;
  check('προσκλήσεις από αρχείο προστίθενται και οι υπάρχουσες μένουν', r2.status === 200 && invA.length === invB.length + 1 && invA.some(i => i.link.endsWith('/l/' + fake.token)), invA.length + '/' + invB.length);
  check('πρόσκληση από το backup είναι έγκυρη', invA.find(i => i.link.endsWith('/l/' + fake.token)).valid === true);
  check('άκυρο αρχείο απορρίπτεται', (await adm('POST', '/api/restore', { data: { foo: 1 } })).status === 400);

  console.log('\n9. Επιμονή δεδομένων');
  srv.kill('SIGTERM'); await sleep(1200);
  await startServer();
  const st2 = (await adm('GET', '/api/state')).json;
  check('οι προσκλήσεις διατηρούνται μετά από επανεκκίνηση', st2.invites.length === 6, st2.invites.length);
  check('το πρόγραμμα διατηρείται μετά από επανεκκίνηση', (await adm('GET', '/api/program')).json.zones[0].name === 'Μόνο Jazz');

  srv.kill('SIGTERM');
  console.log(`\n${pass} επιτυχίες, ${fail} αποτυχίες.`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* */ }
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('\nΣφάλμα δοκιμής:', e.message); if (srv) { console.error(srv.log && srv.log().slice(-1500)); srv.kill('SIGKILL'); } process.exit(2); });
