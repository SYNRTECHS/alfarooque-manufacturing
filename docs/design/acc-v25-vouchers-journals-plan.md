# Plan: v25 vouchers, transfers, manual journals, expenses (design only; nothing edited, no DB touched)

Root: `C:\Users\Arshad IAAE\OneDrive\Desktop\My Projects\alfarooque-manufacturing live`. Paths below are relative to it. Not verified (no DB access by instruction): production row counts, whether `acc_cost_centers` exists in production, that `acc_settings` has exactly one row.

## 1. Facts the design rests on

- Live base tables: `supabase/inv-schema-v04-accounting-schema-fix-v2.sql` (testkit loads it: `apps/accounting/lib/nativeDbTestkit.js:79`). `acc_journal_entries` :76-90, `acc_journal_lines` :95-103 (no cost-centre column), `acc_payments` :224-240.
- Journal writers: `acc_post_journal` by posting key (`supabase/acc-schema-v18-accounting-setup.sql:529-554`), `acc_post_journal_by_account` by account id (v18:559-579). Both call `acc_assert_period_open` (v18:519-524) and draw the `journal` number.
- Numbering is transactional, a rollback returns the number (`supabase/acc-schema-v05-native-documents.sql:143-153`).
- Paid amount, register, statements and reports all read `acc_payment_allocations` joined to `acc_payments where reversed_at is null`: v12:278-294, v14:36-45, v19:120-123, v19:378-384, v19:519-536, v23:356-388.
- Imported documents: state function v19:127-174, advisory lock v19:222, needs cutover (v19:155, :236).
- `acc_reverse_payment` (current body v19:292-349) derives the side from `invoice_id`/`bill_id`/first source allocation (v19:305). It would post a wrong reversal for a multi-document voucher.
- `acc_post_bill` debits one fixed `purchases` key (v05:545-549). No per-line account.
- `acc_document_audit.doc_type` is limited to invoice/bill/payment (v05:129). `acc_attachments` scope check v16:242.
- v23 reports read every Posted native entry (`acc_report_ledger_lines`, v23:55-69). Cash = accounts mapped to `cash`/`bank` or below a named heading (v23:283-289). `acc_report_payments` joins `acc_payments.journal_entry_id` (v23:382-385). `acc_report_entry` resolves `source_type` payment/refund/payment_reversal to `acc_payments` (v23:617-623).
- Middleware: `apps/accounting/middleware.js:45-52` (retired lists), :56 and :89 (native APIs pass through), :101-104 (page redirect), :118-133 (matcher).
- **Live direct-write handlers still in the tree, protected only by the middleware 410**: `apps/accounting/app/api/expenses/route.js:31`, `app/api/expenses/[id]/route.js:23` and `:42`, `app/api/banking/route.js:16`, `app/api/banking/transactions/route.js:31`. `/api/payments` and journal writes are already `retired` in the handler (`lib/retiredApi.js`).
- Permissions: `apps/shared/permissionRegistry.js:48-60` (modules), `:9-10` (post/reverse/payment fall back to Edit), `:115-137` (`moduleFromPath`; alias line :122 maps `journal-entries` to journals, `banking` to account-balances).

## 2. Decisions

1. **One document table `acc_vouchers`**, kinds `receipt | payment | expense | transfer | journal`, statuses `Draft -> Posted -> Reversed`. Draft deletable; posted never edited or deleted.
2. **Party vouchers reuse `acc_payments` + `acc_payment_allocations`**: one payment row per posted voucher, one allocation per document. Paid amounts, register, statements, aging, v23 payments report then work unchanged. Account-mode receipts/payments and expenses also write one `acc_payments` row (no allocations) so the payments report is the full cash-voucher list. Transfers and journals write none.
3. **Advance** = `amount - sum(live allocations)`, computed live, never stored. Whole amount posts to the control account; later allocation moves no ledger (precedent v14:14-16).
4. **Cash/bank = new `acc_money_accounts`** (chart account + kind). Two posting keys cannot express bank-to-bank transfers.
5. **Expense = own kind, not a paid purchase invoice.** Reasons: bill has no per-line expense account (v05:547); bill needs a supplier and creates payable + payment (two numbers, two entries, statement noise); it would couple expenses to `native_bill_posting_enabled`. Credit purchases stay purchase invoices.
6. **Gate: one new `acc_settings.native_voucher_posting_enabled` (default false)** for all five kinds. Not the existing gates: the invoice gate means ZATCA readiness (`lib/nativeDocuments.js:44`), the bill gate means bill approval; arbitrary ledger posting is a wider power and needs its own switch. Post also requires cutover set, date >= cutover, period open, accounts mapped, money account valid. Reversal is not gated by the switch (must always be possible) but obeys period and cutover.
7. **Control accounts** in manual journals and account lines: `receivables`/`payables` always refused (statement is document-based, v16:12-33; a hand line would be invisible there). `output_vat`/`input_vat`/`inventory` refused unless the route passes `p_allow_control` (requires `manage` on journals). Untyped/heading/inactive accounts refused (codes from v18:366-369).
8. **Guard against the old reversal path**: `BEFORE UPDATE OF reversed_at` trigger on `acc_payments` raising `ACC:USE_VOUCHER_REVERSAL` unless a transaction-local setting set by `acc_reverse_voucher`. Chosen over re-creating `acc_reverse_payment` because v19/v14 re-runs (and the testkit hook, `nativeDbTestkit.js:51-61`) would silently drop a guard inside the function.
9. v25 scope limit: receipt only from customer, payment only to supplier. Refund of an unallocated advance = reverse the voucher. Cost centre: nullable column on voucher lines only; not shown in UI until a later migration adds it to ledger lines (v23:510 states native lines have none).

