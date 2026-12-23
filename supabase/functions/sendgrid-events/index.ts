import { logEmail } from '../_shared/email-log.ts';
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { wrapEmailHtml, ctaButton, esc } from '../_shared/email-layout.ts';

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
}

// Project name + order details for the alert body. Best-effort: a lookup
// failure just yields a plainer email, never a lost alert.
interface OrderInfo { projectName: string; filename: string; flagCount: number; variationCount: number; inHand: string; sentAt: string }
async function loadOrderInfo(e: SgEvent): Promise<Partial<OrderInfo>> {
  const headers = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
  const out: Partial<OrderInfo> = {};
  try {
    if (e.project_id && /^[0-9a-f-]{36}$/i.test(e.project_id)) {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/projects?id=eq.${e.project_id}&select=name&limit=1`, { headers });
      if (r.ok) out.projectName = (await r.json())[0]?.name;
    }
    if (e.order_id && /^[0-9a-f-]{36}$/i.test(e.order_id)) {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/prestige_orders?id=eq.${e.order_id}&select=filename,flag_count,variation_count,in_hand_date,sent_at&limit=1`, { headers });
      if (r.ok) {
        const o = (await r.json())[0];
        if (o) Object.assign(out, { filename: o.filename, flagCount: o.flag_count, variationCount: o.variation_count, inHand: o.in_hand_date ?? '', sentAt: o.sent_at ?? '' });
      }
    }
  } catch (err) { console.error('order info lookup failed', err); }
  return out;
}

// Only link to https (or localhost for test sends) origins.
function projectLink(e: SgEvent): string {
  const base = e.origin || Deno.env.get('APP_URL') || '';
  try {
    const u = new URL(base);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return '';
    return e.project_id ? `${u.origin}/project?project=${encodeURIComponent(e.project_id)}` : '';
  } catch { return ''; }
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

    const info = await loadOrderInfo(e);
    const link = projectLink(e);
    const projLabel = info.projectName || e.project_id || 'unknown';
    const detailLines: [string, string][] = [
      ['Project', projLabel],
      ...(info.filename ? [['File', info.filename] as [string, string]] : []),
      ...(info.flagCount != null ? [['Flags', `${info.flagCount} (${info.variationCount ?? 0} variations)`] as [string, string]] : []),
      ...(info.inHand ? [['In-hand date', info.inHand] as [string, string]] : []),
      ...(info.sentAt ? [['Sent', info.sentAt] as [string, string]] : []),
      ['Event time', ''],
    ];
    const when = e.timestamp ? new Date(e.timestamp * 1000).toISOString() : new Date().toISOString();
    detailLines[detailLines.length - 1][1] = when;
    const subject = ok
      ? `Prestige order delivered: ${projLabel}`
      : `ACTION NEEDED: Prestige order NOT delivered (${e.event}): ${projLabel}`;
    const html = wrapEmailHtml({
      title: ok ? 'Prestige order delivered' : 'Prestige order not delivered',
      bodyHtml: `<p style="margin:0 0 16px;color:#333;font-size:15px;line-height:1.6;">
      ${ok
        ? `The flag order email was <strong>delivered</strong> to <strong>${esc(String(e.email ?? ''))}</strong>.`
        : `The flag order email to <strong>${esc(String(e.email ?? ''))}</strong> was <strong>${esc(String(e.event))}</strong> and Prestige has not received it. Send it another way (or ask them to allowlist the sender) so the order isn't missed.`}
    </p>
    <p style="margin:0 0 8px;color:#333;font-size:14px;line-height:1.6;">
      ${detailLines.map(([k, v]) => `<strong>${esc(k)}:</strong> ${esc(v)}`).join('<br>\n      ')}<br>
      <strong>Status:</strong> ${esc(String(e.status ?? ''))}
    </p>
    ${link ? ctaButton(esc(link), 'View Project', false) : ''}
    ${reason ? `<p style="margin:0;padding:12px;background:#f6f6f6;border-radius:6px;color:#555;font-size:13px;line-height:1.5;word-break:break-word;">${esc(reason)}</p>` : ''}`,
    });
    const text = ok
      ? `The Prestige order email was delivered to ${e.email}.\n\n${detailLines.map(([k, v]) => `${k}: ${v}`).join('\n')}${link ? `\n\nProject: ${link}` : ''}`
      : `The Prestige order email to ${e.email} was ${e.event} and was NOT delivered.\n\n${detailLines.map(([k, v]) => `${k}: ${v}`).join('\n')}\nStatus: ${e.status ?? ''}\nReason: ${reason}${link ? `\n\nProject: ${link}` : ''}\n\nSend the order another way or ask them to allowlist the sender.`;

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
