'use strict';

/* Renders the QR code embedded in card/mohammed.html.
 *
 * The QR is an INLINE SVG generated from the card's own data (#card-data) via the
 * page's own vCard builder (#card-core), so there is no image file or third-party
 * service to 404, expire or drift out of sync. Run after changing the card data:
 *     npm run build:qr   (from card/)
 * The tests decode the embedded SVG and compare it to the payload, so a stale QR fails CI. */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const QRCode = require('qrcode');

const CARD_FILE = path.join(__dirname, '..', 'mohammed.html');
const QUIET = 4;          // modules of quiet zone required by ISO/IEC 18004
const EC_LEVEL = 'M';     // ~15% damage tolerance; good balance of density and robustness
const START = '<!--QR-SVG:START-->';
const END = '<!--QR-SVG:END-->';

function readCard(html) {
  const dataMatch = html.match(/<script type="application\/json" id="card-data">([\s\S]*?)<\/script>/);
  const coreMatch = html.match(/<script id="card-core">([\s\S]*?)<\/script>/);
  if (!dataMatch || !coreMatch) throw new Error('card-data / card-core blocks not found in mohammed.html');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(coreMatch[1], sandbox);
  return { data: JSON.parse(dataMatch[1]), core: sandbox.CardCore };
}

function qrPayload(html) {
  const { data, core } = readCard(html);
  return core.vcard(data, { compact: true });
}

function buildSvg(payload) {
  const qr = QRCode.create(payload, { errorCorrectionLevel: EC_LEVEL });
  const size = qr.modules.size;
  const total = size + QUIET * 2;
  let d = '';
  for (let r = 0; r < size; r += 1) {
    let c = 0;
    while (c < size) {
      if (!qr.modules.get(r, c)) { c += 1; continue; }
      let run = 1;
      while (c + run < size && qr.modules.get(r, c + run)) run += 1;
      d += `M${c + QUIET} ${r + QUIET}h${run}v1h-${run}z`;
      c += run;
    }
  }
  return `<svg class="qr-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" role="img" aria-labelledby="qr-title" shape-rendering="crispEdges" data-qr-version="${qr.version}" data-qr-ec="${EC_LEVEL}"><rect width="${total}" height="${total}" fill="#fff"/><path fill="#0b1214" d="${d}"/></svg>`;
}

function embed(html) {
  const a = html.indexOf(START);
  const b = html.indexOf(END);
  if (a < 0 || b < 0 || b < a) throw new Error('QR markers not found in mohammed.html');
  return html.slice(0, a + START.length) + buildSvg(qrPayload(html)) + html.slice(b);
}

if (require.main === module) {
  const html = fs.readFileSync(CARD_FILE, 'utf8');
  const next = embed(html);
  if (next !== html) { fs.writeFileSync(CARD_FILE, next); console.log('QR updated in card/mohammed.html'); }
  else console.log('QR already up to date');
}

module.exports = { readCard, qrPayload, buildSvg, embed, START, END, QUIET, EC_LEVEL };
