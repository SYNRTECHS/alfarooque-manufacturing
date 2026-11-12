'use strict';

/* Checks for card/mohammed.html. Run from card/:  npm test
 * These exercise the real shipped file: the inline QR is decoded back to its payload,
 * the vCard is validated, and every action link / asset reference / translation key is
 * compared with the card data. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const jsQR = require('jsqr');
const { readCard, qrPayload, embed, QUIET } = require('../tools/build-qr');

const CARD_DIR = path.join(__dirname, '..');
const REPO_ROOT = path.join(CARD_DIR, '..');
const HTML = fs.readFileSync(path.join(CARD_DIR, 'mohammed.html'), 'utf8');
const { data, core } = readCard(HTML);

function embeddedSvg() {
  const m = HTML.match(/<!--QR-SVG:START-->([\s\S]*?)<!--QR-SVG:END-->/);
  assert.ok(m && m[1].includes('<svg'), 'QR svg is embedded between the markers');
  return m[1];
}
function renderSvgToRgba(svg, scale) {
  const vb = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  assert.ok(vb, 'svg has a viewBox');
  const n = Number(vb[1]);
  const px = n * scale;
  const rgba = new Uint8ClampedArray(px * px * 4).fill(255);
  const rects = [...svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)];
  for (const [, x, y, w] of rects) {
    for (let yy = Number(y) * scale; yy < (Number(y) + 1) * scale; yy += 1) {
      for (let xx = Number(x) * scale; xx < (Number(x) + Number(w)) * scale; xx += 1) {
        const i = (yy * px + xx) * 4;
        rgba[i] = 11; rgba[i + 1] = 18; rgba[i + 2] = 20; rgba[i + 3] = 255;
      }
    }
  }
  return { rgba, px, modules: n, rects: rects.map(r => [Number(r[1]), Number(r[2]), Number(r[3])]) };
}
const unfold = s => s.replace(/\r\n /g, '');

/* ── QR ── */
test('the shipped QR decodes to the exact contact payload', () => {
  const { rgba, px } = renderSvgToRgba(embeddedSvg(), 8);
  const result = jsQR(rgba, px, px);
  assert.ok(result, 'QR could not be decoded');
  const decoded = result.data.replace(/\r?\n/g, '\n');
  const expected = qrPayload(HTML).replace(/\r\n/g, '\n');
  assert.equal(decoded.trim(), expected.trim());
});

test('the decoded QR is a valid vCard 3.0 with the verified contact details', () => {
  const { rgba, px } = renderSvgToRgba(embeddedSvg(), 8);
  const text = jsQR(rgba, px, px).data;
  assert.match(text, /^BEGIN:VCARD/);
  assert.match(text, /VERSION:3\.0/);
  assert.match(text, /FN:Mohammed Alfarooque/);
  assert.match(text, /N:Alfarooque;Mohammed;;;/);
  assert.match(text, /ORG:Ismail Al Farooque Wooden Industries LLC/);
  assert.match(text, /TITLE:Chief Financial Officer & Board Member/);
  assert.match(text, /TEL;TYPE=CELL:\+966564466661/);
  assert.match(text, /EMAIL;TYPE=WORK:mohammed@alfarooque\.com/);
  assert.match(text, /URL:https:\/\/alfarooque\.com/);
  assert.match(text, /END:VCARD\s*$/);
});

test('the QR is not blank, keeps a 4-module quiet zone and decodes at small sizes', () => {
  const svg = embeddedSvg();
  const { rects, modules } = renderSvgToRgba(svg, 1);
  assert.ok(rects.length > 100, 'QR has real content');
  for (const [x, y, w] of rects) {
    assert.ok(x >= QUIET && y >= QUIET && x + w <= modules - QUIET && y < modules - QUIET, 'no dark module inside the quiet zone');
  }
  assert.match(svg, /data-qr-ec="M"/);
  // ≈ the size a phone shows it at (3 px/module) must still decode
  const small = renderSvgToRgba(svg, 3);
  assert.ok(jsQR(small.rgba, small.px, small.px), 'QR decodes at 3 px per module');
});

test('the embedded QR is up to date with the card data (rerun npm run build:qr if this fails)', () => {
  assert.equal(embed(HTML), HTML);
});

test('no external or file-based QR image is used', () => {
  assert.doesNotMatch(HTML, /qr-vcard\.png/);
  assert.doesNotMatch(HTML, /qrserver|chart\.googleapis|qrcode\.|api\.qr|goqr/i);
  assert.doesNotMatch(HTML, /<img[^>]+id="bc-qr"/);
});

/* ── vCard ── */
test('the downloadable vCard carries address, registrations and LinkedIn, with folded CRLF lines', () => {
  const v = core.vcard(data, { compact: false });
  assert.ok(v.endsWith('\r\n'));
  assert.match(unfold(v), /ADR;TYPE=WORK:;;JNIA4974\\, 3rd Industrial City;Jeddah;;22766;Saudi Arabia/);
  assert.match(unfold(v), /NOTE:Alfarooque Manufacturing · CR 4031098279 · VAT 3120487009/);
  assert.match(unfold(v), /URL;TYPE=LinkedIn:https:\/\/www\.linkedin\.com\/in\/mohammed-alfarooque-954487241\//);
  for (const line of v.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `line longer than 75 octets: ${line}`);
  }
});

