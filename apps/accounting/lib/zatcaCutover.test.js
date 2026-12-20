'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { eligibility, legacyCollision, cutoverTime } = require('./zatcaCutover');
const activation = '2026-12-20T22:00:00Z';
const after = '2026-12-20T22:01:00Z';
const now = Date.parse(after) + 1000;
const doc = () => ({
  kind: 'invoice', key: 'invoice:abc',
  inv: { id:'abc', source:'native', invoice_number:'AF-1', invoice_date:'2026-12-21', created_at:after, posted_at:after },
  settings: { native_invoice_issuing_enabled:true },
  input: { number:'AF-1', invoiceDate:'2026-12-21', postedAt:after },
});
test('no activation, malformed date, future start, imported, pre-existing or backdated sales cannot qualify', () => {
  assert.equal(eligibility(doc(),activation,now),null);
  for (const value of [undefined,'','2026-12-20','2026-02-31T00:00:00Z','2027-01-01T00:00:00Z']) {
    assert.equal(eligibility(doc(),value,now),'ACTIVATION_REQUIRED');
  }
  assert.ok(Number.isNaN(cutoverTime('2026-02-31T00:00:00Z')));
  for (const patch of [{source:'smartlife'},{created_at:activation},{created_at:null},{posted_at:activation},{invoice_date:'2026-12-20'}]) {
    const d=doc(); Object.assign(d.inv,patch); assert.ok(eligibility(d,activation,now));
  }
});
test('a retry must belong to the original native document and the same post-activation chain', () => {
  const row={invoice_id:'abc',document_type:'invoice',root_key:'invoice:abc',document_number:'AF-1',created_at:after};
  assert.equal(eligibility(doc(),activation,now,row),null);
  for(const patch of [{invoice_id:'other'},{note_id:'other'},{document_type:'credit_note'},{document_number:'old'},{created_at:activation}])
    assert.equal(eligibility(doc(),activation,now,{...row,...patch}),'DOCUMENT_MISMATCH');
});
test('a preserved reference, UUID, hash, or unreadable archive blocks submission',async()=>{
  for(const hit of ['reference_no','raw_payload->>reference_no','zatca_uuid','invoice_hash','error','none']){
    const sb={from(){return {select(){return this},match(){return this},eq(k){this.k=k;return this},limit(){return hit==='error'?{error:{}}:{data:this.k===hit?[{}]:[]}}}}};
    assert.equal(await legacyCollision(sb,doc(),'uuid','hash'),hit!=='none');
  }
});