## 3. Journal lines

| Kind | Entry | `source_type` / `source_id` |
|---|---|---|
| receipt, customer | Dr money A / Cr receivables A | `payment` / payment row |
| payment, supplier | Dr payables A / Cr money A | `payment` / payment row |
| receipt, account | Dr money sum / Cr each line account | `payment` / payment row |
| payment, account | Dr each line account / Cr money sum | `payment` / payment row |
| expense | Dr line accounts (net), Dr input_vat (sum tax) / Cr money (gross) | `expense` / voucher |
| transfer | Dr to-account / Cr from-account | `transfer` / voucher |
| journal | lines as entered, sum Dr = sum Cr | `manual_journal` / voucher |

Reversal: the posted entry's own lines swapped, `reverses_entry_id` set, `<type>_reversal` (`payment_reversal` for receipt/payment). Amounts 2 decimals, `scale() > 2` refused.

## 4. Migration `supabase/acc-schema-v25-vouchers-journals.sql`

Wrapped in `begin; … commit;`, `create … if not exists`, `add column if not exists`, constraints through `pg_constraint` checks, `create or replace`. Run after v05-v24; re-run v20 afterwards (v23:6).

Touches of existing acc objects (all additive): `acc_settings` + `native_voucher_posting_enabled`; `acc_payments` + `voucher_id` (FK, unique where not null) + guard trigger; `acc_attachments` + `voucher_id`, new check `num_nonnulls(invoice_id, bill_id, external_id, voucher_id) = 1` added NOT VALID, validated, then old `acc_attachments_scope_chk` dropped (same pattern as v19:98-113), unique `(voucher_id, sha256)` live rows. No existing function or view is re-created.

New tables (RLS enabled, no policies; revoke all from public/anon/authenticated; grant select/insert/update/delete to service_role):
- `acc_money_accounts(id, name, name_ar, kind cash|bank, account_id unique FK chart, is_active, …)`
- `acc_vouchers(id, kind, counterpart party|account|null, status, voucher_number unique, voucher_date, amount numeric(16,2), currency check = 'SAR', money_account_id, to_money_account_id, party_type, party_name, party_ref, party_vat_number, supplier_invoice_number, reference, notes, payment_id, journal_entry_id, reversal_entry_id, idempotency_key (unique partial), version, created/posted/reversed by+at, reversal_reason)`. Checks: kind/counterpart shape; receipt-customer, payment-supplier; non-draft has number + entry.
- `acc_voucher_lines(id, voucher_id cascade, sort_order, line_type allocation|account, invoice_id, bill_id, source_record_type, source_external_id, amount, account_id, description, debit, credit, tax_code_id, tax_rate, tax_amount, cost_center_id)`. Shape check per type. Unique `(voucher_id, invoice_id)`, `(voucher_id, bill_id)`, `(voucher_id, source_record_type, source_external_id)`: one line per document, so the per-line limit check is exact.
- `acc_voucher_audit(id, voucher_id, kind, action, actor, request_key unique partial, detail, at)`.

View `acc_voucher_register` (`security_invoker`): voucher + allocated + unallocated + account names + journal numbers.

