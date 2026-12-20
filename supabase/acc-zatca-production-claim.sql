-- Apply after v15 and v22. Replaces only the existing claim function.
-- Production sales get one attempt. An uncertain result requires reconciliation.
begin;

create or replace function acc_zatca_claim_submission(p_id uuid, p_now timestamptz, p_stale_seconds integer) returns jsonb
language plpgsql set search_path = public as $$
declare v_row acc_zatca_submissions%rowtype;
begin
  select * into v_row from acc_zatca_submissions where id = p_id for update;
  if not found then return null; end if;
  if v_row.environment = 'production' then
    if not exists (
      select 1 from acc_zatca_config
      where production_enabled and not database_is_test
        and (v_row.mode = 'compliance' or active_environment = 'production')
    ) then
      raise exception 'ACC:ZATCA_PRODUCTION_DISABLED';
    end if;
    if v_row.mode <> 'compliance' and (v_row.status <> 'queued' or v_row.attempt_count <> 0) then
      return jsonb_build_object('claimed', false, 'status', v_row.status);
    end if;
  end if;
  if v_row.status in ('queued', 'failed')
     or (v_row.status = 'submitted' and v_row.last_attempt_at is not null and v_row.last_attempt_at < p_now - make_interval(secs => greatest(p_stale_seconds, 0))) then
    update acc_zatca_submissions set status = 'submitted', failure_kind = null, attempt_count = attempt_count + 1, last_attempt_at = p_now,
        next_attempt_at = null, updated_at = now()
      where id = p_id returning * into v_row;
    return jsonb_build_object('claimed', true, 'submission', to_jsonb(v_row));
  end if;
  return jsonb_build_object('claimed', false, 'status', v_row.status);
end $$;

commit;
