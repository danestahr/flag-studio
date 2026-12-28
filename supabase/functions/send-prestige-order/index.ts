import { logEmail } from '../_shared/email-log.ts';
import { encode as base64Encode } from 'https://deno.land/std@0.168.0/encoding/base64.ts';
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { wrapEmailHtml, ctaButton, linkFallback, esc, noteBlock } from '../_shared/email-layout.ts';
import { inHandDateIso, isRush } from '../_shared/prestige-dates.ts';

// SENDGRID_API_KEY_2 is the current key; SENDGRID_API_KEY is kept as a fallback
// during rotation and can be removed once SENDGRID_API_KEY_2 is confirmed live everywhere.
const SENDGRID_API_KEY = Deno.env.get('SENDGRID_API_KEY_2') ?? Deno.env.get('SENDGRID_API_KEY')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
// Sent from the shared design inbox (not an individual's address).
const FROM_EMAIL = 'design@gsds.space';
const FROM_NAME = 'Design Studio';
const TO_EMAIL = 'tom@prestigeflag.com';
const TO_NAME = 'Tom';
// ?testTo= redirects the send for testing; only this address is honored so the
// (unauthenticated) endpoint can't be used to mail arbitrary recipients.
const TEST_TO_EMAIL = 'dane@danestahr.com';
// Fail-safe on top of ?testTo=: a function running against a local Supabase
// (http://kong:8000 / 127.0.0.1 / localhost inside the dev container, never an
// https hosted project) always redirects to the test address, even when the
// client forgot to ask - e.g. the app opened via a LAN IP or tunnel.
const IS_LOCAL_SUPABASE = (() => {
  try {
    const u = new URL(Deno.env.get('SUPABASE_URL') ?? '');
    return u.protocol !== 'https:' || ['kong', 'localhost', '127.0.0.1', 'host.docker.internal'].includes(u.hostname);
  } catch { return true; }
})();

const BUCKET = 'print-sheets';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-client-info',
};

// Variation + total flag counts from the saved design (qty defaults to 1, same
// as print-export.js). variations is either an array or { items: [...] }.
async function flagCounts(projectId: string): Promise<{ variationCount: number; flagCount: number }> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/flag_config?project_id=eq.${encodeURIComponent(projectId)}&select=variations&limit=1`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } },
  );
  if (!res.ok) return { variationCount: 0, flagCount: 0 };
  const [row] = await res.json();
  const raw = row?.variations;
  const items: Array<{ qty?: number }> = Array.isArray(raw) ? raw : (raw?.items ?? []);
  return { variationCount: items.length, flagCount: items.reduce((n, v) => n + (Number(v?.qty) || 1), 0) };
}

// Only staff/admin may put free text into the email to Prestige. Role comes from
// the caller's own JWT, never the request (same as send-print-sheet-ready).
async function isStaffCaller(authHeader: string): Promise<boolean> {
  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: authHeader },
  });
  if (!userRes.ok) return false;
  const user = await userRes.json();
  if (!user?.id) return false;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${user.id}&select=role&limit=1`, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!res.ok) return false;
  const rows = await res.json();
  return ['staff', 'admin'].includes(rows?.[0]?.role);
}