Functions (all `revoke … from public, anon, authenticated; grant execute … to service_role`):
- `acc_save_voucher(p_payload, p_actor)`: keys `id, expected_version, idempotency_key, kind, counterpart, voucher_date, amount, money_account_id, to_money_account_id, party_type, party_name, party_ref, party_vat_number, supplier_invoice_number, reference, notes, lines[{line_type, invoice_id|bill_id|source_record_type+source_external_id, amount}|{account_id, description, debit, credit, tax_code_id, cost_center_id}]`. Draft only; computes expense tax from the tax code; no gate, no period check.
- `acc_post_voucher(p_id, p_kind, p_expected_version, p_actor, p_allow_control)`: below.
- `acc_reverse_voucher(p_id, p_kind, p_reason, p_expected_version, p_actor, p_date default current_date)`.
- `acc_allocate_voucher(p_payload {voucher_id, kind, expected_version, idempotency_key, allocations[]}, p_actor)`: same checks as post, no journal.
- `acc_delete_draft_voucher(p_id, p_kind, p_actor)`; `acc_voucher_doc(p_id)`; `acc_voucher_blockers(p_id)` (read-only list of codes post would raise today).
- `acc_save_money_account(p_payload, p_actor)`; `acc_money_account_balances(p_as_of)`; `acc_assert_voucher_account(p_account, p_role, p_allow_control)`.
- `acc_voucher_open_documents(p_party_type, p_party_name)` (from `acc_document_register`, `in_totals`, balance > 0); `acc_party_advances(p_side, p_party)`; `acc_report_voucher_vat(p_from, p_to)`.
- `acc_voucher_attachment_add / _delete / _content` (new, voucher scope only; v16 functions untouched).

`p_kind` is checked against the row on every call, so one module's permission never reaches another kind's document.

New codes: `VOUCHER_POSTING_DISABLED, DATE_BEFORE_CUTOVER, MONEY_ACCOUNT_REQUIRED, MONEY_ACCOUNT_INACTIVE, TRANSFER_ACCOUNTS_INVALID, PARTY_REQUIRED, ALLOCATION_EXCEEDS_VOUCHER, INVALID_VOUCHER_LINE, VOUCHER_TOTAL_MISMATCH, TAX_NOT_ALLOWED, EXPENSE_ACCOUNT_REQUIRED, EXPENSE_VAT_NEEDS_SUPPLIER, CONTROL_ACCOUNT_BLOCKED:<key>, MONEY_ACCOUNT_AS_LINE, USE_VOUCHER_REVERSAL, REVERSAL_DATE_INVALID`. Reused: `NOT_FOUND, NOT_DRAFT, STALE_VERSION, NO_CUTOVER_DATE, PERIOD_CLOSED, POSTING_ACCOUNT_MISSING, UNBALANCED_JOURNAL, NO_LINES, INVALID_AMOUNT, NOT_PAYABLE, OVERPAYMENT, EXCEEDS_OPEN, DIFFERENT_PARTY, INVALID_PAYMENT_TARGET, REASON_REQUIRED, CREDIT_ALREADY_USED, ACCOUNT_*`, v19 reasons.

### Post function, in full

