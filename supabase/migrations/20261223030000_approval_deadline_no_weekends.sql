-- An approval deadline never falls on a weekend: one that would land on Saturday or
-- Sunday moves to the Friday before. Mirrors calcApprovalDeadline() in
-- src/intake-shared.js and the copies in the edge functions.
--
-- Existing deadlines are left as they are: there is deliberately no backfill, and
-- the trigger now recalculates only when the event date or country actually changes
-- (re-saving an order writes both columns even when they are the same).

create or replace function "public"."compute_approval_deadline"("p_event_date" date, "p_country" text)
returns date
language sql
immutable
as $$
  select d - case extract(dow from d)::int when 6 then 1 when 0 then 2 else 0 end
  from (
    select (p_event_date - case extract(dow from p_event_date)::int
        when 6 then 1
        when 0 then 2
        when 1 then 3
        else 0
      end) - 17 - case when p_country = 'CA' then 7 else 0 end as d
  ) s;
$$;

create or replace function "public"."order_intakes_set_approval_deadline"()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'UPDATE'
     and new.event_date is not distinct from old.event_date
     and new.country is not distinct from old.country then
    return new;
  end if;
  new.approval_deadline := public.compute_approval_deadline(new.event_date, new.country);
  return new;
end;
$$;
