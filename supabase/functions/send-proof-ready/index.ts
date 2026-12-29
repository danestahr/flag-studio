import { logEmail } from '../_shared/email-log.ts';
import { testRedirect } from '../_shared/test-to.ts';
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { esc, wrapEmailHtml, ctaButton, linkFallback, noteBlock, PLAIN_TEXT_FOOTER } from '../_shared/email-layout.ts';

// SENDGRID_API_KEY_2 is the current key; SENDGRID_API_KEY is kept as a fallback
// during rotation and can be removed once SENDGRID_API_KEY_2 is confirmed live everywhere.
const SENDGRID_API_KEY = Deno.env.get('SENDGRID_API_KEY_2') ?? Deno.env.get('SENDGRID_API_KEY')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const FROM_EMAIL = 'design@gsds.space';
const FROM_NAME = 'Design Studio';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type, apikey',
};

interface ProofPayload {
  contactName: string;
  contactEmail: string;
  eventName: string;
  reviewUrl: string;
  isRevision?: boolean;
  productType?: 'flags' | 'hole-signs';
}

function designNoun(productType?: string): string {
  return productType === 'hole-signs' ? 'hole sign design' : 'flag design';
}

function buildHtml(p: ProofPayload & { safeUrl: string; note: string }): string {
  const noun = designNoun(p.productType);
  const intro = p.isRevision
    ? `We've updated your ${noun} proof for <strong>${esc(p.eventName)}</strong> based on your feedback. Click the button below to review the changes.`
    : `Your ${noun} proof for <strong>${esc(p.eventName)}</strong> is ready for your review. Click the button below to view your designs and leave feedback.`;
  const body = `<p style="margin:0 0 20px;color:#333;font-size:16px;">Hi ${esc(p.contactName)},</p>
      <p style="margin:0 0 24px;color:#555;font-size:15px;line-height:1.6;">
        ${intro}
      </p>
      ${p.note ? noteBlock('A note from your designer', p.note) : ''}
      ${ctaButton(esc(p.safeUrl), 'View Design Proof')}
      ${linkFallback(esc(p.safeUrl))}
      <p style="margin:28px 0 0;color:#888;font-size:13px;line-height:1.6;">
        Once you've reviewed the design, you can approve it or request changes directly on the page. If you have any questions, just reply to this email.
      </p>`;
  return wrapEmailHtml({ title: p.isRevision ? 'Your Revised Design Proof Is Ready' : 'Your Design Proof Is Ready', bodyHtml: body });
}

function buildText(p: ProofPayload & { safeUrl: string; note: string }): string {
  const noun = designNoun(p.productType);
  const intro = p.isRevision
    ? `We've updated your ${noun} proof for ${p.eventName} based on your feedback.`
    : `Your ${noun} proof for ${p.eventName} is ready for your review.`;
  return [
    `Hi ${p.contactName},`,
    '',
    intro,
    '',
    ...(p.note ? ['A note from your designer:', p.note, ''] : []),
    `View it here: ${p.safeUrl}`,
    '',
    `Once you've reviewed the design, you can approve it or request changes directly on the page. If you have any questions, just reply to this email.`,
    '',
    PLAIN_TEXT_FOOTER,
  ].join('\n');
}

async function projectIdForToken(token: string): Promise<string | null> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/projects?share_token=eq.${encodeURIComponent(token)}&select=id&limit=1`, {
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  if (!res.ok) return null;
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 ? rows[0].id : null;
}

// The staff note is read from the design row, never from the request: this
// endpoint is anon-callable, and review.html shows the same stored value.
async function proofNote(projectId: string, productType?: string): Promise<string> {
  const table = productType === 'hole-signs' ? 'hole_sign_config' : 'flag_config';
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?project_id=eq.${projectId}&select=proof_note&limit=1`, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!res.ok) return '';
  const rows = await res.json();
  return rows?.[0]?.proof_note ?? '';
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: CORS });
  }

  try {
    const payload: ProofPayload & { testTo?: string } = await req.json();
    const { to: toEmail, prefix } = testRedirect(payload.testTo, payload.contactEmail);

    // reviewUrl must be https and contain a valid share token
    let safeUrl: string;
    let projectId: string | null = null;
    try {
      const u = new URL(payload.reviewUrl);
      const isLocalhost = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalhost)) {
        throw new Error('not https');
      }
      const token = u.searchParams.get('token');
      projectId = token ? await projectIdForToken(token) : null;
      if (!projectId) {
        return new Response(JSON.stringify({ error: 'Invalid review link' }), { status: 403, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      safeUrl = u.toString();
    } catch {
      return new Response(JSON.stringify({ error: 'Invalid review URL' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }

    // Basic email format check
    if (!payload.contactEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.contactEmail)) {
      return new Response(JSON.stringify({ error: 'Invalid email' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }

    const note = await proofNote(projectId, payload.productType);

    const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SENDGRID_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: toEmail, name: payload.contactName }] }],
        from: { email: FROM_EMAIL, name: FROM_NAME },
        reply_to: { email: FROM_EMAIL, name: FROM_NAME },
        tracking_settings: { click_tracking: { enable: false } },
        subject: prefix + (payload.isRevision
          ? `Your revised ${designNoun(payload.productType)} proof is ready — ${payload.eventName}`
          : `Your ${designNoun(payload.productType)} proof is ready — ${payload.eventName}`),
        content: [
          { type: 'text/plain', value: buildText({ ...payload, safeUrl, note }) },
          { type: 'text/html', value: buildHtml({ ...payload, safeUrl, note }) },
        ],
      }),
    });

    if (res.ok) await logEmail({ kind: 'proof-ready', projectId: projectId, recipient: toEmail, ok: true, httpStatus: res.status, messageId: res.headers.get('x-message-id') });
    if (!res.ok) {
      const body = await res.text();
      console.error('SendGrid error', res.status, body);
      await logEmail({ kind: 'proof-ready', projectId: projectId, recipient: toEmail, ok: false, httpStatus: res.status, error: body });
      return new Response(JSON.stringify({ error: 'SendGrid request failed', status: res.status }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }

    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { ...CORS, 'Content-Type': 'application/json' } });
  } catch (err) {
    console.error(err);
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
  }
});