```sql
create or replace function acc_post_voucher(p_id uuid, p_kind text, p_expected_version integer, p_actor uuid default null,
                                          p_allow_control boolean default false) returns jsonb
language plpgsql as $$
declare
v acc_vouchers%rowtype; v_set record; v_money acc_money_accounts%rowtype; v_to acc_money_accounts%rowtype;
v_line record; v_state jsonb; v_ctrl_key text; v_ctrl uuid; v_vat uuid;
v_status text; v_owed numeric; v_paid numeric; v_party text;
v_alloc numeric := 0; v_dr numeric := 0; v_cr numeric := 0; v_tax numeric := 0; v_n integer := 0;
v_lines jsonb := '[]'::jsonb; v_in boolean; v_number text; v_entry uuid; v_pay uuid;
begin
-- 1. The voucher row. A second click waits here, then finds it posted and gets the same voucher back.
select * into v from acc_vouchers where id = p_id for update;
if not found or v.kind is distinct from p_kind then raise exception 'ACC:NOT_FOUND'; end if;
if v.status = 'Posted' then return acc_voucher_doc(p_id) || jsonb_build_object('replayed', true); end if;
if v.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;

-- 2. Gates, before a number is drawn or a row is written. The cutover date cannot move meanwhile
--    (acc_set_cutover_date locks the same row for update).
select native_voucher_posting_enabled as enabled, cutover_date into v_set from acc_settings order by id limit 1 for share;
if not coalesce(v_set.enabled, false) then raise exception 'ACC:VOUCHER_POSTING_DISABLED'; end if;
if v_set.cutover_date is null then raise exception 'ACC:NO_CUTOVER_DATE'; end if;
if v.voucher_date < v_set.cutover_date then raise exception 'ACC:DATE_BEFORE_CUTOVER'; end if;
if p_expected_version is null or p_expected_version <> v.version then raise exception 'ACC:STALE_VERSION'; end if;
perform acc_assert_period_open(v.voucher_date);
if v.amount is null or v.amount <= 0 then raise exception 'ACC:INVALID_AMOUNT'; end if;

-- 3. The cash or bank account (every kind except a manual journal).
if v.kind <> 'journal' then
  select * into v_money from acc_money_accounts where id = v.money_account_id;
  if not found then raise exception 'ACC:MONEY_ACCOUNT_REQUIRED'; end if;
  if not v_money.is_active then raise exception 'ACC:MONEY_ACCOUNT_INACTIVE'; end if;
  perform acc_assert_voucher_account(v_money.account_id, 'money', false);
end if;
v_in := v.kind = 'receipt';

if v.kind in ('receipt', 'payment') and v.counterpart = 'party' then
  if nullif(btrim(v.party_name), '') is null then raise exception 'ACC:PARTY_REQUIRED'; end if;
  v_ctrl_key := case v.party_type when 'customer' then 'receivables' else 'payables' end;
  select account_id into v_ctrl from acc_posting_accounts where key = v_ctrl_key;
  if v_ctrl is null then raise exception 'ACC:POSTING_ACCOUNT_MISSING:%', v_ctrl_key; end if;

  -- 4. Lock every allocated document in one fixed order: invoices by id, bills by id, imported documents by key
  --    (the same advisory lock a settlement of that document takes, v19).
  perform 1 from acc_invoices where id in (select invoice_id from acc_voucher_lines where voucher_id = p_id and invoice_id is not null) order by id for update;
  perform 1 from acc_bills where id in (select bill_id from acc_voucher_lines where voucher_id = p_id and bill_id is not null) order by id for update;
  for v_line in select distinct source_record_type as t, source_external_id as x from acc_voucher_lines
                 where voucher_id = p_id and source_external_id is not null order by 1, 2 loop
    perform pg_advisory_xact_lock(hashtextextended('acc_source_settlement:' || v_line.t || ':' || v_line.x, 0));
  end loop;

  -- 5. Each allocation against what is owed now, read after the locks. A document appears once per voucher
  --    (unique indexes on acc_voucher_lines), so this check cannot be split across two lines.
  for v_line in select * from acc_voucher_lines where voucher_id = p_id and line_type = 'allocation' order by sort_order, id loop
    if v_line.amount is null or v_line.amount <= 0 then raise exception 'ACC:INVALID_AMOUNT'; end if;
    if v_line.source_external_id is null then
      if (v_line.invoice_id is not null) <> (v.party_type = 'customer') then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
      if v_line.invoice_id is not null then
        select status, total_amount + adjusted_total, customer_name into v_status, v_owed, v_party from acc_invoices where id = v_line.invoice_id;
        v_paid := acc_document_paid('invoice', v_line.invoice_id);
      else
        select status, total_amount + adjusted_total, vendor_name into v_status, v_owed, v_party from acc_bills where id = v_line.bill_id;
        v_paid := acc_document_paid('bill', v_line.bill_id);
      end if;
      if v_status is null then raise exception 'ACC:NOT_FOUND'; end if;
      if v_status not in ('Posted', 'Partially Paid') then raise exception 'ACC:NOT_PAYABLE'; end if;
      if v_paid + v_line.amount > v_owed then raise exception 'ACC:OVERPAYMENT'; end if;
    else
      if (v_line.source_record_type = 'sales_invoice') <> (v.party_type = 'customer') then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
      v_state := acc_source_settlement_state(case v_line.source_record_type when 'sales_invoice' then 'invoice' else 'bill' end, v_line.source_external_id);
      if not (v_state->>'can_settle')::boolean then raise exception 'ACC:%', v_state->>'reason'; end if;
      -- A credit on an imported document is paid out through the document itself (v19), not through a voucher.
      if (v_state->>'open_amount')::numeric <= 0 then raise exception 'ACC:NOT_PAYABLE'; end if;
      if v_line.amount > (v_state->>'open_amount')::numeric then raise exception 'ACC:EXCEEDS_OPEN'; end if;
      v_party := v_state->>'party';
    end if;
    if lower(btrim(coalesce(v_party, ''))) <> lower(btrim(v.party_name)) then raise exception 'ACC:DIFFERENT_PARTY'; end if;
    v_alloc := v_alloc + v_line.amount;
  end loop;
  if v_alloc > v.amount then raise exception 'ACC:ALLOCATION_EXCEEDS_VOUCHER'; end if;

  -- The whole amount goes to the control account; what is not allocated stays there as the party's advance.
  v_lines := jsonb_build_array(
    jsonb_build_object('account_id', v_money.account_id, 'debit', case when v_in then v.amount else 0 end,
                       'credit', case when v_in then 0 else v.amount end, 'description', v.party_name),
    jsonb_build_object('account_id', v_ctrl, 'debit', case when v_in then 0 else v.amount end,
                       'credit', case when v_in then v.amount else 0 end,
                       'description', case when v_alloc < v.amount then 'On account ' || (v.amount - v_alloc)::text else 'Allocated in full' end));

elsif v.kind = 'transfer' then
  select * into v_to from acc_money_accounts where id = v.to_money_account_id;
  if not found or v_to.id = v_money.id or not v_to.is_active then raise exception 'ACC:TRANSFER_ACCOUNTS_INVALID'; end if;
  perform acc_assert_voucher_account(v_to.account_id, 'money', false);
  v_lines := jsonb_build_array(
    jsonb_build_object('account_id', v_to.account_id, 'debit', v.amount, 'credit', 0, 'description', 'Transfer from ' || v_money.name),
    jsonb_build_object('account_id', v_money.account_id, 'debit', 0, 'credit', v.amount, 'description', 'Transfer to ' || v_to.name));

else
  -- Account lines: a receipt credits them, a payment or an expense debits them, a journal carries both sides.
  for v_line in select * from acc_voucher_lines where voucher_id = p_id and line_type = 'account' order by sort_order, id loop
    perform acc_assert_voucher_account(v_line.account_id, case v.kind when 'expense' then 'expense' when 'journal' then 'journal' else 'line' end, p_allow_control);
    if (v_line.debit > 0) = (v_line.credit > 0) then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
    if (v.kind = 'receipt' and v_line.debit > 0) or (v.kind in ('payment', 'expense') and v_line.credit > 0) then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
    if v_line.tax_amount <> 0 and v.kind <> 'expense' then raise exception 'ACC:TAX_NOT_ALLOWED'; end if;
    v_lines := v_lines || jsonb_build_object('account_id', v_line.account_id, 'debit', v_line.debit, 'credit', v_line.credit, 'description', v_line.description);
    v_dr := v_dr + v_line.debit; v_cr := v_cr + v_line.credit; v_tax := v_tax + v_line.tax_amount; v_n := v_n + 1;
  end loop;
  if v_n = 0 then raise exception 'ACC:NO_LINES'; end if;
  if v.kind = 'journal' then
    if v_n < 2 or v_dr <> v_cr or v.amount <> v_dr then raise exception 'ACC:UNBALANCED_JOURNAL'; end if;
  else
    if v.amount <> v_dr + v_cr + v_tax then raise exception 'ACC:VOUCHER_TOTAL_MISMATCH'; end if;
    if v_tax > 0 then
      if nullif(btrim(v.party_name), '') is null or nullif(btrim(v.party_vat_number), '') is null or nullif(btrim(v.supplier_invoice_number), '') is null then
        raise exception 'ACC:EXPENSE_VAT_NEEDS_SUPPLIER';
      end if;
      select account_id into v_vat from acc_posting_accounts where key = 'input_vat';
      if v_vat is null then raise exception 'ACC:POSTING_ACCOUNT_MISSING:%', 'input_vat'; end if;
      v_lines := v_lines || jsonb_build_object('account_id', v_vat, 'debit', v_tax, 'credit', 0, 'description', 'Input VAT');
    end if;
    v_lines := v_lines || jsonb_build_object('account_id', v_money.account_id, 'debit', case when v_in then v.amount else 0 end,
                                             'credit', case when v_in then 0 else v.amount end, 'description', coalesce(v.party_name, v.reference, v.kind));
  end if;
end if;

-- 6. Number, payment row, allocations, journal entry and status in this one transaction: anything that fails
--    below rolls the number back with everything else.
v_number := acc_next_document_number(
  case v.kind when 'journal' then 'manual_journal' else v.kind end, extract(year from v.voucher_date)::integer,
  case v.kind when 'receipt' then 'RCPT-' when 'payment' then 'PAY-' when 'expense' then 'EXP-' when 'transfer' then 'TRF-' else 'JV-' end);
if v.kind in ('receipt', 'payment', 'expense') then
  insert into acc_payments (payment_number, payment_type, purpose, payment_date, amount, currency, reference, party_name, notes,
                            created_by, idempotency_key, account_key, voucher_id)
  values (v_number, case when v_in then 'receipt' else 'payment' end, 'payment', v.voucher_date, v.amount, 'SAR', v.reference,
          nullif(btrim(v.party_name), ''), v.notes, p_actor, 'voucher:' || v.id::text, v_money.kind, v.id)
  returning id into v_pay;
  insert into acc_payment_allocations (payment_id, invoice_id, bill_id, source_record_type, source_external_id, amount)
  select v_pay, invoice_id, bill_id, source_record_type, source_external_id, amount
    from acc_voucher_lines where voucher_id = p_id and line_type = 'allocation' order by sort_order, id;
end if;
v_entry := acc_post_journal_by_account(v.voucher_date,
  initcap(v.kind) || ' voucher ' || v_number || coalesce(' — ' || nullif(btrim(v.party_name), ''), ''), v_number,
  case when v.kind in ('receipt', 'payment') then 'payment' when v.kind = 'journal' then 'manual_journal' else v.kind end,
  case when v.kind in ('receipt', 'payment') then v_pay else v.id end, v_lines, p_actor);
if v_pay is not null then update acc_payments set journal_entry_id = v_entry where id = v_pay; end if;
for v_line in select invoice_id, bill_id from acc_voucher_lines where voucher_id = p_id and coalesce(invoice_id, bill_id) is not null loop
  perform acc_refresh_document_status(case when v_line.invoice_id is not null then 'invoice' else 'bill' end, coalesce(v_line.invoice_id, v_line.bill_id));
end loop;
update acc_vouchers set voucher_number = v_number, status = 'Posted', posted_at = now(), posted_by = p_actor, payment_id = v_pay,
  journal_entry_id = v_entry, version = version + 1, updated_at = now() where id = p_id;
insert into acc_voucher_audit (voucher_id, kind, action, actor, detail)
values (p_id, v.kind, 'post', p_actor, jsonb_build_object('number', v_number, 'amount', v.amount, 'allocated', v_alloc,
        'unallocated', case when v.counterpart = 'party' then v.amount - v_alloc end, 'journal_entry_id', v_entry, 'allow_control', p_allow_control));
if v_pay is not null then
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('payment', v_pay, 'voucher_post', p_actor, jsonb_build_object('voucher_id', p_id, 'number', v_number, 'amount', v.amount));
end if;
return acc_voucher_doc(p_id);
end $$;
```

