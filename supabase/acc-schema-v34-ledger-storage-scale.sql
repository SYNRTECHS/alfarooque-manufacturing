-- acc-schema-v34-ledger-storage-scale.sql
-- Journal lines are stored with four decimals (numeric(16,4)); the old ERP ledger copy carries more.
-- Before this migration the balance check ran on the values as given, and the lines were rounded only when stored.
-- An opening balance whose sides agree at full precision could therefore be stored out of balance by a fraction of a
-- halala (production, 2026-12-20: JE-2026-00001 stored debit 14,004,125.0342 against credit 14,004,125.0343), and
-- such an entry could not be reversed either, because the reversal reads the stored lines.
--
-- 1. acc_post_journal_by_account checks and stores the SAME four-decimal amounts, so what is stored always balances.
-- 2. acc_post_opening_balance rounds each account's opening to four decimals first and assigns what is left to the
--    account an administrator named, under the existing rule: below one halala only, never without a named account.
-- 3. One-time correction of an opening entry already stored out of balance by less than one halala: the missing
--    amount goes to the rounding account chosen for that opening, as its own labelled line, and is audited.
-- Additive and re-runnable: functions are replaced with the same signatures; the correction does nothing once the
-- entry balances.

create or replace function public.acc_post_journal_by_account(p_date date, p_description text, p_reference text, p_source_type text, p_source_id uuid, p_lines jsonb, p_actor uuid, p_reverses uuid default null)
 returns uuid
 language plpgsql
as $function$
declare v_id uuid; v_dr numeric; v_cr numeric; v_number text;
begin
  perform acc_assert_period_open(p_date);
  -- Four decimals is the scale of acc_journal_lines: the check runs on exactly what will be stored.
  select coalesce(sum(round((value->>'debit')::numeric, 4)), 0), coalesce(sum(round((value->>'credit')::numeric, 4)), 0) into v_dr, v_cr from jsonb_array_elements(p_lines);
  if v_dr <> v_cr or v_dr <= 0 then raise exception 'ACC:UNBALANCED_JOURNAL'; end if;
  if exists (select 1 from jsonb_array_elements(p_lines) where (value->>'debit')::numeric < 0 or (value->>'credit')::numeric < 0) then raise exception 'ACC:UNBALANCED_JOURNAL'; end if;
  v_number := acc_next_document_number('journal', extract(year from p_date)::integer,
                coalesce(nullif((select journal_prefix from acc_settings limit 1), ''), 'JE-'));
  insert into acc_journal_entries (journal_number, entry_date, description, reference, status, currency, total_debit, total_credit,
                                   created_by, posted_at, source_type, source_id, reverses_entry_id)
  values (v_number, p_date, p_description, p_reference, 'Posted', 'SAR', v_dr, v_cr, p_actor, now(), p_source_type, p_source_id, p_reverses)
  returning id into v_id;
  insert into acc_journal_lines (entry_id, account_id, description, debit, credit)
  select v_id, (value->>'account_id')::uuid, value->>'description', round((value->>'debit')::numeric, 4), round((value->>'credit')::numeric, 4)
    from jsonb_array_elements(p_lines)
   where round((value->>'debit')::numeric, 4) <> 0 or round((value->>'credit')::numeric, 4) <> 0;
  return v_id;
end $function$;

create or replace function public.acc_post_opening_balance(p_cutover date, p_expected_total numeric, p_actor uuid default null, p_rounding_account uuid default null)
 returns jsonb
 language plpgsql
as $function$
declare v_active acc_opening_balances%rowtype; v_prev jsonb; v_total numeric; v_id uuid := gen_random_uuid(); v_entry uuid; v_lines jsonb; v_count integer; v_number text;
        v_code text; v_diff numeric; v_stored_diff numeric; v_round acc_chart_of_accounts%rowtype; v_rounding numeric := 0;
