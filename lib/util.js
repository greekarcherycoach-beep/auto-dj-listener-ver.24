'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const pad = n => String(n).padStart(2, '0');
const uid = () => crypto.randomBytes(5).toString('hex');
const token = (n = 16) => crypto.randomBytes(n).toString('base64url');
const hhmm = d => pad(d.getHours()) + ':' + pad(d.getMinutes());

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return fallback; }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
function debounce(fn, ms) {
  let t;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.flush = (...a) => { clearTimeout(t); fn(...a); };
  return d;
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}
const stamp = () => { const d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
const log = (...a) => console.log(stamp(), ...a);
const warn = (...a) => console.warn(stamp(), '!', ...a);

module.exports = { clamp, pad, uid, token, hhmm, readJson, writeJson, debounce, safeEqual, log, warn };