`acc_reverse_voucher`: lock voucher, replay if `Reversed`, require `Posted` + reason + version; date >= voucher date and >= cutover; lock payment row then documents in the same order; `CREDIT_ALREADY_USED` guard per native allocation (as v19:319-322); post swapped lines; set the transaction-local flag, set `acc_payments.reversed_at` (allocations then leave every sum); refresh statuses; audit both tables.

## 5. Behaviour per concern

- **Idempotency**: create by `idempotency_key`; post and reverse by state; allocate by `request_key`. `acc_payments.idempotency_key = 'voucher:<id>'` is a second barrier against two payment rows.
- **Two users**: `expected_version` gives `STALE_VERSION`; document row locks serialize competing allocations.
- **Before cutover (production today)**: drafts save (no posting accounts, periods or types needed); `acc_voucher_blockers` lists why posting is refused; post raises `VOUCHER_POSTING_DISABLED` first, no number drawn.
- **Statements**: allocated parts appear as payment lines under each document with no change (v19:519-536). Unallocated advances: separate block from `acc_party_advances`, merged in `lib/partyStatementStore.js` ("documents balance, less advances on account, net"). The statement view is not re-created.
- **Payments/receipts lists and Books payments report**: from `acc_payments` (posted) plus drafts from `acc_voucher_register`.
- **Cash/bank balances**: `acc_money_account_balances`; cash flow counts a money account only if mapped or under the chosen cash heading (v23:283-289) — say so on the page.
- **Trial balance**: automatic (v23:55-69). Add labels for the new entry kinds in `lib/bookReports.js:30`.
- **VAT check**: expense VAT lands in ledger movement but not in the document side (v23:443-461). `bookReportsStore.vatCheck` (`lib/bookReportsStore.js:139`) must add `acc_report_voucher_vat` to `input.documents`, and when both VAT keys share one account add `by_source` kind `expense` to the input ledger side (`lib/bookReports.js:373-374`). `/vat` stays the SmartLife report.
- **Existing reverse buttons**: `NativeDocumentDetail` and `SettledHereBlock` will list voucher payments. Add `voucher_id` to the select at `lib/nativeDocuments.js:283`; show a link to the voucher instead of Reverse; map `USE_VOUCHER_REVERSAL` to 409.

