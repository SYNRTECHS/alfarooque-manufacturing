'use strict';

/* inv_import_preflight() of supabase/inv-schema-v12-product-source-reference.sql against a real Postgres (PGlite): the
   import may write only when the index that makes a second run update instead of duplicate is really there — unique,
   valid, on exactly (source_system, source_record_id) with the partial predicate. A same-named index that is not that
   one must fail the check (Codex inv-2 #12). Synthetic database only; nothing connects anywhere. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, freshInvDb } = require('./invPgTestkit');

const skip = PGlite ? false : 'PGlite is not installed (dev dependency of apps/accounting)';
const flag = async db => (await db.query('select (inv_import_preflight()->>\'source_unique_index\')::boolean as ok')).rows[0].ok;

test('inv-2 #12: preflight accepts only the real source index', { skip }, async () => {
  const db = await freshInvDb({ through: 12 });
  try {
    assert.equal(await flag(db), true, 'v12 as written passes');
    const cols = (await db.query('select inv_import_preflight()->\'columns\' as c')).rows[0].c;
    assert.deepEqual(cols, ['source_record_id', 'source_snapshot', 'source_synced_at', 'source_system', 'tax_method', 'tax_rate']);

    const swap = async ddl => { await db.exec('drop index if exists idx_inv_products_source;'); await db.exec(ddl); return flag(db); };
    assert.equal(await swap('create unique index idx_inv_products_source on inv_products (sku);'), false, 'same name, wrong column');
    assert.equal(await swap('create index idx_inv_products_source on inv_products (source_system, source_record_id) where source_system is not null and source_record_id is not null;'), false, 'not unique');
    assert.equal(await swap('create unique index idx_inv_products_source on inv_products (source_record_id, source_system) where source_system is not null and source_record_id is not null;'), false, 'wrong column order');
    assert.equal(await swap('create unique index idx_inv_products_source on inv_products (source_system, source_record_id);'), false, 'no predicate');
    assert.equal(await swap('create unique index idx_inv_products_source on inv_products (source_system, source_record_id, sku) where source_system is not null and source_record_id is not null;'), false, 'extra column');
    assert.equal(await swap('create unique index idx_inv_products_source on inv_products (source_system, source_record_id) where source_system is not null and source_record_id is not null;'), true, 'the real index again');
  } finally {
    await db.close();
  }
});
