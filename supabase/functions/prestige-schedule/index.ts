import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';

import { inHandDateIso, isRush } from '../_shared/prestige-dates.ts';

// Public line-up of flag projects for Prestige (no login). Access is the unguessable
// prestige_portal.schedule_token, passed as { key }. Read-only; each row links to that
// project's landing page (/prestige-download?id=<order id>) once an order has been sent.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Statuses Prestige cares about.
const SENT = ['sent_to_print', 'shipped'];
const AFTER_APPROVAL = ['approved', 'sent_to_print', 'shipped'];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-client-info',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] : v) ?? null;

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  try {
    const { key, setTracking, projectId, tracking } = await req.json();
    if (typeof key !== 'string' || !UUID_RE.test(key)) return json({ error: 'Invalid link' }, 403);

    const portal = await (await fetch(`${SUPABASE_URL}/rest/v1/prestige_portal?select=schedule_token&limit=1`, { headers: H })).json();
    if (!Array.isArray(portal) || portal[0]?.schedule_token?.toLowerCase() !== key.toLowerCase()) {
      return json({ error: 'Invalid link' }, 403);
    }

    // Tracking number from this page: same effect as on the order's landing page (Shipped /
    // back to Ordered, Pipedrive field + stage via DB triggers).
    if (setTracking) {
      if (typeof projectId !== 'string' || !UUID_RE.test(projectId)) return json({ error: 'Invalid order' }, 400);
      const value = typeof tracking === 'string' ? tracking.trim() : '';
      // eslint-disable-next-line no-control-regex
      if (value.length > 100 || /[\u0000-\u001f\u007f]/.test(value)) return json({ error: 'Invalid tracking number' }, 400);
      const rpc = await fetch(`${SUPABASE_URL}/rest/v1/rpc/prestige_set_flag_tracking`, {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_project_id: projectId, tracking: value }),
      });
      if (!rpc.ok) {
        console.error('set tracking failed', rpc.status, await rpc.text());
        return json({ error: 'Could not save tracking number' }, 500);
      }
      return json({ ok: true, status: (await rpc.json()) as string, trackingNumber: value || null });
    }

    const select = 'id,name,flag_tracking_number,customer_info,flag_config!inner(status,approved_at),'
      + 'order_intakes(event_name,event_date,country,approval_deadline),prestige_orders(id,sent_at,in_hand_date,summary_path)';
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/projects?select=${encodeURIComponent(select)}&flag_config.status=in.(${SENT.join(',')})&order=created_at.desc&limit=2000`,
      { headers: H },
    );
    if (!res.ok) {
      console.error('schedule query failed', res.status, await res.text());
      return json({ error: 'Could not load projects' }, 500);
    }
    const rows: any[] = await res.json();

    // Only what Prestige acts on: designs sent to print, and the ones they've since shipped.
    const projects = rows.filter((p) => SENT.includes(one<any>(p.flag_config)?.status)).map((p) => {
      const cfg = one<any>(p.flag_config);
      const intake = one<any>(p.order_intakes);
      const status: string = cfg?.status ?? 'not_started';
      const eventIso = String(p.customer_info?.event_date || intake?.event_date || '').slice(0, 10);
      const country = p.customer_info?.country || intake?.country || 'US';
      const sent = (p.prestige_orders ?? [])
        .filter((o: any) => o.sent_at)
        .sort((a: any, b: any) => String(b.sent_at).localeCompare(String(a.sent_at)))[0];
      const refIso = AFTER_APPROVAL.includes(status) && cfg?.approved_at ? String(cfg.approved_at).slice(0, 10) : undefined;
      const savedDeadline = intake?.event_date === eventIso && (intake?.country || 'US') === country ? intake?.approval_deadline : null;
      return {
        projectId: p.id,
        name: p.name,
        eventName: p.customer_info?.event_name || intake?.event_name || null,
        approvalDate: intake?.approval_deadline ?? null,
        inHandDate: sent?.in_hand_date || inHandDateIso(eventIso) || null,
        rush: !!eventIso && isRush(eventIso, country, refIso, savedDeadline),
        status,
        orderId: sent?.id ?? null,
        hasSummary: !!sent?.summary_path,
        trackingNumber: p.flag_tracking_number ?? null,
      };
    });
    return json({ projects });
  } catch (err) {
    console.error(err);
    return json({ error: String(err) }, 500);
  }
});