## 6. Server

New: `lib/vouchers.js` (kind config, clean payload, error map incl. `CONTROL_ACCOUNT_BLOCKED` wording, capabilities), `lib/vouchersStore.js`, `lib/vouchersRoutes.js` (factories; each route file only names its kind, like `lib/paymentVoucherRoutes.js:3-12`), `lib/voucherEditorPayload.js` (pure). Extend `lib/attachments.js` (`scopeOf`, :176) and `lib/attachmentsStore.js:18-33` with kind `voucher`.

| Path | Module | Notes |
|---|---|---|
| `/api/receipts`, `/[id]`, `/[id]/post`, `/[id]/reverse`, `/[id]/allocations`, `/[id]/attachments[/…]`, `/[id]/voucher[/pdf]`, `/open-documents`, `/account-options` | receipts | new |
| `/api/payments/…` same set | payments | replaces the two retired files |
| `/api/expenses/…` (no allocations) | expenses | replaces live legacy writers |
| `/api/banking` (balances), `/api/banking/money-accounts`, `/api/banking/transfers/…` | account-balances (alias) | replaces live legacy writers |
| `/api/journal-entries/…` | journals (alias) | replaces retired files |

Actions: view (read, print), add (new draft), edit (update draft, upload), delete (draft, attachment), post, reverse, payment (allocate later), export, manage (control override on journals; money accounts on banking). Never use a path segment equal to another module id (`accounts`, `payments`, `customers`, …): `moduleFromPath` matches `includes('/<id>/')` (`permissionRegistry.js:135-136`). PDF tracing already covers `/api/**/pdf` (`apps/accounting/next.config.js:16-18`). `permissionRegistry.js` needs no change.

