import { logEmail } from '../_shared/email-log.ts';
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { wrapEmailHtml, ctaButton, linkFallback, esc } from '../_shared/email-layout.ts';
import { pd, clean } from '../_shared/pipedrive-deal-info.ts';

// SendGrid Event Webhook receiver. SendGrid returns 202 the moment it accepts a
// message, so a rejection by the recipient's server (e.g. Prestige's 554 5.7.1
// dns_rbl block) only shows up later as a `bounce`/`dropped` event. This turns
// those events for the Prestige order email into an internal alert, and a
// `delivered` event into a confirmation so we know it actually arrived.
//
// Deploy with --no-verify-jwt (SendGrid can't send a Supabase JWT) and set the
// Event Webhook URL to  <project>/functions/v1/sendgrid-events?token=<SENDGRID_WEBHOOK_TOKEN>
// with Delivered, Deferred, Bounced and Dropped ticked. Auth is that shared token.

const SENDGRID_API_KEY = Deno.env.get('SENDGRID_API_KEY_2') ?? Deno.env.get('SENDGRID_API_KEY')!;
const WEBHOOK_TOKEN = Deno.env.get('SENDGRID_WEBHOOK_TOKEN');
const FROM_EMAIL = 'design@gsds.space';
const FROM_NAME = 'Design Studio';
const ALERT_TO = 'design@gsds.space';
const PRESTIGE_KIND = 'prestige-order';
// Problems need action; `delivered` is the success confirmation. `deferred` is
// SendGrid's temporary failure (it keeps retrying), flagged early so a stuck
// send isn't a surprise. processed/open/click are ignored as noise.
const PROBLEM_EVENTS = new Set(['bounce', 'dropped', 'deferred', 'blocked']);
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const APP_URL = Deno.env.get('APP_URL')?.replace(/\/$/, '');
const STATUS_BY_EVENT: Record<string, string> = {
  delivered: 'delivered', deferred: 'deferred', bounce: 'bounced', dropped: 'dropped', blocked: 'blocked',
};

// Mirrors the event onto prestige_orders so the app can show delivered/bounced.
// `deferred` never overwrites a terminal state (events can arrive out of order).
async function recordDelivery(e: SgEvent): Promise<void> {
  const status = STATUS_BY_EVENT[String(e.event)];
  if (!status || !e.order_id || !/^[0-9a-f-]{36}$/i.test(e.order_id)) return;
  const detail = status === 'delivered' ? null : `${e.status ?? ''} ${String(e.reason ?? '')}`.trim().slice(0, 1000) || null;
  const guard = status === 'deferred' ? '&delivery_status=in.(pending,deferred)' : '';
  const res = await fetch(`${SUPABASE_URL}/rest/v1/prestige_orders?id=eq.${e.order_id}${guard}`, {
    method: 'PATCH',
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({
      delivery_status: status, delivery_detail: detail,
      delivery_updated_at: e.timestamp ? new Date(e.timestamp * 1000).toISOString() : new Date().toISOString(),
    }),
  });
  if (!res.ok) console.error('delivery status update failed', res.status, await res.text());
}

const TRACKED_EVENTS = new Set([...PROBLEM_EVENTS, 'delivered']);

const UUID = /^[0-9a-f-]{36}$/i;

async function selectOne(query: string): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${query}&limit=1`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  });
  if (!res.ok) throw new Error(`lookup failed ${res.status}: ${await res.text()}`);
  return (await res.json())[0];
}

// What the alert shows about the order. Every lookup is best-effort: a database or
// Pipedrive hiccup must not stop a bounce alert from going out.
async function orderContext(e: SgEvent): Promise<{ projectName: string; dealName: string; sentAt: string; projectUrl: string }> {
  const out = { projectName: 'Unknown project', dealName: 'None linked', sentAt: 'Unknown', projectUrl: '' };
  let sent: string | undefined;
  if (e.project_id && UUID.test(e.project_id)) {
    if (APP_URL) out.projectUrl = `${APP_URL}/project?project=${e.project_id}`;
    try {
      const project = await selectOne(`projects?id=eq.${e.project_id}&select=name,pipedrive_flags_deal_id`);
      if (project?.name) out.projectName = project.name;
      const dealId = project?.pipedrive_flags_deal_id;
      if (dealId) {
        out.dealName = `Deal #${dealId} (name unavailable)`;
        out.dealName = clean((await pd(`deals/${dealId}`))?.data?.title) ?? out.dealName;
      }
    } catch (err) {
      console.error('project/deal lookup failed', err);
    }
  }
  if (e.order_id && UUID.test(e.order_id)) {
    try {
      sent = (await selectOne(`prestige_orders?id=eq.${e.order_id}&select=sent_at`))?.sent_at;
    } catch (err) {
      console.error('sent_at lookup failed', err);
    }
  }
  // The event's own timestamp is the fallback when the order row has no send time.
  const when = sent ? new Date(sent) : e.timestamp ? new Date(e.timestamp * 1000) : null;
  if (when) {
    out.sentAt = when.toLocaleString('en-US', {
      timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    });
  }
  return out;
}

