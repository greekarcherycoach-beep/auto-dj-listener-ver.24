'use strict';
/* Ενημερώνει περιοδικά την IP του ονόματος DuckDNS, ώστε να δείχνει πάντα στο σπίτι σου. */
const https = require('https');

class DuckDNS {
  constructor(log) { this.log = log; this.timer = null; this.status = { state: 'off', at: 0, msg: '' }; }
  configure(cfg) {
    clearInterval(this.timer); this.timer = null;
    const token = process.env.DUCKDNS_TOKEN || cfg.token;
    if (!cfg.enabled || !cfg.domain || !token) { this.status = { state: 'off', at: 0, msg: cfg.enabled ? 'Λείπει όνομα ή token.' : '' }; return; }
    this.cfg = { domain: String(cfg.domain).replace(/\.duckdns\.org$/i, '').trim(), token };
    this.update();
    const min = Math.max(1, +cfg.intervalMin || 5);
    this.timer = setInterval(() => this.update(), min * 60000);
  }
  update() {
    const { domain, token } = this.cfg;
    const path = '/update?domains=' + encodeURIComponent(domain) + '&token=' + encodeURIComponent(token) + '&ip=';
    const req = https.get({ host: 'www.duckdns.org', path, timeout: 15000 }, res => {
      let body = ''; res.on('data', d => { if (body.length < 200) body += d; });
      res.on('end', () => {
        const ok = /^OK/.test(body.trim());
        this.status = { state: ok ? 'ok' : 'error', at: Date.now(), msg: ok ? 'Η IP ενημερώθηκε.' : 'Το DuckDNS απάντησε KO. Έλεγξε όνομα και token.' };
        if (!ok) this.log.warn('DuckDNS:', this.status.msg);
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', e => { this.status = { state: 'error', at: Date.now(), msg: 'Αποτυχία σύνδεσης: ' + e.message }; this.log.warn('DuckDNS:', e.message); });
  }
  stop() { clearInterval(this.timer); this.timer = null; }
}
module.exports = { DuckDNS };
