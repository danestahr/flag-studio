// Shared by pipedrive-webhook (deal enters Committed) and pipedrive create-from-deal (staff taps
// "Create project" on the board), so both paths send the customer + design-team emails identically.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const APP_URL = Deno.env.get('APP_URL')!.replace(/\/$/, '');

async function rest(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`Database error (${res.status}): ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// Seed order_intakes (unsubmitted, like the order form's "started" state) and send the customer the
// "order started" email with a Step 2 resume link. Returns a short outcome string for the response/log.
// order_intakes has NOT NULL address columns, so unknown ones are '' (Step 2 makes the customer fill
// them in). Without a contact email there is nobody to email, and without a delivery date nothing to
// resume (event_date is NOT NULL), so those cases are skipped rather than guessed.
export async function startOrderForCustomer(projectId: string, info: Record<string, any>): Promise<string> {
  // Never let a local run mail a real address: the override only honors this one test address.
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|kong|host\.docker\.internal)/.test(SUPABASE_URL);
  const testTo = isLocal ? { testTo: 'dane@danestahr.com' } : {};

  // Internal "Order started" heads-up to the design team (design@gsds.space). Sent FIRST and
  // independently of the customer email, so the team always hears about a new deal-created project
  // even when the customer can't be emailed (no contact email / delivery date) or SendGrid fails.
  let adminSent = false;
  try {
    const nres = await fetch(`${SUPABASE_URL}/functions/v1/send-order-notification`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stage: 'started',
        contactName: info.contact_name ?? '',
        contactEmail: info.contact_email ?? '',
        courseName: info.course_name ?? '',
        eventName: info.event_name ?? '',
        eventDate: info.event_date ?? '',
        eventUrl: info.registration_url ?? '',
        shipping: {
          addressLine1: info.address_line1 ?? '',
          addressLine2: info.address_line2 ?? '',
          city: info.city ?? '',
          stateProvince: info.state_province ?? '',
          postalCode: info.postal_code ?? '',
          country: info.country ?? 'US',
        },
        projectId,
        projectUrl: `${APP_URL}/project?project=${projectId}`,
        ...testTo,
      }),
    });
    adminSent = nres.ok;
    if (!nres.ok) console.error('send-order-notification failed', nres.status, await nres.text());
  } catch (e) {
    console.error('send-order-notification failed', e);
  }
  const admin = adminSent ? '' : '_admin_failed';

  try {
    if (!info.contact_email) return `skipped_no_contact_email${admin}`;
    if (!info.event_date) return `skipped_no_event_date${admin}`;
    await rest('rpc/save_order_intake', {
      method: 'POST',
      body: JSON.stringify({
        p_project_id: projectId,
        p_finalize: false,
        p_data: {
          event_name: info.event_name ?? '',
          course_name: info.course_name ?? null,
          event_source_url: info.registration_url ?? null,
          event_date: info.event_date,
          contact_name: info.contact_name ?? '',
          contact_email: info.contact_email,
          address_line1: info.address_line1 ?? '',
          address_line2: info.address_line2 ?? null,
          city: info.city ?? '',
          state_province: info.state_province ?? '',
          postal_code: info.postal_code ?? '',
          country: info.country ?? 'US',
        },
      }),
    });
    const res = await fetch(`${SUPABASE_URL}/functions/v1/send-order-started`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, step: 2, ...testTo }),
    });
    if (!res.ok) { console.error('send-order-started failed', res.status, await res.text()); return `failed_${res.status}${admin}`; }
    return adminSent ? 'sent' : 'sent_admin_failed';
  } catch (e) {
    console.error('startOrderForCustomer failed', e);
    return `failed${admin}`;
  }
}
