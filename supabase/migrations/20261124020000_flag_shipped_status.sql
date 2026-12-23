-- "Shipped": a flags-only design status, set when Prestige enters a tracking number on their
-- landing page (prestige-download edge function -> prestige_set_flag_tracking below).
--   approved / sent_to_print --(tracking saved)--> shipped
--   shipped --(tracking removed)--> sent_to_print  ("Ordered" in the flags pipeline)
-- Editing the number just rewrites projects.flag_tracking_number; the existing
-- sync_pipedrive_flag_tracking trigger pushes it to the deal. The status move reaches Pipedrive
-- through the usual admin_actions trigger -> move-deal, so a 'shipped' row must be mapped to the
-- Shipped stage in Pipedrive settings (pipedrive_stage_map) before it moves anything.
-- Hole signs never use this status.

alter table public.flag_config drop constraint if exists flag_config_status_check;
alter table public.flag_config add constraint flag_config_status_check
  check (status in ('draft','submitted','needs_changes','proof_sent','approved','sent_to_print','shipped'));

alter table public.pipedrive_stage_map drop constraint if exists pipedrive_stage_map_studio_status_check;
alter table public.pipedrive_stage_map add constraint pipedrive_stage_map_studio_status_check
  check (studio_status in ('not_started','draft','submitted','needs_changes','proof_sent','approved','sent_to_print','shipped'));

-- Order Summary PDF stored next to the zip so the landing page can link to it (null = none kept).
alter table public.prestige_orders add column if not exists summary_path text;

-- Prestige's landing page is public (the order id is the credential), so this is callable only by
-- the edge function's service role. Blank/null removes the number.
create or replace function public.prestige_set_flag_tracking(target_project_id uuid, tracking text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tracking text := nullif(btrim(tracking), '');
  current_status text;
  new_status text;
begin
  select status into current_status from public.flag_config where project_id = target_project_id for update;
  if current_status is null then
    raise exception 'no flags design found for project %', target_project_id;
  end if;

  update public.projects set flag_tracking_number = v_tracking where id = target_project_id;

  new_status := current_status;
  if v_tracking is not null and current_status in ('approved', 'sent_to_print') then
    new_status := 'shipped';
  elsif v_tracking is null and current_status = 'shipped' then
    new_status := 'sent_to_print';
  end if;

  if new_status <> current_status then
    perform set_config('app.allow_design_status_change', 'true', true);
    update public.flag_config set status = new_status, updated_at = now() where project_id = target_project_id;
    insert into public.admin_actions (admin_id, admin_email, project_id, product_type, action, note)
    values (null, null, target_project_id, 'flags',
            case when new_status = 'shipped' then 'prestige_shipped' else 'prestige_unshipped' end,
            case when new_status = 'shipped' then 'Tracking # added by Prestige: ' || v_tracking else 'Tracking # removed by Prestige' end);
  end if;

  return new_status;
end;
$$;

revoke all on function public.prestige_set_flag_tracking(uuid, text) from public, anon, authenticated;
grant execute on function public.prestige_set_flag_tracking(uuid, text) to service_role;

-- A shipped design can still be "resent" to Prestige: same as sent_to_print, but it stays shipped
-- (same function as 20261015010000, which only allowed approved/sent_to_print).
create or replace function public.admin_mark_design_sent_to_print(
  target_project_id uuid,
  target_product_type text,
  storage_path text default null,
  note text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  current_status text;
  caller_email text;
  combined_note text;
begin
  if not public.is_staff_or_admin() then
    raise exception 'only staff or admin can mark a design sent to print';
  end if;

  if target_product_type = 'flags' then
    select status into current_status from public.flag_config where project_id = target_project_id for update;
  elsif target_product_type = 'hole-signs' then
    select status into current_status from public.hole_sign_config where project_id = target_project_id for update;
  else
    raise exception 'invalid product_type %', target_product_type;
  end if;

  if current_status is null then
    raise exception 'no % design found for project %', target_product_type, target_project_id;
  end if;

  if current_status not in ('approved', 'sent_to_print')
     and not (current_status = 'shipped' and target_product_type = 'flags') then
    raise exception 'cannot mark % design sent to print from status %', target_product_type, current_status;
  end if;

  if current_status <> 'shipped' then
    perform set_config('app.allow_design_status_change', 'true', true);

    if target_product_type = 'flags' then
      update public.flag_config set status = 'sent_to_print', updated_at = now() where project_id = target_project_id;
    else
      update public.hole_sign_config set status = 'sent_to_print', updated_at = now() where project_id = target_project_id;
    end if;
  end if;

  select email into caller_email from public.profiles where id = auth.uid();

  combined_note := note;
  if storage_path is not null then
    combined_note := case
      when combined_note is not null then combined_note || ' — print-sheets object: ' || storage_path
      else 'print-sheets object: ' || storage_path
    end;
  end if;

  insert into public.admin_actions (admin_id, admin_email, project_id, product_type, action, note)
  values (auth.uid(), caller_email, target_project_id, target_product_type, 'sent_to_print', combined_note);
end;
$$;

revoke all on function public.admin_mark_design_sent_to_print(uuid, text, text, text) from public;
grant execute on function public.admin_mark_design_sent_to_print(uuid, text, text, text) to authenticated;

-- Access token for the public Prestige line-up page (/prestige-schedule?key=<token>). One row;
-- staff read it (to copy the link), nobody writes it from the client. Rotate by updating the row.
create table if not exists public.prestige_portal (
  id boolean primary key default true check (id),
  schedule_token uuid not null default gen_random_uuid()
);
insert into public.prestige_portal (id) values (true) on conflict (id) do nothing;
alter table public.prestige_portal enable row level security;
create policy "prestige_portal staff select" on public.prestige_portal
  for select to authenticated using (public.is_staff_or_admin());