interface SgEvent {
  event?: string;
  email?: string;
  reason?: string;
  status?: string;
  timestamp?: number;
  kind?: string;       // custom_args set in send-prestige-order
  project_id?: string;
  order_id?: string;
}

serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (!WEBHOOK_TOKEN || new URL(req.url).searchParams.get('token') !== WEBHOOK_TOKEN) {
    return new Response('Unauthorized', { status: 401 });
  }

  let events: SgEvent[];
  try {
    const body = await req.json();
    events = Array.isArray(body) ? body : [];
  } catch {
    return new Response('Bad request', { status: 400 });
  }

  const tracked = events.filter(e => e.kind === PRESTIGE_KIND && TRACKED_EVENTS.has(String(e.event)));
  for (const e of tracked) {
    await recordDelivery(e);
    const ok = e.event === 'delivered';
    const reason = String(e.reason ?? '').slice(0, 2000);
    await logEmail({
      kind: `${PRESTIGE_KIND}-${e.event}`, projectId: e.project_id, recipient: String(e.email ?? ''),
      ok, error: ok ? undefined : `${e.status ?? ''} ${reason}`.trim(),
    });

    const { projectName, dealName, sentAt, projectUrl } = await orderContext(e);
    const subject = ok
      ? 'Prestige order email delivered'
      : `ACTION NEEDED: Prestige order email was NOT delivered (${e.event})`;
    const html = wrapEmailHtml({
      title: ok ? 'Prestige order delivered' : 'Prestige order not delivered',
      bodyHtml: `<p style="margin:0 0 16px;color:#333;font-size:15px;line-height:1.6;">
      ${ok
        ? `The flag order email was <strong>delivered</strong> to <strong>${esc(String(e.email ?? ''))}</strong>.`
        : `The flag order email to <strong>${esc(String(e.email ?? ''))}</strong> was <strong>${esc(String(e.event))}</strong> and Prestige has not received it. Send it another way (or ask them to allowlist the sender) so the order isn't missed.`}
    </p>
    <p style="margin:0 0 16px;color:#333;font-size:14px;line-height:1.6;">
      <strong>Project:</strong> ${esc(projectName)}<br>
      <strong>Pipedrive deal:</strong> ${esc(dealName)}<br>
      <strong>Sent:</strong> ${esc(sentAt)}
    </p>
    ${reason ? `<p style="margin:0;padding:12px;background:#f6f6f6;border-radius:6px;color:#555;font-size:13px;line-height:1.5;word-break:break-word;">${esc(reason)}</p>` : ''}
    ${projectUrl ? `${ctaButton(esc(projectUrl), 'View Project', false)}${linkFallback(esc(projectUrl))}` : ''}`,
    });
    const details = `Project: ${projectName}\nPipedrive deal: ${dealName}\nSent: ${sentAt}${projectUrl ? `\nView project: ${projectUrl}` : ''}`;
    const text = ok
      ? `The Prestige order email was delivered to ${e.email}.\n\n${details}`
      : `The Prestige order email to ${e.email} was ${e.event} and was NOT delivered.\n\n${details}\nReason: ${reason}\n\nSend the order another way or ask them to allowlist the sender.`;

    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: ALERT_TO }] }],
        from: { email: FROM_EMAIL, name: FROM_NAME },
        subject,
        content: [{ type: 'text/plain', value: text }, { type: 'text/html', value: html }],
      }),
    });
    if (!res.ok) {
      console.error('alert send failed', res.status, await res.text());
      // Non-2xx makes SendGrid retry the batch, so the alert isn't lost.
      return new Response('Alert failed', { status: 500 });
    }
  }
  return new Response('ok', { status: 200 });
});
