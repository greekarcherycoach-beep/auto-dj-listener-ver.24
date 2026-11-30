'use strict';
const crypto = require('crypto');
const { readJson, writeJson, uid, clamp } = require('./util');

class Invites {
  constructor({ file, log }) {
    this.file = file; this.log = log;
    this.list = (readJson(file, []) || []).filter(i => i && i.token && i.id);
    this._t = null; this._reindex();
  }
  _reindex() { this.map = new Map(this.list.map(i => [i.token, i])); }
  save() { clearTimeout(this._t); this._t = setTimeout(() => this.flush(), 500); }
  flush() { clearTimeout(this._t); try { writeJson(this.file, this.list); } catch (e) { this.log.warn('Δεν αποθηκεύτηκαν οι προσκλήσεις:', e.message); } }
  create({ name, days, maxConcurrent }) {
    const d = Number(days);
    const inv = {
      id: uid(), token: crypto.randomBytes(24).toString('base64url'),
      name: String(name || 'Φίλος').trim().slice(0, 60) || 'Φίλος',
      created: Date.now(), expires: d > 0 ? Date.now() + clamp(d, 0.01, 3650) * 86400000 : 0,
      maxConcurrent: clamp(Math.round(+maxConcurrent) || 2, 1, 20),
      revoked: false, lastSeen: 0, connects: 0, seconds: 0
    };
    this.list.push(inv); this._reindex(); this.save(); return inv;
  }
  byToken(t) { return this.map.get(t) || null; }
  byId(id) { return this.list.find(i => i.id === id) || null; }
  status(inv, now = Date.now()) {
    if (inv.revoked) return 'revoked';
    if (inv.expires && now > inv.expires) return 'expired';
    return 'ok';
  }
  update(id, patch) {
    const inv = this.byId(id); if (!inv) return null;
    if ('name' in patch) inv.name = String(patch.name || '').trim().slice(0, 60) || inv.name;
    if ('maxConcurrent' in patch) inv.maxConcurrent = clamp(Math.round(+patch.maxConcurrent) || 1, 1, 20);
    if ('revoked' in patch) inv.revoked = !!patch.revoked;
    if ('days' in patch) { const d = Number(patch.days); inv.expires = d > 0 ? Date.now() + clamp(d, 0.01, 3650) * 86400000 : 0; }
    this.save(); return inv;
  }
  renew(id) { return this.byId(id); }
  remove(id) { const n = this.list.length; this.list = this.list.filter(i => i.id !== id); this._reindex(); this.save(); return this.list.length < n; }
}
module.exports = { Invites };
