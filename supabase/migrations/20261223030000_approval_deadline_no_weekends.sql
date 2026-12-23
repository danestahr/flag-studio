-- An approval deadline never falls on a weekend: one that would land on Saturday or
-- Sunday moves to the Friday before. Mirrors calcApprovalDeadline() in
-- src/intake-shared.js and the copies in the edge functions.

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

update "public"."order_intakes"
  set approval_deadline = public.compute_approval_deadline(event_date, country)
  where approval_deadline is distinct from public.compute_approval_deadline(event_date, country);
