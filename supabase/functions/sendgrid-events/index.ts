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
const LOOKUP_TIMEOUT_MS = 4000;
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

// Records the outcome on the matching email_log row, for every kind of email.
// sg_message_id is the send response's x-message-id plus a suffix after the first
// dot. Emails that aren't logged (e.g. password resets) match no row.
async function recordEmailLog(e: SgEvent): Promise<void> {
  const status = STATUS_BY_EVENT[String(e.event)];
  const messageId = String(e.sg_message_id ?? '').split('.')[0];
  if (!status || !/^[\w-]+$/.test(messageId)) return;
  // `deferred` never overwrites a final outcome (events can arrive out of order).
  const guard = status === 'deferred' ? '&or=(delivery_status.is.null,delivery_status.eq.deferred)' : '';
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/email_log?message_id=eq.${messageId}${guard}`, {
      method: 'PATCH',
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({
        delivery_status: status,
        delivery_detail: status === 'delivered' ? null : `${e.status ?? ''} ${String(e.reason ?? e.response ?? '')}`.trim().slice(0, 1000) || null,
        delivery_updated_at: new Date(e.timestamp ? e.timestamp * 1000 : Date.now()).toISOString(),
      }),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (!res.ok) console.error('email_log delivery update failed', res.status, await res.text());
  } catch (err) {
    console.error('email_log delivery update threw', err);
  }
}

const UUID = /^[0-9a-f-]{36}$/i;

async function selectOne(query: string): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${query}&limit=1`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`lookup failed ${res.status}: ${await res.text()}`);
  return (await res.json())[0];
}

// pd() takes no abort signal, so give up on it by racing a timer.
function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: number | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('lookup timed out')), LOOKUP_TIMEOUT_MS);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

function centralTime(value: string | number): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-US', {
    timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
}

// in_hand_date is a plain date, so format it in UTC to keep the same day.
function plainDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
}

// Only link to https (or localhost for test sends) origins.
function projectLink(e: SgEvent): string {
  if (!e.project_id || !UUID.test(e.project_id)) return '';
  try {
    const u = new URL(e.origin || Deno.env.get('APP_URL') || '');
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return '';
    return `${u.origin}/project?project=${e.project_id}`;
  } catch {
    return '';
  }
}

// What the alert shows about the order. Every lookup is best-effort and time-limited:
// a slow or failing database or Pipedrive must not stop a bounce alert from going out.
async function orderContext(e: SgEvent): Promise<{ projectName: string; lines: [string, string][] }> {
  let projectName = '';
  let dealName = 'Unknown';
  let order: any;
  if (e.project_id && UUID.test(e.project_id)) {
    try {
      const project = await selectOne(`projects?id=eq.${e.project_id}&select=name,pipedrive_flags_deal_id`);
      projectName = clean(project?.name) ?? '';
      if (project) dealName = 'None linked';
      const dealId = project?.pipedrive_flags_deal_id;
      if (dealId) {
        dealName = `Deal #${dealId} (name unavailable)`;
        dealName = clean((await withTimeout(pd(`deals/${dealId}`)))?.data?.title) ?? dealName;
      }
    } catch (err) {
      console.error('project/deal lookup failed', err);
    }
  }
  if (e.order_id && UUID.test(e.order_id)) {
    try {
      order = await selectOne(`prestige_orders?id=eq.${e.order_id}&select=filename,flag_count,variation_count,in_hand_date`);
    } catch (err) {
      console.error('order lookup failed', err);
    }
  }

  const lines: [string, string][] = [
    ['Project', projectName || 'Unknown project'],
    ['Pipedrive deal', dealName],
  ];
  if (order?.filename) lines.push(['File', order.filename]);
  if (order?.flag_count != null) lines.push(['Flags', `${order.flag_count} (${order.variation_count ?? 0} variations)`]);
  if (order?.in_hand_date) lines.push(['In-hand date', plainDate(order.in_hand_date)]);
  // Send time comes from the message itself: prestige_orders.sent_at is overwritten on every resend.
  const sent = e.sent_at ? centralTime(e.sent_at) : '';
  if (sent) lines.push(['Sent', sent]);
  const eventAt = e.timestamp ? centralTime(e.timestamp * 1000) : '';
  if (eventAt) lines.push(['Event time', eventAt]);
  if (e.event !== 'delivered' && e.status) lines.push(['Status', e.status]);
  return { projectName, lines };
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
  origin?: string;     // app origin at send time, for the project link
  sent_at?: string;    // when this particular message was sent
  sg_message_id?: string;
  response?: string;   // the receiving server's reply (deferred/delivered)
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

  for (const e of events) await recordEmailLog(e);

  const tracked = events.filter(e => e.kind === PRESTIGE_KIND && TRACKED_EVENTS.has(String(e.event)));
  for (const e of tracked) {
    await recordDelivery(e);
    const ok = e.event === 'delivered';
    const reason = String(e.reason ?? '').slice(0, 2000);
    await logEmail({
      kind: `${PRESTIGE_KIND}-${e.event}`, projectId: e.project_id, recipient: String(e.email ?? ''),
      ok, error: ok ? undefined : `${e.status ?? ''} ${reason}`.trim(),
    });

    const { projectName, lines } = await orderContext(e);
    const projectUrl = projectLink(e);
    const suffix = projectName ? `: ${projectName}` : '';
    const subject = ok
      ? `Prestige order email delivered${suffix}`
      : `ACTION NEEDED: Prestige order email was NOT delivered (${e.event})${suffix}`;
    const html = wrapEmailHtml({
      title: ok ? 'Prestige order delivered' : 'Prestige order not delivered',
      bodyHtml: `<p style="margin:0 0 16px;color:#333;font-size:15px;line-height:1.6;">
      ${ok
        ? `The flag order email was <strong>delivered</strong> to <strong>${esc(String(e.email ?? ''))}</strong>.`
        : `The flag order email to <strong>${esc(String(e.email ?? ''))}</strong> was <strong>${esc(String(e.event))}</strong> and Prestige has not received it. Send it another way (or ask them to allowlist the sender) so the order isn't missed.`}
    </p>
    <p style="margin:0 0 16px;color:#333;font-size:14px;line-height:1.6;">
      ${lines.map(([k, v]) => `<strong>${esc(k)}:</strong> ${esc(v)}`).join('<br>\n      ')}
    </p>
    ${reason ? `<p style="margin:0;padding:12px;background:#f6f6f6;border-radius:6px;color:#555;font-size:13px;line-height:1.5;word-break:break-word;">${esc(reason)}</p>` : ''}
    ${projectUrl ? `${ctaButton(esc(projectUrl), 'View Project', false)}${linkFallback(esc(projectUrl))}` : ''}`,
    });
    const details = `${lines.map(([k, v]) => `${k}: ${v}`).join('\n')}${projectUrl ? `\nView project: ${projectUrl}` : ''}`;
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
    const alertError = res.ok ? undefined : await res.text();
    await logEmail({
      kind: 'prestige-delivery-alert', projectId: e.project_id, recipient: ALERT_TO,
      ok: res.ok, httpStatus: res.status, error: alertError, messageId: res.headers.get('x-message-id'),
    });
    if (!res.ok) {
      console.error('alert send failed', res.status, alertError);
      // Non-2xx makes SendGrid retry the batch, so the alert isn't lost.
      return new Response('Alert failed', { status: 500 });
    }
  }
  return new Response('ok', { status: 200 });
});