test('vCard escaping and folding are safe for commas, semicolons, backslashes and Arabic text', () => {
  assert.equal(core.esc('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
  const arabic = Object.assign({}, data, { legalName: 'شركة الفاروق للتصنيع الخشبية المحدودة - مصنع الأبواب والأثاث والنجارة', title: 'الرئيس التنفيذي للشؤون المالية وعضو مجلس الإدارة' });
  const v = core.vcard(arabic, { compact: false });
  const un = unfold(v);
  assert.ok(un.includes('ORG:' + arabic.legalName));
  assert.ok(un.includes('TITLE:' + arabic.title));
  for (const line of v.split('\r\n')) assert.ok(Buffer.byteLength(line, 'utf8') <= 75);
  assert.ok(!v.includes('�'), 'no characters were split');
});

test('missing or invalid optional fields never produce empty or broken vCard lines', () => {
  const minimal = { firstName: 'Mohammed', lastName: 'Alfarooque', title: 'CFO', legalName: 'Co' };
  const v = core.vcard(minimal, { compact: false });
  assert.doesNotMatch(v, /^(TEL|EMAIL|URL|ADR|NOTE)/m);
  assert.match(v, /^BEGIN:VCARD\r\n/);
  assert.match(v, /END:VCARD\r\n$/);
  const l = core.links(minimal);
  assert.equal(l.call, null); assert.equal(l.whatsapp, null); assert.equal(l.email, null);
  assert.equal(l.website, null); assert.equal(l.location, null); assert.equal(l.linkedin, null);
  assert.match(core.vcard(Object.assign({}, data, { phone: '+966 (56) 446-6661' }), { compact: true }), /TEL;TYPE=CELL:\+966564466661/);
});

/* ── Contact details and actions ── */
test('every action link equals the destination derived from the card data', () => {
  const l = core.links(data);
  const href = id => { const m = HTML.match(new RegExp(`id="${id}"[^>]*?href="([^"]+)"|href="([^"]+)"[^>]*?id="${id}"`)); return m && (m[1] || m[2]); };
  assert.equal(href('act-call'), l.call);
  assert.equal(href('act-wa'), l.whatsapp);
  assert.equal(href('act-mail'), l.email);
  assert.equal(href('act-web'), l.website);
  assert.equal(href('act-map'), l.location);
  assert.equal(href('act-in'), l.linkedin);
  assert.equal(l.card, 'https://mohammed.alfarooque.com');
  assert.equal(l.whatsapp.startsWith('https://wa.me/966564466661?text='), true);
});

test('the verified contact and company details are all present', () => {
  for (const s of ['+966 56 446 6661', 'mohammed@alfarooque.com', 'alfarooque.com', 'JNIA4974, 3rd Industrial City, 22766 Jeddah, KSA',
    'Ismail Al Farooque Wooden Industries LLC', '4031098279', '3120487009', 'Chief Financial Officer &amp; Board Member', 'Est. 1980']) {
    assert.ok(HTML.includes(s), `missing: ${s}`);
  }
  assert.equal(data.phone, '+966564466661');
  assert.equal(data.email, 'mohammed@alfarooque.com');
  assert.equal(data.website, 'https://alfarooque.com');
});

/* ── Language, theme, assets ── */
test('English and Arabic dictionaries have identical keys and cover every data-i18n key used', () => {
  const block = HTML.match(/var I18N = \{([\s\S]*?)\n  \};/)[1];
  const grab = lang => {
    const body = block.match(new RegExp(`\\n    ${lang}: \\{([\\s\\S]*?)\\n    \\}`))[1];
    return [...body.matchAll(/(?:[,{]|\n)\s*(\w+):\s*['"]/g)].map(m => m[1]).sort();
  };
  const en = grab('en'); const ar = grab('ar');
  assert.deepEqual(ar, en);
  const used = [...HTML.matchAll(/data-i18n(?:-aria)?="(\w+)"/g)].map(m => m[1]);
  for (const k of new Set(used)) assert.ok(en.includes(k), `i18n key not defined: ${k}`);
  assert.match(HTML, /root\.setAttribute\('dir', lang === 'ar' \? 'rtl' : 'ltr'\)/);
});

test('light and dark themes define the same design tokens', () => {
  const root = HTML.match(/:root \{([\s\S]*?)\n\}/)[1];
  const light = HTML.match(/html\[data-theme="light"\] \{([\s\S]*?)\n\}/)[1];
  const names = s => [...s.matchAll(/(--[\w-]+):/g)].map(m => m[1]);
  const base = new Set(names(root));
  for (const n of names(light)) assert.ok(base.has(n), `light theme overrides unknown token ${n}`);
  for (const must of ['--bg', '--tx-1', '--tx-2', '--tx-3', '--line', '--surface', '--card-bg']) assert.ok(names(light).includes(must), `light theme must set ${must}`);
});

test('every local image the card references exists both in the root site assets and in card/assets', () => {
  const refs = [...new Set([...HTML.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(m => m[1]))];
  assert.ok(refs.length >= 2);
  for (const r of refs) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, r)), `root site is missing ${r} (production serves the card from the host root)`);
    assert.ok(fs.existsSync(path.join(CARD_DIR, r)), `card/ is missing ${r}`);
  }
  assert.doesNotMatch(HTML, /(?:src|href)="assets\//, 'relative asset paths break when the card is served at a host root or /mohammed');
});

test('the page has viewport-fit, safe-area handling, a reduced-motion rule and no fixed-width overflow', () => {
  assert.match(HTML, /viewport-fit=cover/);
  assert.match(HTML, /env\(safe-area-inset-bottom\)/);
  assert.match(HTML, /prefers-reduced-motion: reduce/);
  assert.match(HTML, /overflow-x: hidden/);
  assert.doesNotMatch(HTML, /wa-fab/, 'the floating button that overlapped content is gone (WhatsApp is a quick action)');
});
