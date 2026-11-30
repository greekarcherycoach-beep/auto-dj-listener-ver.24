'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const pad = n => String(n).padStart(2, '0');
const uid = () => crypto.randomBytes(5).toString('hex');
const hhmm = d => pad(d.getHours()) + ':' + pad(d.getMinutes());

function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function expandHome(p) {
  if (typeof p !== 'string') return '';
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(1));
  return p;
}
function makeLogger() {
  const stamp = () => { const d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
  return {
    info: (...a) => console.log(stamp(), ...a),
    warn: (...a) => console.warn(stamp(), '[προσοχή]', ...a),
    error: (...a) => console.error(stamp(), '[σφάλμα]', ...a)
  };
}
module.exports = { clamp, pad, uid, hhmm, readJson, writeJson, expandHome, makeLogger };