`middleware.js` changes:
- `LOCAL_FINANCIAL_APIS` (:45-48): remove `/api/journal-entries`, `/api/payments`, `/api/banking`, `/api/expenses`; keep chart-of-accounts, assets.
- `LEGACY_FINANCIAL_PAGES` (:49-52): remove `/journal-entries`, `/payments`, `/banking`, `/expenses`.
- `NATIVE_DOCUMENT_APIS` (:56): add those four API prefixes, else an unauthenticated API call gets the HTML login redirect (:96).
- :102: drop the `/payments` special case.
- matcher (:118-133): add `/receipts/:path*`.

Sequence rule: for each area, replace the handler files in the same commit that removes its prefix from the lists. Never open the list first.

`lib/retiredApi.test.js`: rewrite the `/api/payments` test (:41-52) and journal test (:54-61) to assert "no direct table writes, RPC only"; extend the writer-list test (:78-85) with the voucher functions.

## 7. UI

Full pages under `app/(protected)`: `receipts`, `payments`, `expenses`, `journal-entries` each with `page.js`, `new/page.js` (`?edit=<id>`), `[id]/page.js`; `banking/page.js`, `banking/transfers/{page,new,[id]}`. Print pages outside the group: `app/{receipts,payments,expenses}/[id]/voucher/page.js`, `app/banking/transfers/[id]/voucher/page.js` (pattern `app/invoices/[id]/payments/[paymentId]/voucher/page.js`). Old legacy page files are deleted and replaced.

Components: new `VoucherEditor.js` (prop `kind`), `VoucherDetail.js`, `VoucherList.js`, `PartyPicker.js`, `AccountPicker.js`, `accounting-setup/MoneyAccountsTab.js`. Reused: `glass.js`, `PageHeader`, `ListPagination`, `DateFilter`, `DocumentAttachments.js` (new api + moduleId), `PaymentVoucher.js` extended with an advance row, account lines and transfer title; `lib/documentActions.js`, `useModulePermission`. `DocumentEditor.js` untouched.

Sidebar (`components/Shell.js:24-141`; file has uncommitted changes, check before editing): Sales + "Receipt Vouchers" `/receipts`; Purchasing + "Payment Vouchers" `/payments`, "Expenses" `/expenses`; Accounting System + "Journal Entries" `/journal-entries`, "Cash & Bank" `/banking`, "Transfers" `/banking/transfers`; rename `/smartlife/payments` to "Payment History (SmartLife)".

## 8. Tests

`lib/vouchersTestkit.js`: `settlementDb()` (`lib/sourceSettlementsTestkit.js`) + v18 + v25 applied last.

