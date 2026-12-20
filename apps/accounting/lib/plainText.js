'use strict';

/* Imported SmartLife notes arrive as stored HTML ("<p>supplier invoice 123</p>", "&lt;p&gt;", "&sol;"). A list, a PDF or an
   Excel cell shows readable text: tags removed, the common entities decoded, white space collapsed. Display only: the
   stored value is never changed. */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', sol: '/', bsol: '\\' };
function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
    const k = e.toLowerCase(); return Object.prototype.hasOwnProperty.call(ENTITIES, k) ? ENTITIES[k] : m;
  });
}
function plainText(value) {
  if (value === null || value === undefined) return value;
  let s = String(value);
  if (!/[<&]/.test(s)) return s;
  for (let i = 0; i < 2; i++) s = decode(s).replace(/<\/?[a-z][^>]*>/gi, ' ');   // twice: "&lt;p&gt;" decodes to a tag
  return s.replace(/\s+/g, ' ').trim();
}
module.exports = { plainText };
