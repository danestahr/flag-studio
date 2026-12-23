-- Push order_intakes.approval_deadline to the linked Pipedrive deals' "Artwork Approval Date" field.
--
-- approval_deadline is derived by the BEFORE trigger order_intakes_approval_deadline from
-- event_date + country, so this AFTER trigger fires whenever the computed value changes (and on
-- insert). It POSTs { action: 'set-approval-date', projectId } to the `pipedrive` edge function,
-- which reads the date from the DB itself. Same Vault config and guarantees as
-- 20261117010000_pipedrive_status_sync_trigger.sql: no-op without the Vault secrets, never
-- blocks or fails the intake write, async after COMMIT, no HTTP call for unlinked projects.

create or replace function public.sync_pipedrive_approval_date() returns trigger
  language plpgsql
  security definer
  set search_path = public, vault, net
  as $$
declare
  v_url text;
  v_key text;
  v_linked boolean;
begin
  if new.project_id is null then return new; end if;
  if tg_op = 'UPDATE' and new.approval_deadline is not distinct from old.approval_deadline then
    return new;
  end if;

  begin
    select (pipedrive_flags_deal_id is not null or pipedrive_hs_deal_id is not null)
      into v_linked from public.projects where id = new.project_id;
    if not coalesce(v_linked, false) then return new; end if;

    select decrypted_secret into v_url from vault.decrypted_secrets where name = 'pipedrive_function_url';
    select decrypted_secret into v_key from vault.decrypted_secrets where name = 'service_role_key';
    if v_url is null or v_key is null then return new; end if;

    perform net.http_post(
      url := v_url,
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
      body := jsonb_build_object('action', 'set-approval-date', 'projectId', new.project_id)
    );
  exception when others then
    raise warning 'pipedrive approval-date trigger failed for project %: %', new.project_id, sqlerrm;
  end;

  return new;
end;
$$;

revoke all on function public.sync_pipedrive_approval_date() from public, anon, authenticated;

drop trigger if exists sync_pipedrive_approval_date on public.order_intakes;
create trigger sync_pipedrive_approval_date
  after insert or update on public.order_intakes
  for each row execute function public.sync_pipedrive_approval_date();
