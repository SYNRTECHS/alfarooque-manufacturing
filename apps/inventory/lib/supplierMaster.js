'use strict';

/* Suppliers as the Inventory app sees them.

   The supplier master people maintain is qt_suppliers (owned by QuotePro, also edited from Accounting). Inventory's
   own table inv_suppliers is empty in production, yet inv_purchase_orders.supplier_id and
   inv_goods_receipts.supplier_id are foreign keys to inv_suppliers. The Suppliers list showed qt_suppliers whenever
   inv_suppliers was empty, so every supplier a user could pick for a purchase order or a goods receipt was rejected by
   the foreign key ("Could not create purchase order"), and Edit / Deactivate on such a row changed nothing and
   answered "ok".

   The rule now, with no schema change:
     - the list is the shared master plus any supplier that exists only in Inventory;
     - a shared supplier is read-only here (it is edited where the master lives);
     - when a purchase order or a goods receipt names a shared supplier, ensureLocalSupplier() keeps a reference row
       with the SAME id in inv_suppliers so the foreign key holds, and refreshes its name and contact fields from the
       master each time it is used. The reference row carries no data of its own. */

const { isUuid } = require('./stockLedger');

const MASTER_COLUMNS = 'id, name, name_en, name_ar, contact_person, phone, email, address, vat_number, cr_number, payment_terms, country, notes, status, deleted_at';
const SHARED_READ_ONLY = 'This supplier is kept in the shared supplier master. Edit it in QuotePro or Accounting; Inventory shows it read-only.';
const PAGE = 1000;

const masterName = row => String(row.name || row.name_en || row.name_ar || '').trim();
/* ensureLocalSupplier() writes this note on every reference row it creates: it tells a reference row apart from a
   supplier of Inventory's own when the master cannot be read. */
const REFERENCE_NOTE = 'Reference to the shared supplier master (qt_suppliers). Edit the supplier in QuotePro or Accounting.';
const isReferenceRow = row => String(row.notes || '').startsWith(REFERENCE_NOTE);

async function readAll(sb, table, columns, apply) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    let query = sb.from(table).select(columns);
    if (apply) query = apply(query);
    const { data, error } = await query.order('id', { ascending: true }).range(offset, offset + PAGE - 1);
    if (error) {
      if (offset > 0 && error.code === 'PGRST103') break;          // asked for a page past the end
      return { error };
    }
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return { rows };
}

/* Pure: one list out of the shared master and the Inventory-only rows. A row present in both (the reference row
   kept for the foreign key) is shown once, from the master. The master rows include removed ones (deleted_at set):
   their reference rows are left out, never shown as suppliers of Inventory's own (Codex inv-2 #11). With
   masterUnavailable, a reference row is shown read-only, since it cannot be told whether its master row still exists. */
function mergeSuppliers(masterRows, localRows, { search = '', active = null, masterUnavailable = false } = {}) {
  const byId = new Map();
  const removed = new Set();
  for (const row of masterRows || []) {
    if (row.deleted_at) { removed.add(String(row.id)); continue; }
    byId.set(String(row.id), { ...row, name: masterName(row), city: row.city || null, is_active: row.status !== 'inactive', source_table: 'qt_suppliers', read_only: true });
  }
  for (const row of localRows || []) {
    if (byId.has(String(row.id)) || removed.has(String(row.id))) continue;
    const reference = masterUnavailable && isReferenceRow(row);
    byId.set(String(row.id), { ...row, source_table: reference ? 'qt_suppliers' : 'inv_suppliers', read_only: reference });
  }
  const needle = String(search || '').trim().toLowerCase();
  let rows = [...byId.values()];
  if (needle) rows = rows.filter(r => [r.name, r.name_ar, r.name_en, r.email, r.phone, r.contact_person, r.vat_number].some(v => v != null && String(v).toLowerCase().includes(needle)));
  if (active !== null) rows = rows.filter(r => (r.is_active !== false) === active);
  rows.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }));
  return rows;
}

async function listSuppliers(sb, { search = '', page = 1, limit = 50, active = null } = {}) {
  const local = await readAll(sb, 'inv_suppliers', '*');
  if (local.error) return { error: local.error };
  /* The shared master is another app's table: if it cannot be read, the Inventory-only suppliers are still shown and
     the caller is told the master is missing rather than being handed a list that looks complete. */
  const master = await readAll(sb, 'qt_suppliers', MASTER_COLUMNS);          // removed rows too: see mergeSuppliers
  const rows = mergeSuppliers(master.rows || [], local.rows, { search, active, masterUnavailable: !!master.error });
  const offset = (page - 1) * limit;
  return { suppliers: rows.slice(offset, offset + limit), total: rows.length, master_unavailable: !!master.error };
}

/* Where a supplier id lives: { shared: masterRow } | { local: row } | { removed: true } | { missing: true } | { failure }.
   A supplier removed from the shared master (deleted_at set) is { removed }: the reference row Inventory kept for it
   in inv_suppliers is NOT a supplier of its own and must not keep it usable (it used to fall through to { local }). */
async function locateSupplier(sb, id) {
  if (!isUuid(String(id || ''))) return { missing: true };
  const master = await sb.from('qt_suppliers').select(MASTER_COLUMNS).eq('id', id).maybeSingle();
  if (master.error) return { failure: master.error };
  const local = await sb.from('inv_suppliers').select('id, name, is_active').eq('id', id).maybeSingle();
  if (local.error) return { failure: local.error };
  if (master.data && master.data.deleted_at) return { removed: true, local: local.data || null };
  if (master.data) return { shared: master.data, local: local.data || null };
  if (local.data) return { local: local.data };
  return { missing: true };
}

/* Called before a purchase order or a goods receipt stores supplier_id.
   Returns { supplierId } | { problem } (a message for the user) | { failure } (database error). */
async function ensureLocalSupplier(sb, id) {
  if (!id) return { problem: 'Supplier is required.' };
  const found = await locateSupplier(sb, id);
  if (found.failure) return { failure: found.failure };
  if (found.missing) return { problem: 'Supplier not found.' };
  if (found.removed) return { problem: 'This supplier was removed from the shared supplier master and cannot be used.' };
  if (!found.shared) {
    if (found.local.is_active === false) return { problem: 'This supplier is inactive.' };
    return { supplierId: found.local.id };
  }
  const master = found.shared;
  if (master.status === 'inactive') return { problem: 'This supplier is inactive in the supplier master.' };
  const name = masterName(master);
  if (!name) return { problem: 'This supplier has no name in the supplier master.' };
  const fields = {
    name,
    name_ar: master.name_ar || null,
    contact_person: master.contact_person || null,
    email: master.email || null,
    phone: master.phone || null,
    address: master.address || null,
    vat_number: master.vat_number || null,
    cr_number: master.cr_number || null,
    payment_terms: master.payment_terms || null,
    is_active: true,
  };
  if (master.country) fields.country = master.country;
  const write = found.local
    ? await sb.from('inv_suppliers').update({ ...fields, updated_at: new Date().toISOString() }).eq('id', master.id)
    : await sb.from('inv_suppliers').insert({ id: master.id, ...fields, notes: REFERENCE_NOTE });
  if (write.error) return { failure: write.error };
  return { supplierId: master.id };
}

module.exports = { MASTER_COLUMNS, SHARED_READ_ONLY, mergeSuppliers, listSuppliers, locateSupplier, ensureLocalSupplier };