async function projectExists(projectId: string): Promise<boolean> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&select=id&limit=1`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } },
  );
  if (!res.ok) return false;
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0;
}

// Event (delivery) date and shipping country for the project (staff-corrected
// customer_info first). The date is '' when there isn't one; the country defaults to US.
async function eventDateAndCountry(projectId: string): Promise<{ iso: string; country: string; savedDeadline: string | null }> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&select=customer_info,order_intakes(event_date,country,approval_deadline)&limit=1`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } },
  );
  if (!res.ok) return { iso: '', country: 'US', savedDeadline: null };
  const [row] = await res.json();
  const iso = (row?.customer_info?.event_date || row?.order_intakes?.[0]?.event_date || '').slice(0, 10);
  const intake = row?.order_intakes?.[0];
  const country = row?.customer_info?.country || intake?.country || 'US';
  return {
    iso: /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : '',
    country,
    // Only while the delivery date and country it was saved for still apply.
    savedDeadline: intake?.event_date === iso && (intake?.country || 'US') === country ? intake?.approval_deadline ?? null : null,
  };
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

  try {
    const url = new URL(req.url);
    const projectId = url.searchParams.get('projectId');
    const projectName = url.searchParams.get('projectName') || 'Flag Order';
    // ?prepare=1: build the order + download page only, no email (admin inspection before sending).
    const prepareOnly = url.searchParams.get('prepare') === '1';
    // SHA-256 hex of the design the zip was built from (see flagDesignHash in src/supabase.js).
    const rawHash = url.searchParams.get('designHash') ?? '';
    const designHash = /^[0-9a-f]{64}$/.test(rawHash) ? rawHash : null;
    const isTest = IS_LOCAL_SUPABASE || url.searchParams.get('testTo')?.toLowerCase() === TEST_TO_EMAIL;
    const toEmail = isTest ? TEST_TO_EMAIL : TO_EMAIL;
    // Multipart (zip + summary PDF to attach) or a raw zip body.
    // ?zipPath= (+ zipSize): the client already uploaded the zip straight to
    // storage, so the function never holds it in memory (large zips blew the
    // worker's resource limit). Otherwise the zip arrives in the body (legacy).
    const clientZipPath = url.searchParams.get('zipPath');
    const clientZipSize = Number(url.searchParams.get('zipSize')) || 0;
    const prestigePrefix = `prestige/${projectId}/`;
    const directUpload = !!clientZipPath && clientZipPath.startsWith(prestigePrefix)
      && !clientZipPath.includes('..') && clientZipSize > 0;
    let zipBuffer: ArrayBuffer = new ArrayBuffer(0);
    let summaryBuffer: ArrayBuffer | null = null;
    let note = '';
    if ((req.headers.get('content-type') ?? '').startsWith('multipart/form-data')) {
      const form = await req.formData();
      const zipPart = form.get('zip');
      const summaryPart = form.get('summary');
      note = String(form.get('note') ?? '').trim().slice(0, 2000);
      if (!directUpload) zipBuffer = zipPart instanceof File ? await zipPart.arrayBuffer() : new ArrayBuffer(0);
      if (summaryPart instanceof File && summaryPart.size) summaryBuffer = await summaryPart.arrayBuffer();
    } else if (!directUpload) {
      zipBuffer = await req.arrayBuffer();
    }
    const zipBytes = directUpload ? clientZipSize : zipBuffer.byteLength;

    if (!projectId || !zipBytes) {
      return new Response(JSON.stringify({ error: 'Missing zip or projectId' }), {
        status: 400, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    if (!(await projectExists(projectId))) {
      return new Response(JSON.stringify({ error: 'Invalid project' }), {
        status: 403, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    // Store the zip privately and email a link to the landing page (no attachment).
    const zipMb = zipBytes / 1048576;
    console.log(`prestige zip ${zipMb.toFixed(2)} MB project=${projectId}`);

    const rawName = projectName;
    const safeName = rawName.replace(/[^a-zA-Z0-9_\- ]/g, '_');
    const filename = `${safeName}-flags.zip`;
    const path = directUpload ? clientZipPath! : `${prestigePrefix}${Date.now()}-${crypto.randomUUID().slice(0, 8)}.zip`;
    const storageHeaders = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` };

    const upRes = directUpload ? null : await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
      method: 'POST',
      headers: { ...storageHeaders, 'Content-Type': 'application/zip' },
      body: zipBuffer,
    });
    if (upRes && !upRes.ok) {
      const body = await upRes.text();
      console.error('storage upload failed', upRes.status, body);
      return new Response(JSON.stringify({ error: 'Storage upload failed', status: upRes.status, detail: body }), {
        status: 500, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    // Keep the Order Summary PDF too, so the landing page can offer it (the email only attaches it).
    // A send without one clears the link rather than leaving a stale summary behind.
    let summaryPath: string | null = null;
    if (summaryBuffer) {
      const sp = `${prestigePrefix}${Date.now()}-${crypto.randomUUID().slice(0, 8)}-summary.pdf`;
      const sRes = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${sp}`, {
        method: 'POST',
        headers: { ...storageHeaders, 'Content-Type': 'application/pdf' },
        body: summaryBuffer,
      });
      if (sRes.ok) summaryPath = sp;
      else console.error('summary upload failed', sRes.status, await sRes.text());
    }

    const { iso: eventIso, country, savedDeadline } = await eventDateAndCountry(projectId);
    const inHandIso = inHandDateIso(eventIso);
    const { variationCount, flagCount } = await flagCounts(projectId);
    const fields = {
      storage_path: path, filename, size_bytes: zipBytes,
      variation_count: variationCount, flag_count: flagCount, in_hand_date: inHandIso || null,
      design_hash: designHash,
      // A prepare-only rebuild carries no summary: leave the existing one in place.
      ...(summaryBuffer || !prepareOnly ? { summary_path: summaryPath } : {}),
    };
    // One order per project, rebuilt in place by Prepare/Update/Publish/Send so
    // the link stays the same forever and always serves the latest files - the
    // same model as the review link. That includes an order that was already
    // emailed: its sent_at is left alone on a prepare-only rebuild (no new email,
    // the download page just shows its "newer version" banner), and a Send
    // re-emails the same link and bumps sent_at.
    const existing = (await (await fetch(
      `${SUPABASE_URL}/rest/v1/prestige_orders?project_id=eq.${projectId}&select=id,storage_path,summary_path&order=created_at.desc&limit=1`,
      { headers: storageHeaders },
    )).json().catch(() => []))?.[0];
    const orderRes = existing
      ? await fetch(`${SUPABASE_URL}/rest/v1/prestige_orders?id=eq.${existing.id}`, {
          method: 'PATCH',
          headers: { ...storageHeaders, 'Content-Type': 'application/json', Prefer: 'return=representation' },
          // created_at doubles as "files generated" and the page's version stamp.
          body: JSON.stringify({ ...fields, created_at: new Date().toISOString() }),
        })
      : await fetch(`${SUPABASE_URL}/rest/v1/prestige_orders`, {
          method: 'POST',
          headers: { ...storageHeaders, 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({ project_id: projectId, ...fields }),
        });
    if (!orderRes.ok) {
      const body = await orderRes.text();
      console.error('prestige_orders write failed', orderRes.status, body);
      return new Response(JSON.stringify({ error: 'Could not record order', detail: body }), {
        status: 500, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }
    const [{ id: orderId }] = await orderRes.json();
    // The replaced zip is no longer referenced by anything; best-effort cleanup.
    if (existing?.storage_path) {
      await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${existing.storage_path}`, {
        method: 'DELETE', headers: storageHeaders,
      }).catch(err => console.error('old zip cleanup failed', err));
    }

    if (existing?.summary_path && (summaryBuffer || !prepareOnly) && existing.summary_path !== summaryPath) {
      await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${existing.summary_path}`, {
        method: 'DELETE', headers: storageHeaders,
      }).catch(err => console.error('old summary cleanup failed', err));
    }

    // Permanent landing page link (no expiry). Origin comes from the client;
    // require https (localhost only for test sends) so the endpoint can't mail
    // an odd link.
    let origin = '';
    try {
      const o = new URL(url.searchParams.get('origin') || '');
      if (o.protocol === 'https:' || (isTest && o.hostname === 'localhost')) origin = o.origin;
    } catch { /* fall through */ }
    if (!origin) {
      return new Response(JSON.stringify({ error: 'Invalid origin' }), {
        status: 400, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }
    const landing = `${origin}/prestige-download?id=${orderId}`;
    if (prepareOnly) {
      return new Response(JSON.stringify({ ok: true, prepared: true, orderId, url: landing }), {
        status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    const name = projectName;
    if (note && !(await isStaffCaller(req.headers.get('Authorization') ?? ''))) note = '';
    const dateLabel = inHandIso ? `${inHandIso.slice(5, 7)}/${inHandIso.slice(8, 10)}/${inHandIso.slice(2, 4)}` : '';
    const subject = `${isTest ? '[TEST] ' : ''}${isRush(eventIso, country, undefined, savedDeadline) ? 'RUSH - ' : ''}${dateLabel ? dateLabel + ' ' : ''}-Golf Status Order- ${name}`;
    const html = wrapEmailHtml({
      title: name,
      bodyHtml: `<p style="margin:0 0 20px;color:#333;font-size:15px;line-height:1.6;">
      Hey ${TO_NAME},<br><br>
      Here's the flag order for <strong>${name}</strong>. Use the button below to download the files (${zipMb.toFixed(1)} MB zip). It includes everything you should need to know about the order.${summaryBuffer ? ' The Order Summary PDF is attached for quick reference.' : ''}
    </p>
    ${note ? noteBlock('Note', note) : ''}
    ${ctaButton(esc(landing), 'View Project', false)}
    ${linkFallback(esc(landing))}
    <p style="margin:24px 0 0;color:#999;font-size:13px;line-height:1.6;">
      Let me know if you have any questions!
    </p>`,
    });

    const text = `Hey ${TO_NAME},\n\nHere's the flag order for ${name}. Use the link below to download the files (${zipMb.toFixed(1)} MB zip). It includes everything you should need to know about the order.${summaryBuffer ? ' The Order Summary PDF is attached for quick reference.' : ''}${note ? `\n\nNote:\n${note}` : ''}\n\nDownload files: ${landing}\n\nLet me know if you have any questions!`;

    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SENDGRID_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: toEmail, name: TO_NAME }] }],
        from: { email: FROM_EMAIL, name: FROM_NAME },
        reply_to: { email: FROM_EMAIL, name: FROM_NAME },
        tracking_settings: { click_tracking: { enable: false } },
        // Echoed back on Event Webhook events so sendgrid-events can alert on a bounce.
        custom_args: { kind: 'prestige-order', project_id: projectId, order_id: String(orderId), origin, sent_at: new Date().toISOString() },
        subject,
        ...(summaryBuffer ? {
          attachments: [{
            content: base64Encode(new Uint8Array(summaryBuffer)),
            filename: 'Order Summary.pdf',
            type: 'application/pdf',
            disposition: 'attachment',
          }],
        } : {}),
        content: [
          { type: 'text/plain', value: text },
          { type: 'text/html', value: html },
        ],
      }),
    });

    if (res.ok) {
      await fetch(`${SUPABASE_URL}/rest/v1/prestige_orders?id=eq.${orderId}`, {
        method: 'PATCH',
        headers: { ...storageHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ sent_at: new Date().toISOString(), delivery_status: 'pending', delivery_detail: null, delivery_updated_at: new Date().toISOString() }),
      }).catch(err => console.error('sent_at update failed', err));
    }
    if (res.ok) await logEmail({ kind: 'prestige-order', projectId: projectId, recipient: toEmail, ok: true, httpStatus: res.status, messageId: res.headers.get('x-message-id') });
    if (!res.ok) {
      const body = await res.text();
      console.error('SendGrid error', res.status, body);
      await logEmail({ kind: 'prestige-order', projectId: projectId, recipient: toEmail, ok: false, httpStatus: res.status, error: body });
      return new Response(JSON.stringify({ error: 'SendGrid failed', status: res.status, detail: body }), {
        status: 500, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error(err);
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500, headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  }
});
