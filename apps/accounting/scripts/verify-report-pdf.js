'use strict';

/* Regression check for the report PDF engine (lib/reportPdf.js) across dependency upgrades of jsPDF and
   jspdf-autotable. It renders three fixed, synthetic reports through the real exportReportPdf() and reads the produced
   PDF back: page count, every text run with its position, font, size and colour, every image placement, and the
   number of rectangles and lines on each page. Nothing here is real data; every name and figure is made up.

     node scripts/verify-report-pdf.js                      render and run the built-in checks
     node scripts/verify-report-pdf.js --write  before.json  also save what was read from the PDFs
     node scripts/verify-report-pdf.js --compare before.json also compare against a saved reading, exit 1 on a difference
     --app ../crm     check another app's lib/reportPdf.js (its own node_modules are used)
     --keep <dir>     keep the PDFs for a look by eye

   To check an upgrade: run --write on the old versions, install the new ones, run --compare.

   What this does not cover. reportPdf.js is browser code. Here it runs in Node (22.15 or newer), against the same
   browser builds of jsPDF and the autotable plugin that the Next.js bundle uses, with the clock fixed and the few
   browser objects it needs replaced: fetch() reads public/, saveAs() hands the document to this script, and <canvas>
   returns a PNG of the size the code asked for, with made-up pixels. So the Arabic glyph shapes the browser's canvas
   draws are not checked (that step does not involve jsPDF); what jsPDF and autotable do with those images, and with
   all text, is. It does not replace opening one exported report in a real browser after an upgrade. */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const args = process.argv.slice(2);
const arg = name => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
const APP_DIR = path.resolve(__dirname, '..', arg('--app') || '.');
const PUBLIC_DIR = path.join(APP_DIR, 'public');

/* ── Fixed clock: the header prints the generation date. ── */
const FIXED_NOW = Date.UTC(2026, 0, 15, 9, 0, 0);
const RealDate = Date;
global.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(FIXED_NOW); }
  static now() { return FIXED_NOW; }
};

/* ── Module resolution like the browser bundle: the "browser"/"module" build of jsPDF and of the autotable plugin, one
   shared instance of each, whether they are imported or required. Node would otherwise pick jsPDF's Node build, whose
   default export is not the constructor reportPdf.js expects. ── */
const CONDITIONS = ['browser', 'import', 'module', 'default'];
function browserEntry(name) {
  const dir = path.join(APP_DIR, 'node_modules', name);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  /* First matching condition in the package's own order, as a bundler resolves an "exports" map. */
  const pick = (value, esm) => {
    if (typeof value === 'string') return { rel: value, esm };
    for (const [key, next] of Object.entries(value || {})) {
      if (!CONDITIONS.includes(key)) continue;
      const hit = pick(next, esm || key === 'import' || key === 'module');
      if (hit) return hit;
    }
    return null;
  };
  const hit = pick(pkg.exports && (pkg.exports['.'] || pkg.exports), false) || { rel: pkg.browser || pkg.module || pkg.main, esm: false };
  const isModuleBuild = !!pkg.module && path.normalize(hit.rel) === path.normalize(pkg.module);
  return { file: path.join(dir, hit.rel), esm: hit.esm || isModuleBuild || /\.mjs$/.test(hit.rel) };
}
const REPORT_LIB = pathToFileURL(path.join(APP_DIR, 'lib', 'reportPdf.js')).href;
require('node:module').registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'jspdf' || specifier === 'jspdf-autotable') {
      const { file, esm } = browserEntry(specifier);
      return { url: pathToFileURL(file).href, format: esm ? 'module' : 'commonjs', shortCircuit: true };
    }
    if (specifier === REPORT_LIB) return { url: REPORT_LIB, format: 'module', shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

/* ── Browser stand-ins ── */
function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body) >>> 0, body.length + 4);
  return out;
}
/* A valid RGBA PNG of the given size. Pixels depend only on the seed, so two different strings give two different
   images and the same string always gives the same one. */
function fakePng(width, height, seed) {
  const hash = crypto.createHash('sha256').update(String(seed)).digest();
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x += 1) {
    const b = hash[x % 32];
    if (b & 1) { row[1 + x * 4] = b; row[2 + x * 4] = hash[(x + 7) % 32]; row[3 + x * 4] = hash[(x + 13) % 32]; row[4 + x * 4] = 255; }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}
