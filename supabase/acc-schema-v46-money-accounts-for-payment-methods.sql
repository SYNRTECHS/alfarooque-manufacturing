-- v46: cash boxes and bank accounts for the payment methods. The nine payment methods copied from SmartLife (v41) each
-- name the ledger account they go through. Vouchers (v25) take their money from an "acc_money_accounts" row, one per
-- chart account, and there were none. For every distinct ledger account the payment methods name, this creates the
-- cash / bank account through the same function the Cash & Bank screen uses (acc_save_money_account, which applies every
-- rule: a typed, postable, active asset account that is no control account, one money account per chart account) and
-- links the methods that name that account. No chart account is created or changed, nothing is posted, no balance moves.
-- An account the function refuses is skipped and reported by a NOTICE, and its methods stay unlinked for the accountant.
-- Kind: accounts under 10303 (cash boxes) are cash, the others bank. Idempotent: an account that already has a money
-- account is reused, a method that is already linked is left alone.
-- Rollback: update acc_payment_methods set money_account_id = null where source_system = 'smartlife';
--           then make the created cash / bank accounts inactive on the Cash & Bank screen (they are never deleted).

do $$
declare r record; v_id uuid; v_doc jsonb; v_made integer := 0; v_skipped integer := 0;
begin
  if to_regprocedure('acc_save_money_account(jsonb, uuid)') is null or to_regclass('acc_payment_methods') is null then
    raise notice 'v46 skipped: the voucher functions (v25) or the payment methods (v41) are not installed';
    return;
  end if;
  for r in
    select c.id as account_id, c.account_code, coalesce(nullif(c.name_ar, ''), c.name) as label_ar, coalesce(nullif(c.name, ''), c.name_ar) as label_en
      from acc_chart_of_accounts c
     where c.account_code in (select distinct ledger_account_code from acc_payment_methods where source_system = 'smartlife' and money_account_id is null and ledger_account_code is not null)
     order by c.account_code
  loop
    select m.id into v_id from acc_money_accounts m where m.account_id = r.account_id;
    if v_id is null then
      begin
        v_doc := acc_save_money_account(jsonb_build_object('name', r.label_en, 'name_ar', r.label_ar,
                   'kind', case when r.account_code like '10303%' then 'cash' else 'bank' end, 'account_id', r.account_id), null);
        v_id := (v_doc -> 'money_account' ->> 'id')::uuid;
        v_made := v_made + 1;
      exception when others then
        v_skipped := v_skipped + 1;
        raise notice 'v46: account % not turned into a cash/bank account: %', r.account_code, sqlerrm;
        v_id := null;
      end;
    end if;
    if v_id is not null then
      update acc_payment_methods set money_account_id = v_id, updated_at = now()
       where source_system = 'smartlife' and money_account_id is null and ledger_account_code = r.account_code;
    end if;
  end loop;
  raise notice 'v46: % cash/bank account(s) created, % skipped', v_made, v_skipped;
end $$;