begin
  if p_cutover is null then raise exception 'ACC:CUTOVER_DATE_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_opening_balance'));
  select * into v_active from acc_opening_balances where reversed_at is null limit 1;
  if found then
    if v_active.cutover_date <> p_cutover then raise exception 'ACC:OPENING_ALREADY_POSTED'; end if;
    return jsonb_build_object('replayed', true, 'opening', to_jsonb(v_active)
      || jsonb_build_object('journal_number', (select journal_number from acc_journal_entries where id = v_active.entry_id)));
  end if;

  v_prev := acc_opening_balance_preview(p_cutover);
  v_diff := (v_prev->'totals'->>'difference')::numeric;
  foreach v_code in array array['CUTOVER_MISMATCH', 'SOURCE_YEAR_NOT_OPENED', 'OPENING_UNMAPPED_ACCOUNTS', 'OPENING_NOT_BALANCED', 'NOTHING_TO_POST',
                                'NATIVE_ENTRIES_BEFORE_CUTOVER', 'UNSANCTIONED_ENTRIES', 'PERIOD_CLOSED'] loop
    if v_prev->'blockers' ? v_code then
      continue when v_code = 'OPENING_NOT_BALANCED' and p_rounding_account is not null and abs(v_diff) < 0.01;
      raise exception 'ACC:%', v_code;
    end if;
  end loop;
  v_total := (v_prev->'totals'->>'debit')::numeric;
  if p_expected_total is null or p_expected_total <> v_total then raise exception 'ACC:STALE_PREVIEW'; end if;

  -- Each account's opening at the scale the ledger stores (four decimals). The difference that matters is the one
  -- between these stored amounts: it can be non-zero even when the old ERP's sides agree at full precision.
  select jsonb_agg(jsonb_build_object('account_id', r->>'native_account_id', 'debit', round((r->>'own_debit')::numeric, 4), 'credit', round((r->>'own_credit')::numeric, 4),
                                      'description', 'Opening balance ' || (r->>'account_number'))),
         count(*), coalesce(sum(round((r->>'own_debit')::numeric, 4)) - sum(round((r->>'own_credit')::numeric, 4)), 0)
    into v_lines, v_count, v_stored_diff
    from jsonb_array_elements(v_prev->'rows') r
   where round((r->>'own_debit')::numeric, 4) <> 0 or round((r->>'own_credit')::numeric, 4) <> 0;
  if coalesce(v_count, 0) = 0 then raise exception 'ACC:NOTHING_TO_POST'; end if;
  if v_stored_diff <> 0 then
    if p_rounding_account is null or abs(v_stored_diff) >= 0.01 then raise exception 'ACC:OPENING_NOT_BALANCED'; end if;
    select * into v_round from acc_chart_of_accounts where id = p_rounding_account;
    if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
    if not v_round.is_active then raise exception 'ACC:ACCOUNT_INACTIVE'; end if;
    if not v_round.is_postable then raise exception 'ACC:ACCOUNT_NOT_POSTABLE'; end if;
    v_rounding := -v_stored_diff;   -- signed, debit positive: what the named account takes so the stored entry balances
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', p_rounding_account, 'debit', greatest(v_rounding, 0), 'credit', greatest(-v_rounding, 0),
                 'description', 'Difference below one halala between the old ERP ledger and the four-decimal ledger, on the account an administrator named'));
  end if;

  v_entry := acc_post_journal_by_account(p_cutover,
    'Opening balances as of ' || (p_cutover - 1)::text || ' taken from the SmartLife ledger copy',
    'OPENING-' || p_cutover::text, 'opening_balance', v_id, v_lines, p_actor, null);
  insert into acc_opening_balances (id, cutover_date, entry_id, total, line_count, source_fingerprint, source_summary, posted_by, rounding_account_id, rounding_amount)
  values (v_id, p_cutover, v_entry, v_total, v_count, v_prev->>'fingerprint',
          jsonb_build_object('source', v_prev->'source', 'fiscal_year_start', v_prev->'fiscal_year_start', 'totals', v_prev->'totals',
                             'uneven_source_entries', v_prev->'uneven_source_entries'), p_actor,
          case when v_rounding <> 0 then p_rounding_account end, v_rounding)
  returning * into v_active;
  select journal_number into v_number from acc_journal_entries where id = v_entry;
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('opening_balance', 'post', v_id::text, p_actor, jsonb_build_object('cutover_date', p_cutover, 'entry_id', v_entry, 'journal_number', v_number,
          'total', v_total, 'lines', v_count, 'fingerprint', v_prev->>'fingerprint',
          'rounding_account_id', case when v_rounding <> 0 then p_rounding_account end, 'rounding_amount', v_rounding));
  return jsonb_build_object('replayed', false, 'opening', to_jsonb(v_active) || jsonb_build_object('journal_number', v_number));
