-- Staff can attach a note to a proof. It is shown in the proof email and on
-- review.html, so it lives on the design row (flags and hole signs are
-- independent). In admin_send_design_proof(): note = null keeps the current
-- note (the "Update" button), '' clears it. After requested changes the old
-- note no longer applies, so null clears it then.
alter table public.flag_config add column if not exists proof_note text;
alter table public.hole_sign_config add column if not exists proof_note text;

-- The note goes out under the designer's name, so owners (who can otherwise write
-- their own design row) must not be able to set it. Only a function that sets the
-- same session flag used for status changes may write it.
create or replace function public.prevent_proof_note_write() returns trigger
  language plpgsql
  as $$
begin
  if new.proof_note is distinct from (case when tg_op = 'UPDATE' then old.proof_note end)
     and coalesce(current_setting('app.allow_design_status_change', true), 'false') <> 'true' then
    raise exception 'proof_note cannot be changed directly';
  end if;
  return new;
end;
$$;

drop trigger if exists prevent_flag_config_proof_note_write on public.flag_config;
create trigger prevent_flag_config_proof_note_write
  before insert or update on public.flag_config
  for each row execute function public.prevent_proof_note_write();

drop trigger if exists prevent_hole_sign_config_proof_note_write on public.hole_sign_config;
create trigger prevent_hole_sign_config_proof_note_write
  before insert or update on public.hole_sign_config
  for each row execute function public.prevent_proof_note_write();

-- Replaced rather than overloaded: two signatures would make the existing
-- two-argument RPC call ambiguous.
drop function public.admin_send_design_proof(uuid, text);

create function public.admin_send_design_proof(target_project_id uuid, target_product_type text, note text default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  current_status text;
  existing_token text;
  caller_email text;
  final_token text;
  new_note text := nullif(btrim(left(note, 2000)), '');
begin
  if not public.is_staff_or_admin() then
    raise exception 'only staff or admin can send a proof';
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

  if current_status not in ('submitted', 'needs_changes', 'proof_sent') then
    raise exception 'cannot send proof for % design from status %', target_product_type, current_status;
  end if;

  select share_token into existing_token from public.projects where id = target_project_id for update;
  final_token := coalesce(existing_token, gen_random_uuid()::text);

  update public.projects
  set share_token = final_token, proof_shared_at = now()
  where id = target_project_id;

  perform set_config('app.allow_design_status_change', 'true', true);

  if target_product_type = 'flags' then
    update public.flag_config
    set status = 'proof_sent', updated_at = now(),
        proof_note = case when note is null and current_status <> 'needs_changes' then proof_note else new_note end
    where project_id = target_project_id;
  else
    update public.hole_sign_config
    set status = 'proof_sent', updated_at = now(),
        proof_note = case when note is null and current_status <> 'needs_changes' then proof_note else new_note end
    where project_id = target_project_id;
  end if;

  select email into caller_email from public.profiles where id = auth.uid();

  insert into public.admin_actions (admin_id, admin_email, project_id, product_type, action, note)
  values (auth.uid(), caller_email, target_project_id, target_product_type, 'admin_send_proof', new_note);

  return final_token;
end;
$$;

revoke all on function public.admin_send_design_proof(uuid, text, text) from public;
grant execute on function public.admin_send_design_proof(uuid, text, text) to authenticated;
