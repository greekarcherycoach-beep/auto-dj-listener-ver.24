'use strict';
/* Τονικότητα (key) για harmonic mixing.
   Εσωτερικά κρατάμε πάντα Camelot ("8A" = Am, "8B" = C major). Διαβάζουμε Camelot, Open Key (1d/1m) και μουσικά ονόματα (Am, F#m, Db, C minor). */

const MAJOR_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const MINOR_NAMES = ['Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'];
const BASE_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

// Αριθμός Camelot από την τονική (pitch class της μείζονας· για ελάσσονα χρησιμοποιείται η σχετική μείζονα)
const numFromMajorPc = pc => ((((pc * 7) % 12) + 7) % 12) + 1;
const majorPcFromNum = n => (((n - 8 + 12) % 12) * 7) % 12;

function parseKey(input) {
  if (input == null) return null;
  let s = String(input).trim().replace(/\u0000/g, '');
  if (!s || s.length > 24) return null;
  // Camelot: 8A, 08A, 12b
  let m = /^(1[0-2]|0?[1-9])\s*([AaBb])$/.exec(s);
  if (m) return (+m[1]) + m[2].toUpperCase();
  // Open Key: 1d (C major), 1m (A minor)
  m = /^(1[0-2]|0?[1-9])\s*([dDmM])$/.exec(s);
  if (m) {
    const n = ((+m[1] + 6) % 12) + 1;
    return n + (m[2].toLowerCase() === 'd' ? 'B' : 'A');
  }
  // Μουσικά ονόματα
  s = s.replace(/♯/g, '#').replace(/♭/g, 'b');
  m = /^([A-Ga-g])\s*([#b]?)\s*(.*)$/.exec(s);
  if (!m) return null;
  const note = m[1].toUpperCase(), acc = m[2];
  const q = m[3].toLowerCase().replace(/[\s._-]/g, '');
  let minor;
  if (q === '' || q === 'maj' || q === 'major' || q === 'dur' || q === 'ionian') minor = false;
  else if (q === 'm' || q === 'min' || q === 'minor' || q === 'moll' || q === 'aeolian') minor = true;
  else return null;
  // Μικρό γράμμα χωρίς ποιότητα (π.χ. "a") είναι ασαφές: το δεχόμαστε μόνο αν υπάρχει ποιότητα
  if (m[1] === m[1].toLowerCase() && q === '' ) return null;
  let pc = (BASE_PC[note] + (acc === '#' ? 1 : acc === 'b' ? -1 : 0) + 12) % 12;
  const majorPc = minor ? (pc + 3) % 12 : pc;
  return numFromMajorPc(majorPc) + (minor ? 'A' : 'B');
}

const split = c => ({ n: parseInt(c, 10), minor: /A$/.test(c) });
function musicalName(c) {
  const { n, minor } = split(c);
  const majorPc = majorPcFromNum(n);
  return minor ? MINOR_NAMES[(majorPc + 9) % 12] : MAJOR_NAMES[majorPc];
}
function openKey(c) {
  const { n, minor } = split(c);
  return (((n + 4) % 12) + 1) + (minor ? 'm' : 'd');
}
// mode: camelot | openkey | musical | both (Camelot · μουσικό όνομα)
function formatKey(c, mode) {
  if (!c) return '';
  if (mode === 'openkey') return openKey(c);
  if (mode === 'musical') return musicalName(c);
  if (mode === 'both') return c + ' · ' + musicalName(c);
  return c;
}
// Βαθμός συμβατότητας για μίξη: 1 = ίδιο ή γειτονικό στον τροχό (±1) ή σχετικό μείζον/ελάσσον, 0.5 = ενεργειακό άλμα (±2 ίδιο γράμμα), 0 = ασύμβατο
function compat(a, b) {
  if (!a || !b) return null;
  if (a === b) return 1;
  const x = split(a), y = split(b);
  const d = Math.min((x.n - y.n + 12) % 12, (y.n - x.n + 12) % 12);
  if (x.minor === y.minor) return d === 1 ? 1 : d === 2 ? 0.5 : 0;
  return d === 0 ? 1 : 0;
}
// Χρώμα για μικρό chip (όπως στους τροχούς Camelot): ένα απόχρωση ανά αριθμό
const keyHue = c => c ? (((split(c).n - 1) * 30) + 20) % 360 : 0;
const ALL_KEYS = [];
for (let n = 1; n <= 12; n++) { ALL_KEYS.push(n + 'A'); ALL_KEYS.push(n + 'B'); }

module.exports = { parseKey, formatKey, musicalName, openKey, compat, keyHue, ALL_KEYS };
