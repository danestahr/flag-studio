-- Approval reminders: an unfinished order form must not trigger a reminder once
-- any design on the project has been approved (or sent to print / shipped).
-- Staff can take a project to approval without the form ever being finalised
-- (submitted_at stays null), and those customers were being told their approval
-- was still due. order_complete now means "nothing left to do on the order".
--
-- Also reports which design has a proof waiting, so the email can name it.
-- The return type changes, so the function is dropped and recreated.
drop function "public"."approval_reminder_candidates"();

create function "public"."approval_reminder_candidates"()
returns table(
  "project_id" uuid, "event_name" text, "contact_name" text, "contact_email" text,
  "approval_deadline" date, "days_left" integer, "threshold" integer, "share_token" text,
  "order_complete" boolean, "has_logos" boolean, "proof_sent" boolean,
  "flags_proof_sent" boolean, "hole_signs_proof_sent" boolean
)
language sql
security definer
set search_path = public
as $$
  with due as (
    select oi.project_id, oi.event_name, oi.contact_name, oi.contact_email,
           oi.approval_deadline, p.share_token,
           (oi.submitted_at is not null
            or exists (select 1 from public.flag_config fc where fc.project_id = oi.project_id
                       and fc.status in ('approved', 'sent_to_print', 'shipped'))
            or exists (select 1 from public.hole_sign_config hc where hc.project_id = oi.project_id
                       and hc.status in ('approved', 'sent_to_print'))) as order_complete,
           exists (select 1 from public.project_logos pl where pl.project_id = oi.project_id) as has_logos,
           exists (select 1 from public.flag_config fc
                   where fc.project_id = oi.project_id and fc.status = 'proof_sent') as flags_proof_sent,
           exists (select 1 from public.hole_sign_config hc
                   where hc.project_id = oi.project_id and hc.status = 'proof_sent') as hole_signs_proof_sent,
           (oi.approval_deadline - current_date) as days_left
    from public.order_intakes oi
    join public.projects p on p.id = oi.project_id
    where oi.approval_deadline is not null
      and (oi.approval_deadline - current_date) in (3, 7, 14, 30, 45)
      and nullif(oi.contact_email, '') is not null
  )
  select d.project_id, d.event_name, d.contact_name, d.contact_email,
         d.approval_deadline, d.days_left::int, d.days_left::int, d.share_token,
         d.order_complete, d.has_logos, (d.flags_proof_sent or d.hole_signs_proof_sent),
         d.flags_proof_sent, d.hole_signs_proof_sent
  from due d
  where (
      not d.order_complete
      or ((d.flags_proof_sent or d.hole_signs_proof_sent) and d.share_token is not null)
      or (not d.has_logos and public.project_has_unlocked_design(d.project_id))
    )
    and not exists (select 1 from public.approval_reminders_sent s
                    where s.project_id = d.project_id and s.days_before = d.days_left);
$$;

revoke all on function "public"."approval_reminder_candidates"() from public, anon, authenticated;
grant execute on function "public"."approval_reminder_candidates"() to "service_role";
