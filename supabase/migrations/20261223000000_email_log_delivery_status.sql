-- Delivery tracking for email_log. message_id is SendGrid's X-Message-Id from the
-- send response; sendgrid-events matches it against each event's sg_message_id and
-- records what happened after SendGrid accepted the message.
alter table public.email_log
  add column if not exists message_id text,
  add column if not exists delivery_status text
    check (delivery_status in ('delivered', 'deferred', 'bounced', 'dropped', 'blocked')),
  add column if not exists delivery_detail text,
  add column if not exists delivery_updated_at timestamptz;

create index if not exists email_log_message_idx on public.email_log (message_id) where message_id is not null;
create index if not exists email_log_created_idx on public.email_log (created_at desc);