function fakeCanvas() {
  const canvas = { width: 300, height: 150, seed: '' };
  const ctx = {
    font: '10px sans-serif', direction: 'ltr', textAlign: 'left', textBaseline: 'alphabetic', fillStyle: '#000',
    measureText(text) {
      const px = Number((/([\d.]+)px/.exec(this.font) || [0, 10])[1]);
      const width = Array.from(String(text)).length * px * 0.5;
      return { width, actualBoundingBoxLeft: 0, actualBoundingBoxRight: width, actualBoundingBoxAscent: px * 0.8, actualBoundingBoxDescent: px * 0.2 };
    },
    fillText(text) { canvas.seed = `${this.font}|${this.fillStyle}|${text}`; },
    drawImage() { canvas.seed = 'logo'; },
  };
  canvas.getContext = () => ctx;
  canvas.toDataURL = () => 'data:image/png;base64,' + fakePng(canvas.width, canvas.height, canvas.seed).toString('base64');
  return canvas;
}
global.window = globalThis;
global.document = { createElement: () => fakeCanvas() };
/* jsPDF's browser build hands the finished document to saveAs(); this is where the check picks it up. */
let saved = null;
global.saveAs = (blob) => { saved = blob; };
global.Image = class {
  set src(value) {
    const png = Buffer.from(String(value).split(',')[1] || '', 'base64');
    this.width = png.readUInt32BE(16); this.height = png.readUInt32BE(20);
    setImmediate(() => { if (this.onload) this.onload(); });
  }
};
global.fetch = async (url) => {
  if (!String(url).startsWith('/')) throw new Error('unexpected network request in a PDF check: ' + url);
  const file = path.join(PUBLIC_DIR, String(url));
  if (!fs.existsSync(file)) return { ok: false, arrayBuffer: async () => new ArrayBuffer(0) };
  const buf = fs.readFileSync(file);
  return { ok: true, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
};

/* ── Synthetic fixtures ── */
const money = n => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' SAR';
const pad = (n, w) => String(n).padStart(w, '0');
const day = i => `2026-${pad(1 + (i % 6), 2)}-${pad(1 + (i * 7) % 28, 2)}`;
const LONG_NOTE = 'Synthetic description that is long enough to wrap onto more than one line inside its table cell';

function englishRows(count) {
  return Array.from({ length: count }, (_, i) => {
    const total = 1000 + ((i * 7919) % 90000) + ((i * 37) % 100) / 100;
    const paid = i % 4 === 0 ? 0 : Math.round(total * ((i % 5) / 5) * 100) / 100;
    return {
      ref: `SYN-${pad(i + 1, 4)}`, date: day(i),
      customer: i % 15 === 7 ? `عميل تجريبي ${i + 1}` : `Synthetic Customer ${pad(i + 1, 3)} Trading Est.`,
      note: i % 9 === 3 ? null : (i % 4 === 1 ? `${LONG_NOTE} (${i + 1})` : `Fixture line ${i + 1}`),
      total: money(total), paid: money(paid), balance: money(Math.round((total - paid) * 100) / 100),
    };
  });
}
function arabicRows(count) {
  const kinds = ['فاتورة مبيعات', 'إشعار دائن', 'سند قبض', 'فاتورة مشتريات'];
  return Array.from({ length: count }, (_, i) => ({
    ref: `SYN-AR-${pad(i + 1, 4)}`, date: day(i), kind: kinds[i % kinds.length],
    party: i % 6 === 2 ? `Synthetic Party ${i + 1}` : `عميل تجريبي رقم ${i + 1} للتجارة`,
    amount: money(500 + ((i * 6151) % 40000) + ((i * 11) % 100) / 100), status: i % 3 === 0 ? 'مدفوعة' : 'مستحقة',
  }));
}
function wideRows(count) {
  return Array.from({ length: count }, (_, i) => ({
    ref: `SYN-W-${pad(i + 1, 4)}`, date: day(i), branch: `Branch ${1 + (i % 3)}`, account: `${1100 + (i % 40)}`, name: `Synthetic account ${1100 + (i % 40)}`,
    memo: i % 5 === 0 ? LONG_NOTE : `Memo ${i + 1}`, debit: money((i * 331) % 5000), credit: money((i * 173) % 5000), balance: money((i * 911) % 9000), user: `tester${1 + (i % 4)}`,
  }));
}
const FIXTURES = [
  {
    name: 'english-long', minPages: 2, rowKey: 'ref',
    options: {
      title: 'Sales Invoices Register', lang: 'en', period: '2026-01-01 → 2026-06-30', source: 'Synthetic fixture, not real data',
      summary: [['Documents', '180'], ['Total', money(8123456.78)], ['Paid', money(5000000)], ['Balance', money(3123456.78)], ['Branches', '3'], ['Currency', 'SAR']],
      totals: [['Total', money(8123456.78)], ['Paid', money(5000000)], ['Balance', money(3123456.78)]],
      columns: [{ key: 'ref', header: 'Reference' }, { key: 'date', header: 'Date' }, { key: 'customer', header: 'Customer' }, { key: 'note', header: 'Description' },
        { key: 'total', header: 'Total' }, { key: 'paid', header: 'Paid' }, { key: 'balance', header: 'Balance' }],
      rows: englishRows(180),
    },
  },
  {
    name: 'arabic', minPages: 2, rowKey: 'ref',
    options: {
      title: 'تقرير المستندات التجريبي', lang: 'ar', period: 'This Year', source: 'Synthetic fixture, not real data',
      summary: [['عدد المستندات', '70'], ['الإجمالي', money(1234567.89)]],
      totals: [['الإجمالي', money(1234567.89)]],
      columns: [{ key: 'ref', header: 'المرجع' }, { key: 'date', header: 'التاريخ' }, { key: 'kind', header: 'النوع' }, { key: 'party', header: 'الطرف' },
        { key: 'amount', header: 'المبلغ' }, { key: 'status', header: 'الحالة' }],
      rows: arabicRows(70),
    },
  },
  {
    name: 'landscape-wide', minPages: 2, rowKey: 'ref',
    options: {
      title: 'Daily Move', lang: 'en', orientation: 'landscape', period: '2026-03-01 → 2026-03-31',
      columns: [{ key: 'ref', header: 'Reference' }, { key: 'date', header: 'Date' }, { key: 'branch', header: 'Branch' }, { key: 'account', header: 'Account' }, { key: 'name', header: 'Account name' },
        { key: 'memo', header: 'Memo' }, { key: 'debit', header: 'Debit' }, { key: 'credit', header: 'Credit' }, { key: 'balance', header: 'Balance' }, { key: 'user', header: 'User' }],
      rows: wideRows(90),
    },
  },
];

/* ── Reading a jsPDF document back ── */
function readPdf(buf) {
  const s = buf.toString('latin1');
  const xrefAt = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(s)[1]);
  const head = /xref\s+0 (\d+)\s+/.exec(s.slice(xrefAt, xrefAt + 40));
  const offsets = [];
  for (let i = 0, at = xrefAt + head[0].length; i < Number(head[1]); i += 1, at += 20) {
    const line = s.slice(at, at + 20);
    if (line[17] === 'n') offsets.push(Number(line.slice(0, 10)));
  }
  offsets.sort((a, b) => a - b);
  const objects = new Map();
  offsets.forEach((start, i) => {
    const text = s.slice(start, i + 1 < offsets.length ? offsets[i + 1] : xrefAt);
    objects.set(Number(/^(\d+) 0 obj/.exec(text)[1]), { start, text });
  });
  const stream = (id) => {
    const obj = objects.get(id);
    const at = obj.text.indexOf('stream');
    const dict = obj.text.slice(0, at);
    const from = obj.start + at + (obj.text[at + 6] === '\r' ? 8 : 7);
    const raw = buf.subarray(from, from + Number(/\/Length (\d+)/.exec(dict)[1]));
    return /FlateDecode/.test(dict) ? zlib.inflateSync(raw) : raw;
  };
  const ref = (text, key) => { const m = new RegExp(`/${key} (\\d+) 0 R`).exec(text); return m ? Number(m[1]) : null; };
  const dictOf = (text, key) => {
    const direct = new RegExp(`/${key}\\s*<<([\\s\\S]*?)>>`).exec(text);
    if (direct) return direct[1];
    const id = ref(text, key);
    return id ? objects.get(id).text : '';
  };
  const pagesObj = [...objects.values()].find(o => /\/Type \/Pages\b/.test(o.text));
  const kids = [.../\/Kids\s*\[([^\]]*)\]/.exec(pagesObj.text)[1].matchAll(/(\d+) 0 R/g)].map(m => Number(m[1]));
  const fontCache = new Map();
  const font = (id) => {
    if (fontCache.has(id)) return fontCache.get(id);
    const text = objects.get(id).text;
    const info = { base: (/\/BaseFont \/([^\s/]+)/.exec(text) || [0, '?'])[1], map: null };
    const cmapId = ref(text, 'ToUnicode');
    if (cmapId) {
      info.map = new Map();
      const cmap = stream(cmapId).toString('latin1');
      const u = hex => String.fromCodePoint(...(hex.match(/.{4}/g) || []).map(h => parseInt(h, 16)));
      for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) info.map.set(parseInt(m[1], 16), u(m[2]));
      for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
        for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(\[[^\]]*\]|<[0-9a-fA-F]+>)/g)) {
          const lo = parseInt(m[1], 16); const hi = parseInt(m[2], 16);
          if (m[3][0] === '[') [...m[3].matchAll(/<([0-9a-fA-F]+)>/g)].forEach((x, k) => info.map.set(lo + k, u(x[1])));
          else for (let c = lo; c <= hi; c += 1) info.map.set(c, String.fromCodePoint(parseInt(m[3].slice(1, -1), 16) + c - lo));
        }
      }
    }
    fontCache.set(id, info);
    return info;
  };
  return kids.map((pageId) => {
    const page = objects.get(pageId).text;
    const resources = dictOf(page, 'Resources') || page;
    const fonts = Object.fromEntries([...dictOf(resources, 'Font').matchAll(/\/(\w+) (\d+) 0 R/g)].map(m => [m[1], font(Number(m[2]))]));
    const images = Object.fromEntries([...dictOf(resources, 'XObject').matchAll(/\/(\w+) (\d+) 0 R/g)].map((m) => {
      const head = objects.get(Number(m[2])).text.slice(0, 400);
      return [m[1], [Number((/\/Width (\d+)/.exec(head) || [0, 0])[1]), Number((/\/Height (\d+)/.exec(head) || [0, 0])[1])]];
    }));
    const box = /\/MediaBox\s*\[([^\]]+)\]/.exec(page)[1].trim().split(/\s+/).map(Number);
    return { size: [box[2], box[3]], ...readContent(stream(ref(page, 'Contents')).toString('latin1'), fonts, images) };
  });
}

