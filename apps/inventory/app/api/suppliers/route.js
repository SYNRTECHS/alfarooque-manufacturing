'use strict';

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { listSuppliers } = require('@/lib/supplierMaster');

/* The list is the shared supplier master (qt_suppliers) plus any supplier that exists only in Inventory; see
   lib/supplierMaster.js for why it is no longer "the master only while inv_suppliers is empty". */
export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const { searchParams } = new URL(req.url);
  const search = searchParams.get('search') || '';
  const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(searchParams.get('limit') || '50', 10) || 50));
  const activeParam = searchParams.get('active');
  const result = await listSuppliers(getDb(), { search, page, limit, active: activeParam === null ? null : activeParam !== 'false' });
  if (result.error) { console.error('[suppliers] list failed:', result.error.message); return json({ error: 'Could not load suppliers.' }, 500); }
  return json({ suppliers: result.suppliers, total: result.total, page, limit, master_unavailable: result.master_unavailable });
}

export async function POST(req) {
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  const sb = getDb();

  const body = await req.json().catch(() => ({}));
  const name = String(body.name || '').trim();
  if (!name) return json({ error: 'Supplier name is required.' }, 400);

  const { data, error } = await sb.from('inv_suppliers').insert({
    name,
    email: body.email || null,
    phone: body.phone || null,
    address: body.address || null,
    city: body.city || null,
    country: body.country || 'Saudi Arabia',
    vat_number: body.vat_number || null,
    contact_person: body.contact_person || null,
    notes: body.notes || null,
    is_active: true,
  }).select().single();
  if (error) return json({ error: 'Could not add supplier.' }, 500);
  return json({ supplier: data }, 201);
}
