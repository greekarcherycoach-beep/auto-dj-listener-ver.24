'use strict';
// Τυπώνει τη θύρα της σελίδας διαχείρισης (από το config.json, αλλιώς 8081). Το χρησιμοποιεί το start.bat.
try {
  const c = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', process.env.AUTODJ_CONFIG || 'config.json'), 'utf8'));
  console.log((c.admin && c.admin.port) || 8081);
} catch (e) { console.log(8081); }