const cp1252 = new TextDecoder('windows-1252');
const r2 = n => Math.round(n * 100) / 100;
function readContent(s, fonts, images) {
  const out = { text: [], images: [], rects: 0, lines: 0 };
  const stack = [];
  let fontName = ''; let size = 0; let leading = 0; let x = 0; let y = 0; let fill = ''; let cm = [1, 0, 0, 1, 0, 0];
  const show = (parts) => {
    const info = fonts[fontName] || { base: fontName, map: null };
    const str = parts.map((p) => {
      if (p.t === 'hex' && info.map) return (p.v.match(/.{4}/g) || []).map(h => info.map.get(parseInt(h, 16)) ?? '�').join('');
      const bytes = p.t === 'hex' ? Buffer.from(p.v, 'hex') : Buffer.from(p.v, 'latin1');
      return cp1252.decode(bytes);
    }).join('');
    out.text.push([r2(x), r2(y), info.base, size, fill, str]);
  };
  let i = 0; const n = s.length;
  while (i < n) {
    const c = s[i];
    if (c === ' ' || c === '\n' || c === '\r' || c === '\t') { i += 1; continue; }
    if (c === '(') {
      let depth = 1; let v = ''; i += 1;
      while (i < n && depth) {
        const d = s[i];
        if (d === '\\') {
          const e = s[i + 1]; const esc = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
          if (e in esc) { v += esc[e]; i += 2; } else if (e >= '0' && e <= '7') { let o = ''; i += 1; while (o.length < 3 && s[i] >= '0' && s[i] <= '7') { o += s[i]; i += 1; } v += String.fromCharCode(parseInt(o, 8)); } else { v += e; i += 2; }
        } else if (d === '(') { depth += 1; v += d; i += 1; } else if (d === ')') { depth -= 1; if (depth) v += d; i += 1; } else { v += d; i += 1; }
      }
      stack.push({ t: 'str', v }); continue;
    }
    if (c === '<' && s[i + 1] !== '<') { const j = s.indexOf('>', i); stack.push({ t: 'hex', v: s.slice(i + 1, j).replace(/\s/g, '') }); i = j + 1; continue; }
    if (c === '[') { stack.push({ t: '[' }); i += 1; continue; }
    if (c === ']') { const from = stack.map(e => e.t).lastIndexOf('['); const items = stack.splice(from).slice(1); stack.push({ t: 'arr', v: items }); i += 1; continue; }
    let j = i; while (j < n && !/[\s()<>[\]]/.test(s[j])) j += 1;
    if (j === i) j = i + 1;
    const word = s.slice(i, j); i = j;
    if (/^[-+]?(\d+\.?\d*|\.\d+)$/.test(word)) { stack.push({ t: 'num', v: Number(word) }); continue; }
    if (word[0] === '/') { stack.push({ t: 'name', v: word.slice(1) }); continue; }
    const nums = stack.filter(e => e.t === 'num').map(e => e.v);
    const last = stack[stack.length - 1];
    if (word === 'BT') { x = 0; y = 0; }
    else if (word === 'Tf') { fontName = stack[stack.length - 2].v; size = last.v; }
    else if (word === 'TL') leading = last.v;
    else if (word === 'Td' || word === 'TD') { x += nums[0]; y += nums[1]; }
    else if (word === 'Tm') { x = nums[4]; y = nums[5]; }
    else if (word === 'T*') y -= leading;
    else if (word === 'Tj') show([last]);
    else if (word === "'") { y -= leading; show([last]); }
    else if (word === 'TJ') show(last.v.filter(e => e.t === 'str' || e.t === 'hex'));
    else if (word === 'rg' || word === 'g' || word === 'k') fill = nums.map(r2).join(' ');
    else if (word === 'cm') cm = nums;
    else if (word === 'Do') out.images.push([r2(cm[4]), r2(cm[5]), r2(cm[0]), r2(cm[3]), ...(images[last.v] || [0, 0])]);
    else if (word === 're') out.rects += 1;
    else if (word === 'l') out.lines += 1;
    stack.length = 0;
  }
  return out;
}

