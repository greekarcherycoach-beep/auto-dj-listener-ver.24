'use strict';
/* Εκτίμηση τονικότητας από τον ήχο (για κομμάτια χωρίς tag key).
   Χρωματόγραμμα από FFT και συσχέτιση με τα προφίλ Krumhansl–Schmuckler. Είναι ΕΚΤΙΜΗΣΗ: τα tags από Mixed In Key ή Rekordbox είναι πιο αξιόπιστα. */
const { spawn } = require('child_process');
const { parseKey } = require('./keys');

const SR = 11025, N = 4096, HOP = 2048;
const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const NOTE_MAJOR = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const NOTE_MINOR = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}
const HANN = new Float64Array(N); for (let i = 0; i < N; i++) HANN[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));

function chromaOf(samples) {
  const chroma = new Float64Array(12), re = new Float64Array(N), im = new Float64Array(N);
  const lo = Math.ceil(110 * N / SR), hi = Math.floor(2000 * N / SR);
  const pcOfBin = new Int8Array(N / 2);
  for (let k = lo; k <= hi; k++) { const f = k * SR / N; pcOfBin[k] = ((Math.round(12 * Math.log2(f / 440)) + 9) % 12 + 12) % 12; }
  let frames = 0;
  for (let s = 0; s + N <= samples.length; s += HOP) {
    for (let i = 0; i < N; i++) { re[i] = samples[s + i] * HANN[i]; im[i] = 0; }
    fft(re, im);
    // Φασματική «λεύκανση»: διαιρούμε με τη μέση ένταση του frame, ώστε ένα δυνατό μπάσο ή ένα κρουστό να μην κυριαρχεί
    let sum = 0; const mag = new Float64Array(hi + 1);
    for (let k = lo; k <= hi; k++) { mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]); sum += mag[k]; }
    if (sum < 1e-6) continue;
    const mean = sum / (hi - lo + 1);
    for (let k = lo; k <= hi; k++) { const v = mag[k] / mean; if (v > 1) chroma[pcOfBin[k]] += Math.log(v) + 1e-9 * v; }
    frames++;
  }
  return { chroma, frames };
}
function pearson(a, b) {
  let ma = 0, mb = 0; for (let i = 0; i < 12; i++) { ma += a[i]; mb += b[i]; } ma /= 12; mb /= 12;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < 12; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}
function estimate(chroma) {
  let best = { r: -2, pc: 0, minor: false }, second = -2;
  const scores = [];
  for (let pc = 0; pc < 12; pc++) {
    const rot = i => chroma[(pc + i) % 12];
    const prof = Array.from({ length: 12 }, (_, i) => rot(i));
    for (const minor of [false, true]) {
      const r = pearson(prof, minor ? MIN : MAJ);
      scores.push({ r, pc, minor });
    }
  }
  scores.sort((a, b) => b.r - a.r);
  best = scores[0]; second = scores[1].r;
  const name = best.minor ? NOTE_MINOR[best.pc] + 'm' : NOTE_MAJOR[best.pc];
  return { key: parseKey(name), name, confidence: Math.max(0, best.r - second), corr: best.r };
}

function decode(ffmpeg, file, startSec, lenSec) {
  return new Promise(resolve => {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    if (startSec > 0) args.push('-ss', String(startSec));
    args.push('-t', String(lenSec), '-i', file, '-vn', '-ac', '1', '-ar', String(SR), '-f', 's16le', 'pipe:1');
    const p = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const parts = []; let size = 0;
    p.stdout.on('data', d => { parts.push(d); size += d.length; });
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* */ } }, 60000);
    p.on('error', () => { clearTimeout(t); resolve(null); });
    p.on('close', () => { clearTimeout(t); resolve(size ? Buffer.concat(parts) : null); });
  });
}
async function analyzeKey(ffmpeg, file, duration) {
  const len = 80, start = duration > len + 40 ? Math.floor(duration * 0.3) : 0;
  const buf = await decode(ffmpeg, file, start, len);
  if (!buf || buf.length < N * 2 * 4) return null;
  const n = Math.floor(buf.length / 2), x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = buf.readInt16LE(i * 2) / 32768;
  const { chroma, frames } = chromaOf(x);
  if (frames < 4) return null;
  return estimate(chroma);
}
module.exports = { analyzeKey };