`lib/vouchers.db.test.js`:
1. v25 applies twice; re-running v19 then v25 keeps the guard.
2. Gate OFF: post refused `VOUCHER_POSTING_DISABLED`; `acc_document_sequences`, `acc_payments`, `acc_journal_entries` unchanged. Same for no cutover, date before cutover, closed period.
3. Receipt 1000 over a native invoice 300 + an imported invoice 400: journal `bank 1000/0, receivables 0/1000`; allocations 300 and 400; unallocated 300; invoice `Partially Paid`/`Paid`; register balance of the imported row reduced.
4. Post called twice, and two identical save requests: one voucher, one number, one payment row, one entry.
5. Allocation above owed (`OVERPAYMENT`, `EXCEEDS_OPEN`), above voucher amount, wrong side, other party, draft document: all refused, nothing written.
6. Later allocation from the advance: no new entry; second voucher competing for the same invoice refused.
7. Reversal: every account balance back to its value before posting; documents back to `Posted`; imported open amount restored; `CREDIT_ALREADY_USED` when a credit resting on it was refunded; replay returns the same row.
8. `acc_reverse_payment` on a voucher payment: `USE_VOUCHER_REVERSAL`, no entry left behind.
9. Expense: net + VAT entry; VAT without supplier details refused; `acc_report_voucher_vat` equals ledger movement.
10. Transfer: two lines, same account refused; appears in cash-flow `cash_only_entries`.
11. Journal: unbalanced, single line, three decimals, receivables/payables line, VAT line without override, untyped account: refused; balanced posts; reversal swaps.
12. Stale version; wrong `p_kind` gives `NOT_FOUND`.
13. Trial balance stays balanced after every case.

`lib/voucherEditor.db.test.js`: the page payload saves and posts. `lib/vouchers.test.js`: payload cleaning, error map. `lib/vouchersRoutes.test.js` (stand-in client as in `lib/partyMasterRoutes.test.js`): each route's module via `moduleFromPath`, action per method, viewer 403, wrong kind 404, JSON on every failure. Middleware source test: the four prefixes are in `NATIVE_DOCUMENT_APIS` and in neither retired list.

## 9. Order of work

1. v25 + testkit + DB tests. Verify: `node --test lib/vouchers.db.test.js` and the existing `*.db.test.js` with `ACC_TEST_LATEST=1`. Applying to the shared database needs the owner; then re-run v20. Result is draft-only.
2. Receipts: lib, routes, pages, matcher line. Verify: route tests, `next build`. Drafts usable, posting refused.
3. Payments: replace retired handlers + pages, move the prefix, update `retiredApi.test.js`.
4. Expenses: replace the live legacy handlers, then move the prefix.
5. Banking: money accounts tab, balances, transfers; replace live legacy handlers, move the prefix.
6. Journal entries.
7. Integration: statements advance block, VAT check merge, entry labels, reverse-button links, sidebar. Verify: `bookReports.test.js`, `partyStatement.db.test.js`.
8. Owner turns the switch on after cutover, opening balance and accountant sign-off.

Rollout note: the default accountant role has Edit but not Add (`permissionRegistry.js:76`, `:98-100`); grant Add on receipts, payments, expenses, journals.

Out of scope, flag separately: `app/api/dashboard/route.js` and `app/api/reports/route.js` still read legacy `acc_expenses`/`acc_bank_accounts`; new expenses do not go there.

## 10. Questions for the accountant

1. Customer advance: left as a credit on the receivables account (designed), or a separate advances liability account (same for supplier prepayments)? Is VAT due on an advance at receipt?
2. Expense input VAT: confirm it is refused without supplier name, VAT number and invoice number. Any non-deductible categories?
3. May anyone hand-post to VAT and inventory accounts (year-end stock entry under periodic inventory), and who? Confirm receivables/payables are never hand-posted.
4. Numbering: on-account vouchers share RCPT-/PAY- with invoice-level receipts (designed), or own series? Prefixes EXP-, TRF-, JV- acceptable?
5. Which chart accounts are the cash boxes and bank accounts? Are cheques or post-dated cheques used (needs a clearing account, not designed)?
6. Reversal dated today (designed) or on the original date when that period is open?

### Critical Files for Implementation
- C:\Users\Arshad IAAE\OneDrive\Desktop\My Projects\alfarooque-manufacturing live\supabase\acc-schema-v19-source-settlements.sql
- C:\Users\Arshad IAAE\OneDrive\Desktop\My Projects\alfarooque-manufacturing live\supabase\acc-schema-v18-accounting-setup.sql
- C:\Users\Arshad IAAE\OneDrive\Desktop\My Projects\alfarooque-manufacturing live\apps\accounting\middleware.js
- C:\Users\Arshad IAAE\OneDrive\Desktop\My Projects\alfarooque-manufacturing live\apps\accounting\lib\nativeDocuments.js
- C:\Users\Arshad IAAE\OneDrive\Desktop\My Projects\alfarooque-manufacturing live\apps\accounting\lib\sourceSettlementsTestkit.js