/* ── Comparing two readings ── */
const TOLERANCE = 0.05; // points
const near = (a, b) => Math.abs(a - b) <= TOLERANCE;
const byPlace = (a, b) => (b[1] - a[1]) || (a[0] - b[0]) || String(a[5] ?? '').localeCompare(String(b[5] ?? ''));
function compare(before, after) {
  const diffs = [];
  for (const name of Object.keys(before.fixtures)) {
    const a = before.fixtures[name]; const b = after.fixtures[name];
    if (!b) { diffs.push(`${name}: missing`); continue; }
    if (a.length !== b.length) { diffs.push(`${name}: ${a.length} pages before, ${b.length} now`); continue; }
    a.forEach((pa, p) => {
      const pb = b[p]; const where = `${name} page ${p + 1}`;
      if (!near(pa.size[0], pb.size[0]) || !near(pa.size[1], pb.size[1])) diffs.push(`${where}: page size ${pa.size} -> ${pb.size}`);
      if (pa.rects !== pb.rects || pa.lines !== pb.lines) diffs.push(`${where}: rectangles ${pa.rects} -> ${pb.rects}, lines ${pa.lines} -> ${pb.lines}`);
      if (pa.text.length !== pb.text.length) diffs.push(`${where}: ${pa.text.length} text runs before, ${pb.text.length} now`);
      else {
        const ta = [...pa.text].sort(byPlace); const tb = [...pb.text].sort(byPlace);
        ta.forEach((t, k) => {
          const u = tb[k];
          if (t[5] !== u[5] || t[2] !== u[2] || t[3] !== u[3] || t[4] !== u[4] || !near(t[0], u[0]) || !near(t[1], u[1])) diffs.push(`${where}: text ${JSON.stringify(t)} -> ${JSON.stringify(u)}`);
        });
      }
      if (pa.images.length !== pb.images.length) diffs.push(`${where}: ${pa.images.length} images before, ${pb.images.length} now`);
      else {
        const ia = [...pa.images].sort(byPlace); const ib = [...pb.images].sort(byPlace);
        ia.forEach((t, k) => { if (!t.every((v, q) => (q < 4 ? near(v, ib[k][q]) : v === ib[k][q]))) diffs.push(`${where}: image ${JSON.stringify(t)} -> ${JSON.stringify(ib[k])}`); });
      }
    });
  }
  return diffs;
}

