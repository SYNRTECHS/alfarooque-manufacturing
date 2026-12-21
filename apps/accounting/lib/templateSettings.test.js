'use strict';

/* Print template settings (migration v50): validation, one row only, audited changes, and what a voucher print reads. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const t = require('./templateSettings');
const { pgDb } = require('./pgSupabaseTestkit');

let PGlite = null;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch (_) { /* optional */ }
const V50 = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', 'acc-schema-v50-template-settings.sql'), 'utf8');
const ACTOR = '00000000-0000-4000-8000-0000000000aa';
const skip = !PGlite;

test('cleanSettings: plain text only, limits, switches, nothing to change', () => {
  assert.deepEqual(t.cleanSettings({ voucher_footer_en: ' <b>Thank you</b> ', voucher_footer_ar: '', voucher_show_payment_method: 0 }), { voucher_footer_en: 'Thank you', voucher_footer_ar: null, voucher_show_payment_method: false });
  assert.throws(() => t.cleanSettings({ voucher_footer_en: 'x'.repeat(301) }), e => e.code === 'TEXT_TOO_LONG');
  assert.deepEqual(t.cleanSettings({ invoice_terms_en: 'x'.repeat(2000) }), { invoice_terms_en: 'x'.repeat(2000) });
  assert.throws(() => t.cleanSettings({}), e => e.code === 'NOTHING_TO_CHANGE');
  assert.throws(() => t.cleanSettings({ unknown: 'x' }), e => e.code === 'NOTHING_TO_CHANGE');
});

test('v50: one row that starts as the current print; saving changes it and writes an append-only audit row', { skip }, async () => {
  const db = new PGlite();
  await db.exec(V50); await db.exec(V50);   // re-runnable
  const sb = pgDb(db);
  assert.equal((await db.query('select count(*)::int c from acc_template_settings')).rows[0].c, 1);
  assert.deepEqual(await t.load(sb), { ...t.DEFAULTS, id: true, updated_by: null, updated_at: (await t.load(sb)).updated_at });
  const saved = await t.save(sb, { voucher_footer_en: 'Thank you', voucher_show_payment_method: false }, ACTOR);
  assert.equal(saved.voucher_footer_en, 'Thank you'); assert.equal(saved.voucher_show_payment_method, false); assert.equal(saved.invoice_terms_en, null);
  const audit = (await db.query('select before, after from acc_template_settings_audit')).rows;
  assert.equal(audit.length, 1); assert.equal(audit[0].before.voucher_show_payment_method, true); assert.equal(audit[0].after.voucher_footer_en, 'Thank you');
  await assert.rejects(db.query("update acc_template_settings_audit set actor = null"), /ACC:AUDIT_APPEND_ONLY/);
  await assert.rejects(db.query("insert into acc_template_settings (id) values (false)"), /check/i, 'only one row can exist');
  await assert.rejects(db.query("update acc_template_settings set voucher_footer_en = $1", ['x'.repeat(301)]), /check/i);
  await db.close();
});

test('a database without v50 prints as before and refuses a save with a fixed text', async () => {
  const empty = new PGlite ? new PGlite() : null;
  if (!empty) return;
  const sb = pgDb(empty);
  assert.deepEqual(await t.loadForPrint(sb), t.DEFAULTS);
  await assert.rejects(t.save(sb, { voucher_footer_en: 'x' }, ACTOR), e => e.code === 'TEMPLATES_NOT_INSTALLED' && e.status === 503);
  await empty.close();
});
