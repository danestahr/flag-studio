-- projects.flag_tracking_number: carrier tracking number for the flags shipment, pushed to the
-- flags deal's "Flag Tracking #" Pipedrive field (edge function action `set-flag-tracking`,
-- secret PIPEDRIVE_FLAG_TRACKING_FIELD). Staff/service-role write only: a trigger blocks
-- customer owners from changing it (their project update RLS would otherwise allow it).
-- Same Vault config and guarantees as 20261124000000_pipedrive_approval_date_sync.sql.

alter table public.projects add column if not exists "flag_tracking_number" text;

create or replace function public.prevent_flag_tracking_self_update() returns trigger
  language plpgsql
  security definer
  set search_path = public
  as $$
begin
  if new.flag_tracking_number is distinct from old.flag_tracking_number
     and auth.uid() is not null
     and not public.is_staff_or_admin() then
    raise exception 'Tracking number can only be changed by staff' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists prevent_flag_tracking_self_update on public.projects;
create trigger prevent_flag_tracking_self_update
  before update on public.projects
  for each row execute function public.prevent_flag_tracking_self_update();

create or replace function public.sync_pipedrive_flag_tracking() returns trigger
  language plpgsql
  security definer
  set search_path = public, vault, net
  as $$
declare
  v_url text;
  v_key text;
begin
  if new.pipedrive_flags_deal_id is null
     or new.flag_tracking_number is not distinct from old.flag_tracking_number then
    return new;
  end if;

  begin
    select decrypted_secret into v_url from vault.decrypted_secrets where name = 'pipedrive_function_url';
    select decrypted_secret into v_key from vault.decrypted_secrets where name = 'service_role_key';
    if v_url is null or v_key is null then return new; end if;

    perform net.http_post(
      url := v_url,
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
      body := jsonb_build_object('action', 'set-flag-tracking', 'projectId', new.id)
    );
  exception when others then
    raise warning 'pipedrive flag tracking trigger failed for project %: %', new.id, sqlerrm;
  end;

  return new;
end;
$$;

revoke all on function public.sync_pipedrive_flag_tracking() from public, anon, authenticated;

drop trigger if exists sync_pipedrive_flag_tracking on public.projects;
create trigger sync_pipedrive_flag_tracking
  after update on public.projects
  for each row execute function public.sync_pipedrive_flag_tracking();