/* ── Checks that hold on any version ── */
function selfCheck(fixture, pages) {
  const problems = [];
  const all = pages.flatMap(p => p.text.map(t => t[5]));
  if (pages.length < fixture.minPages) problems.push(`expected at least ${fixture.minPages} pages, got ${pages.length}`);
  pages.forEach((p, i) => { if (!p.text.some(t => t[5] === `Page ${i + 1} of ${pages.length}`)) problems.push(`page ${i + 1} has no "Page ${i + 1} of ${pages.length}"`); });
  for (const row of fixture.options.rows) {
    const hits = all.filter(t => t === row[fixture.rowKey]).length;
    if (hits !== 1) problems.push(`row ${row[fixture.rowKey]} appears ${hits} times`);
  }
  const arabic = /[؀-ۿ]/;
  const arabicCells = fixture.options.rows.reduce((sum, row) => sum + fixture.options.columns.filter(c => arabic.test(String(row[c.key] ?? ''))).length, 0);
  const placed = pages.reduce((sum, p) => sum + p.images.length, 0);
  if (placed < arabicCells) problems.push(`${arabicCells} Arabic cells but only ${placed} images placed`);
  return problems;
}

(async () => {
  const lib = path.join(APP_DIR, 'lib', 'reportPdf.js');
  const version = name => JSON.parse(fs.readFileSync(path.join(APP_DIR, 'node_modules', name, 'package.json'), 'utf8')).version;
  const { exportReportPdf } = await import(REPORT_LIB);
  const keep = arg('--keep') ? path.resolve(arg('--keep')) : null;
  if (keep) fs.mkdirSync(keep, { recursive: true });
  const reading = { jspdf: version('jspdf'), autotable: version('jspdf-autotable'), fixtures: {} };
  let failed = false;
  console.log(`${path.relative(process.cwd(), lib)} with jspdf ${reading.jspdf} (${path.basename(browserEntry('jspdf').file)}), jspdf-autotable ${reading.autotable} (${path.basename(browserEntry('jspdf-autotable').file)})`);
  for (const fixture of FIXTURES) {
    saved = null;
    await exportReportPdf({ ...fixture.options, fileName: fixture.name + '.pdf' });
    if (!saved) throw new Error(fixture.name + ': exportReportPdf() did not save a document');
    const bytes = Buffer.from(await saved.arrayBuffer());
    if (keep) fs.writeFileSync(path.join(keep, `${fixture.name}-jspdf-${reading.jspdf}.pdf`), bytes);
    const pages = readPdf(bytes);
    reading.fixtures[fixture.name] = pages;
    const problems = selfCheck(fixture, pages);
    const count = key => pages.reduce((sum, p) => sum + (Array.isArray(p[key]) ? p[key].length : p[key]), 0);
    console.log(`${problems.length ? 'FAIL' : 'ok  '} ${fixture.name}: ${pages.length} pages, ${count('text')} text runs, ${count('images')} images, ${count('rects')} rectangles, ${bytes.length} bytes`);
    for (const problem of problems) { failed = true; console.log('     ' + problem); }
  }
  if (arg('--write')) { fs.writeFileSync(path.resolve(arg('--write')), JSON.stringify(reading)); console.log('reading saved to ' + arg('--write')); }
  if (arg('--compare')) {
    const before = JSON.parse(fs.readFileSync(path.resolve(arg('--compare')), 'utf8'));
    const diffs = compare(before, reading);
    console.log(`compared with jspdf ${before.jspdf}, jspdf-autotable ${before.autotable}: ${diffs.length ? diffs.length + ' differences' : 'no differences (page count, text, positions, fonts, colours, images, rectangles, lines)'}`);
    for (const diff of diffs.slice(0, 40)) console.log('  ' + diff);
    if (diffs.length > 40) console.log(`  ... and ${diffs.length - 40} more`);
    if (diffs.length) failed = true;
  }
  process.exit(failed ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