end $function$;

-- One-time correction (does nothing when the active opening entry balances, or when there is none).
do $correction$
declare v_o acc_opening_balances%rowtype; v_e acc_journal_entries%rowtype; v_d numeric; v_acc uuid; v_line uuid; v_before jsonb;
        v_label constant text := 'Difference below one halala between the old ERP ledger and the four-decimal ledger, on the account an administrator named';
begin
  perform pg_advisory_xact_lock(hashtext('acc_opening_balance'));
  select * into v_o from acc_opening_balances where reversed_at is null limit 1 for update;
  if not found then return; end if;
  select coalesce(sum(debit), 0) - coalesce(sum(credit), 0) into v_d from acc_journal_lines where entry_id = v_o.entry_id;
  if v_d = 0 then return; end if;
  if abs(v_d) >= 0.01 then raise exception 'ACC:OPENING_NOT_BALANCED' using detail = 'The stored opening entry is out by ' || v_d || ', which is not a storage-scale difference.'; end if;
  select * into v_e from acc_journal_entries where id = v_o.entry_id for update;
  perform acc_assert_period_open(v_e.entry_date);   -- a closed period is never altered: this raises instead
  v_acc := coalesce(v_o.rounding_account_id, (select opening_rounding_account_id from acc_settings order by updated_at limit 1));
  if v_acc is null or not exists (select 1 from acc_chart_of_accounts where id = v_acc and is_active and is_postable) then
    raise exception 'ACC:OPENING_NOT_BALANCED' using detail = 'No usable rounding account is chosen for the stored opening entry.';
  end if;
  v_before := jsonb_build_object('stored_difference', v_d, 'rounding_amount', v_o.rounding_amount, 'rounding_account_id', v_o.rounding_account_id,
                                 'total_debit', v_e.total_debit, 'total_credit', v_e.total_credit);
  -- The old function left the rounding line in place with both sides stored as zero: that line takes the amount.
  update acc_journal_lines set debit = greatest(-v_d, 0), credit = greatest(v_d, 0), description = v_label
   where id = (select id from acc_journal_lines where entry_id = v_o.entry_id and account_id = v_acc and debit = 0 and credit = 0 order by id limit 1)
  returning id into v_line;
  if v_line is null then
    insert into acc_journal_lines (entry_id, account_id, description, debit, credit)
    values (v_o.entry_id, v_acc, v_label, greatest(-v_d, 0), greatest(v_d, 0))
    returning id into v_line;
  end if;
  update acc_journal_entries e
     set total_debit = t.dr, total_credit = t.cr
    from (select sum(debit) dr, sum(credit) cr from acc_journal_lines where entry_id = v_o.entry_id) t
   where e.id = v_o.entry_id;
  -- What the rounding account carries for this opening, at the stored scale.
  update acc_opening_balances set rounding_account_id = v_acc, rounding_amount = round(coalesce(v_o.rounding_amount, 0), 4) - v_d where id = v_o.id;
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('opening_balance', 'storage_scale_correction', v_o.id::text, null,
          jsonb_build_object('applied_by', 'migration acc-schema-v34', 'original_posted_by', v_o.posted_by, 'entry_id', v_o.entry_id, 'line_id', v_line,
                             'before', v_before, 'rounding_account_id', v_acc, 'rounding_amount', round(coalesce(v_o.rounding_amount, 0), 4) - v_d,
                             'reason', 'Lines are stored with four decimals; the entry was checked at full precision and stored out of balance by less than one halala.'));
end
$correction$;
