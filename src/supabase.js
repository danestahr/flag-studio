import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// review.html's anon reviewer flow needs its own client: the "projects
// select" / "project_logos select" / "variation_feedback select+insert" RLS
// policies check this header against the row's real share_token (see
// supabase/migrations/20260818000000_share_token_value_check.sql) rather
// than just trusting any share-token-bearing request, so every review-page
// call must carry it.
export function createReviewClient(token) {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { 'x-share-token': token } },
  });
}

// ── Auth ──────────────────────────────────────────────────
export async function signIn(email, password) {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return data;
}

export async function signOut() {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

export async function getSession() {
  const { data: { session } } = await supabase.auth.getSession();
  return session;
}

// first_name/last_name land in raw_user_meta_data immediately at signup (even
// before email confirmation), and the handle_new_user trigger copies them into
// profiles from there — see supabase/migrations for the trigger definition.
export async function signUp(email, password, { firstName, lastName } = {}) {
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: { first_name: firstName, last_name: lastName } },
  });
  if (error) throw error;
  return data;
}

export async function resetPasswordForEmail(email) {
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${window.location.origin}/reset-password`,
  });
  if (error) throw error;
}

// Revokes every other active session on success, so a password reset actually
// invalidates a potentially-compromised existing session rather than leaving
// it live alongside the new password.
export async function updatePassword(newPassword) {
  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) throw error;
  await supabase.auth.signOut({ scope: 'others' });
}

// Attaches ownership of any project whose order was submitted anonymously
// under this account's own (confirmed) email — see claim_my_projects() in
// supabase/migrations. No-op, returns [] if nothing matches.
export async function claimMyProjects() {
  const { data, error } = await supabase.rpc('claim_my_projects');
  if (error) throw error;
  return data || [];
}

// ── Profile ───────────────────────────────────────────────
export async function getMyProfile(userId) {
  const { data, error } = await supabase
    .from('profiles')
    .select('first_name, last_name')
    .eq('id', userId)
    .single();
  if (error) throw error;
  return data;
}

export async function updateMyProfile(userId, { firstName, lastName }) {
  const { error } = await supabase
    .from('profiles')
    .update({ first_name: firstName || null, last_name: lastName || null, updated_at: new Date().toISOString() })
    .eq('id', userId);
  if (error) throw error;
}

// Supabase emails the new address a confirmation link before the change
// actually takes effect — auth.users.email (and profiles.email, kept in sync
// by trigger) stay on the old address until that link is clicked.
export async function updateMyEmail(newEmail) {
  const { error } = await supabase.auth.updateUser({ email: newEmail });
  if (error) throw error;
}

// ── Projects ──────────────────────────────────────────────
// customerInfo is optional so this stays a one-statement insert (never a
// bare row followed by an update) when the caller already has event info to
// save - see event-info.js, the only caller that passes it today.
export async function createProject(name = '', customerInfo = null) {
  const { data, error } = await supabase
    .from('projects')
    .insert({ name: name || null, ...(customerInfo ? { customer_info: customerInfo } : {}) })
    .select('id')
    .single();
  if (error) throw error;
  return data.id;
}

// Same-browser tabs: tell any open Review page that the saved design or contact data
// changed, so its Publish button can react immediately instead of waiting for the
// tab to be focused again. BroadcastChannel never delivers to the posting tab
// itself, and only reaches this browser - other devices still catch up on focus/load.
const designChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('flag-studio-design') : null;
const notifyDesignChanged = projectId => { try { designChannel?.postMessage({ projectId }); } catch { /* best effort */ } };
export function onDesignChanged(handler) {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const ch = new BroadcastChannel('flag-studio-design');
  ch.onmessage = e => handler(e.data?.projectId);
  return () => ch.close();
}

export async function updateProject(projectId, fields) {
  const { error } = await supabase
    .from('projects')
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq('id', projectId);
  if (error) throw error;
  notifyDesignChanged(projectId); // project name / customer_info feed the print summary
}

export async function getMyRole(userId) {
  const { data, error } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', userId)
    .single();
  if (error) throw error;
  return data.role;
}

// Keyset pagination on (updated_at, id) rather than offset - offset pagination
// is unstable once projects are edited between page loads, since every save
// bumps updated_at. Pass back the cursor from the previous page's last row to
// get the next one; a null nextCursor means there's nothing more to load.
//
// Customers are explicitly scoped to their own rows here rather than relying
// solely on the "projects select" RLS policy - that policy's anon/review.html
// branch (`share_token is not null`) is intentionally broad enough that an
// unscoped select as an authenticated customer would also return every other
// customer's ever-shared project. Staff/admin stay unscoped (RLS already
// grants them everything via is_staff_or_admin()).
// Note: `status` filtering (by flags/hole-signs design status) happens
// client-side in landing.js, not here - PostgREST can't express an OR
// across two different embedded tables' columns (flag_config.status vs
// hole_sign_config.status) in one query, only within a single one.
export async function listProjects({ userId, role, cursor = null, pageSize = 30, q = '' } = {}) {
  let query = supabase
    .from('projects')
    .select(`id, name, status, updated_at, created_by, customer_info, pipedrive_flags_deal_id, pipedrive_hs_deal_id, profiles(email, first_name, last_name, role), order_intakes(contact_email, event_date, country, approval_deadline), flag_config(id, flag_id, status), hole_sign_config(id, template_style, status)`)
    .order('updated_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(pageSize);

  if (role !== 'staff' && role !== 'admin') {
    query = query.eq('created_by', userId);
  }
  if (q) {
    // Matches project name OR the customer behind it. The creator's profile
    // (email/name) and the order-intake email live in other tables, which
    // PostgREST can't OR against projects.name in one request, so resolve
    // those to ids first and fold them into a single OR filter.
    const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    const quoted = `"${like.replace(/[\\"]/g, (m) => `\\${m}`)}"`;
    const [profs, intakes] = await Promise.all([
      supabase.from('profiles').select('id')
        .or(`email.ilike.${quoted},first_name.ilike.${quoted},last_name.ilike.${quoted}`).limit(500),
      supabase.from('order_intakes').select('project_id').ilike('contact_email', like).limit(500),
    ]);
    if (profs.error) throw profs.error;
    if (intakes.error) throw intakes.error;
    const conds = [`name.ilike.${quoted}`, `customer_info->>contact_email.ilike.${quoted}`];
    const userIds = profs.data.map(r => r.id);
    const projectIds = intakes.data.map(r => r.project_id).filter(Boolean);
    if (userIds.length) conds.push(`created_by.in.(${userIds.join(',')})`);
    if (projectIds.length) conds.push(`id.in.(${projectIds.join(',')})`);
    query = query.or(conds.join(','));
  }
  if (cursor) {
    query = query.or(`updated_at.lt.${cursor.updatedAt},and(updated_at.eq.${cursor.updatedAt},id.lt.${cursor.id})`);
  }

  const { data, error } = await query;
  if (error) throw error;

  const last = data[data.length - 1];
  const nextCursor = data.length === pageSize ? { updatedAt: last.updated_at, id: last.id } : null;
  return { projects: data, nextCursor };
}

export async function loadProject(projectId) {
  const { data, error } = await supabase
    .from('projects')
    .select('*, profiles(email, first_name, last_name, role)')
    .eq('id', projectId)
    .single();
  if (error) throw error;
  return data;
}

// The DB side is one atomic statement (delete_project() RPC - the projects
// row plus every child row via cascade, in a single transaction). Storage
// cleanup runs after and only on success: an orphaned storage object from a
// failed cleanup call is harmless, but cleaning up storage before the DB
// delete risks orphaning DB rows that point at files which no longer exist.
export async function deleteProject(projectId) {
  const { data: logoPaths, error } = await supabase.rpc('delete_project', { target_project_id: projectId });
  if (error) throw error;

  if (logoPaths?.length) {
    const { error: storageErr } = await supabase.storage.from('flag-logos').remove(logoPaths);
    if (storageErr) throw storageErr;
  }

  // Not tracked in project_logos (it's an order-confirmation-email preview,
  // not a customer logo — see uploadFlagPreview), so delete_project() doesn't
  // know about it; best-effort clean up here instead of leaving it orphaned.
  await supabase.storage.from('flag-logos').remove([`${projectId}/flag-preview.png`]).catch(() => {});
}

// Print-quality ceiling for a logo placed on a flag/sign — comfortably above
// anything a print placement needs, but caps unbounded phone-camera-photo
// uploads (5000px+ on a side) that would otherwise be stored and re-fetched
// at full size on every gallery render and print export.
const MAX_LOGO_DIM = 3000;

// SVG stays vector (never rasterize it); GIF is skipped so an animated
// upload doesn't get flattened to its first frame.
async function downscaleRasterIfNeeded(file) {
  if (!/^image\//.test(file.type) || file.type === 'image/svg+xml' || file.type === 'image/gif') return file;
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return file;
  const { width, height } = bitmap;
  if (Math.max(width, height) <= MAX_LOGO_DIM) { bitmap.close?.(); return file; }

  const scale = MAX_LOGO_DIM / Math.max(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();

  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return file;
  return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.png', { type: 'image/png' });
}

// ── Logos ──────────────────────────────────────────────────
export async function uploadLogo(projectId, file) {
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
    const { rasterizePdfToPng } = await import('./pdf-raster.js');
    file = await rasterizePdfToPng(file);
  }
  file = await downscaleRasterIfNeeded(file);
  const ext = file.name.split('.').pop();
  // Date.now() alone collides when multiple files upload in parallel (e.g.
  // hs/variations.js's handleHsArtboardUpload, which Promise.all()s a
  // multi-file selection) — several calls can land in the same millisecond.
  const path = `${projectId}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;

  const { error: uploadError } = await supabase.storage
    .from('flag-logos')
    .upload(path, file, { upsert: false });
  if (uploadError) throw uploadError;

  const { data: { publicUrl } } = supabase.storage
    .from('flag-logos')
    .getPublicUrl(path);

  const { data, error } = await supabase
    .from('project_logos')
    .insert({ project_id: projectId, name: file.name.replace(/\.[^.]+$/, ''), storage_path: path, public_url: publicUrl })
    .select('id, name, storage_path, public_url')
    .single();
  if (error) throw error;

  return { id: data.id, name: data.name, src: publicUrl, storagePath: path };
}

// Renders a one-off PNG of the flag design the customer picked in the order
// intake flow (order.js's rasterizeFlagPreviewPng), so send-order-confirmation
// — a Deno edge function with no DOM/canvas — can embed it as a plain <img>
// without having to render anything itself. Reuses the flag-logos bucket
// (already public and anon-writable from this same anonymous flow) instead of
// adding a new bucket; upsert:true so a retried submit overwrites cleanly.
// Deliberately not inserted into project_logos — it's not a customer logo.
export async function uploadFlagPreview(projectId, blob) {
  const path = `${projectId}/flag-preview.png`;
  const { error: uploadError } = await supabase.storage
    .from('flag-logos')
    .upload(path, blob, { upsert: true, contentType: 'image/png' });
  if (uploadError) throw uploadError;

  const { data: { publicUrl } } = supabase.storage
    .from('flag-logos')
    .getPublicUrl(path);
  return publicUrl;
}

// A customer's replacement-logo request from review.html's "Request edits"
// quick-picks. Same reasoning as uploadFlagPreview: the review page's anon
// share-token client can't insert a project_logos row (that table's insert
// RLS requires ownership/staff/an ownerless project — none apply to an
// existing, already-owned project at review time), so this writes straight
// to the public flag-logos bucket and the URL/path are stored directly on
// the variation_feedback row instead, one entry per pending logo request in
// its requested_logos jsonb array.
export async function uploadFeedbackLogo(projectId, variationId, file, client = supabase) {
  const ext = file.name.split('.').pop();
  const path = `${projectId}/feedback/${variationId}-${Date.now()}.${ext}`;
  const { error } = await client.storage
    .from('flag-logos')
    .upload(path, file, { contentType: file.type });
  if (error) throw error;

  const { data: { publicUrl } } = client.storage
    .from('flag-logos')
    .getPublicUrl(path);
  return { url: publicUrl, storagePath: path };
}

// Staff "adopting" a reviewer-uploaded feedback logo (see uploadFeedbackLogo
// above) into the project's regular logo library, once they apply it via the
// edit-requests panel — the file already lives in the flag-logos bucket at
// that requested_logos entry's path (the feedback flow could only write
// there, not to project_logos, per uploadFeedbackLogo's own comment), so
// this just adds the missing project_logos row pointing at that same object
// instead of re-uploading it. Unlike uploadFeedbackLogo, this runs in an
// authenticated staff/owner session, so the normal project_logos insert RLS
// applies fine.
export async function adoptFeedbackLogo(projectId, name, publicUrl, storagePath, client = supabase) {
  const { data, error } = await client
    .from('project_logos')
    .insert({ project_id: projectId, name, storage_path: storagePath, public_url: publicUrl })
    .select('id, name, storage_path, public_url')
    .single();
  if (error) throw error;
  return { id: data.id, name: data.name, src: data.public_url, storagePath: data.storage_path };
}

export async function loadLogosForProject(projectId, client = supabase) {
  const { data, error } = await client
    .from('project_logos')
    .select('id, name, public_url, storage_path')
    .eq('project_id', projectId);
  if (error) throw error;
  return data.map(l => ({ id: l.id, name: l.name, src: l.public_url, storagePath: l.storage_path }));
}

export async function deleteLogo(storagePath, logoId) {
  await supabase.storage.from('flag-logos').remove([storagePath]);
  await supabase.from('project_logos').delete().eq('id', logoId);
}

// ── Flag config ────────────────────────────────────────────
export async function saveFlagConfig(projectId, state) {
  const { error } = await supabase
    .from('flag_config')
    .upsert({
      project_id: projectId,
      flag_id: state.flagId,
      colors: state.colors,
      base_assignment: state.baseAssignment,
      // Each variation carries its own sameLogoOnBothSides now (see
      // flags/variations.js's toggleSameSides) — flag_config's own
      // same_logo_on_both_sides column is legacy (pre-per-variation) and
      // deliberately left untouched here; a variation saved before that
      // migration falls back to whatever value is already in it.
      variations: { layout: state.logoLayout || 'single', items: state.variations, gsTag: state.gsTag ?? false, gsTagMode: state.gsTagMode ?? 'auto', gsTagColor: state.gsTagColor ?? '#ffffff', customColors: state.customColors || [], printSpec: state.printSpec ?? 'legacy', textLayers: state.textLayers || [], imageLayers: state.imageLayers || [], separateBack: !!state.separateBack, backLogos: state.backLogos || [], backTextLayers: state.backTextLayers || [], backImageLayers: state.backImageLayers || [], frontLocked: !!state.frontLocked, backLocked: !!state.backLocked },
      // status is NOT set here - it's an independent state machine owned by
      // the submit/review RPCs (submit_design_for_review, admin_send_design_proof,
      // client_approve_design_proof, etc. - see 20260913000000_per_design_status_workflow.sql).
      // Writing 'draft' here on every autosave would silently undo any
      // progress the design already made through that workflow the moment
      // staff (who bypass the design_is_editable() RLS check) touch the
      // editor again after submission.
      updated_at: new Date().toISOString(),
    }, { onConflict: 'project_id' });
  if (error) throw error;
  await supabase.from('projects').update({ updated_at: new Date().toISOString() }).eq('id', projectId);
  notifyDesignChanged(projectId);
}

// Patches one variation's qty in place (re-reading the row first) so the
// gallery's stepper can save without a full-state saveFlagConfig() upsert.
export async function saveFlagVariationQty(projectId, variationId, qty) {
  const cfg = await loadFlagConfig(projectId);
  if (!cfg) throw new Error('no flag design found');
  const raw = cfg.variations;
  const items = (Array.isArray(raw) ? raw : raw?.items || []).map(v => v.id === variationId ? { ...v, qty } : v);
  const variations = Array.isArray(raw) ? items : { ...raw, items };
  const { error } = await supabase.from('flag_config').update({ variations, updated_at: new Date().toISOString() }).eq('project_id', projectId);
  if (error) throw error;
  notifyDesignChanged(projectId);
}

export async function loadFlagConfig(projectId) {
  const { data, error } = await supabase
    .from('flag_config')
    .select('*')
    .eq('project_id', projectId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// ── Hole sign config ───────────────────────────────────────
export async function saveHoleSignConfig(projectId, state) {
  const { error } = await supabase
    .from('hole_sign_config')
    .upsert({
      project_id: projectId,
      template_style: state.templateStyle,
      colors: state.colors,
      variations: state.variations,
      one_offs: state.defaults || [],
      // status intentionally omitted — see the same note in saveFlagConfig above.
      updated_at: new Date().toISOString(),
    }, { onConflict: 'project_id' });
  if (error) throw error;
  await supabase.from('projects').update({ updated_at: new Date().toISOString() }).eq('id', projectId);
}

export async function saveHsOneOffs(projectId, defaults) {
  const { error } = await supabase
    .from('hole_sign_config')
    .upsert({ project_id: projectId, one_offs: defaults || [], updated_at: new Date().toISOString() }, { onConflict: 'project_id' });
  if (error) throw error;
}

// ── Default hole sign library ──────────────────────────────
// Stored in the flag-logos bucket under a reserved _hs_defaults/ prefix so no
// separate bucket or policy setup is needed.
const HS_DEFAULTS_BUCKET = 'flag-logos';
const HS_DEFAULTS_FOLDER = '_hs_defaults';

export async function listHsDefaults() {
  const { data, error } = await supabase.storage
    .from(HS_DEFAULTS_BUCKET)
    .list(HS_DEFAULTS_FOLDER, { limit: 500, sortBy: { column: 'name', order: 'asc' } });
  if (error) throw error;
  return (data || [])
    .filter(f => f.name && !f.name.endsWith('/') && f.id)
    .map(f => {
      const path = `${HS_DEFAULTS_FOLDER}/${f.name}`;
      const { data: { publicUrl } } = supabase.storage.from(HS_DEFAULTS_BUCKET).getPublicUrl(path);
      return { id: path, name: f.name.replace(/\.[^.]+$/, ''), src: publicUrl, storagePath: path };
    });
}

export async function uploadHsDefault(file) {
  const ext = file.name.split('.').pop();
  const name = file.name.replace(/\.[^.]+$/, '');
  const safeName = name.replace(/[^a-zA-Z0-9_\-. ]/g, '_');
  const path = `${HS_DEFAULTS_FOLDER}/${Date.now()}_${safeName}.${ext}`;
  const { error } = await supabase.storage
    .from(HS_DEFAULTS_BUCKET)
    .upload(path, file, { upsert: false });
  if (error) throw error;
  const { data: { publicUrl } } = supabase.storage.from(HS_DEFAULTS_BUCKET).getPublicUrl(path);
  return { id: path, name: safeName, src: publicUrl, storagePath: path };
}

export async function deleteHsDefault(storagePath) {
  const { error } = await supabase.storage.from(HS_DEFAULTS_BUCKET).remove([storagePath]);
  if (error) throw error;
}

export async function loadHoleSignConfig(projectId) {
  const { data, error } = await supabase
    .from('hole_sign_config')
    .select('*')
    .eq('project_id', projectId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// ── Share & review ─────────────────────────────────────────
export async function generateShareToken(projectId) {
  const token = crypto.randomUUID();
  const { error } = await supabase
    .from('projects')
    .update({ share_token: token })
    .eq('id', projectId);
  if (error) throw error;
  return token;
}

export async function getProjectByToken(token, client = supabase) {
  const { data: project, error } = await client
    .from('projects')
    .select('*')
    .eq('share_token', token)
    .single();
  if (error) throw error;

  const [{ data: flagCfg }, { data: holeCfg }] = await Promise.all([
    client.from('flag_config').select('*').eq('project_id', project.id).maybeSingle(),
    client.from('hole_sign_config').select('*').eq('project_id', project.id).maybeSingle(),
  ]);

  return { ...project, flagConfig: flagCfg || null, holeSignConfig: holeCfg || null };
}

// ── Review workflow (flag_config.status / hole_sign_config.status
// state machines - flags and hole signs progress independently, see
// supabase/migrations/20260913000000_per_design_status_workflow.sql) ───────
// Every RPC takes `target_project_id`/`target_product_type` keys - must
// match the Postgres function's parameter names exactly (supabase-js maps
// object keys straight through to named params). `productType` is always
// 'flags' or 'hole-signs'. client_approve_design_proof/
// client_reject_design_proof accept a `client` override so review.js can
// pass its createReviewClient(token) instance - the x-share-token header it
// attaches is what the RPC checks server-side, since there's no Supabase
// Auth session on that page.
export async function submitDesignForReview(projectId, productType) {
  const { error } = await supabase.rpc('submit_design_for_review', { target_project_id: projectId, target_product_type: productType });
  if (error) throw error;
}

export async function adminRequestDesignChanges(projectId, productType, note = null) {
  const { error } = await supabase.rpc('admin_request_design_changes', { target_project_id: projectId, target_product_type: productType, note });
  if (error) throw error;
}

export async function adminReopenDesignReview(projectId, productType, note = null) {
  const { error } = await supabase.rpc('admin_reopen_design_review', { target_project_id: projectId, target_product_type: productType, note });
  if (error) throw error;
}

export async function adminCancelDesignCompletion(projectId, productType, note = null) {
  const { error } = await supabase.rpc('admin_cancel_design_completion', { target_project_id: projectId, target_product_type: productType, note });
  if (error) throw error;
}

// Returns the project's share_token (minted server-side if it didn't
// already have one) so the caller can build the review URL without a
// second round trip.
// `note` is shown in the proof email and on review.html: a string replaces the
// design's note ('' clears it), omitting it keeps the current one.
export async function adminSendDesignProof(projectId, productType, note) {
  const { data, error } = await supabase.rpc('admin_send_design_proof', { target_project_id: projectId, target_product_type: productType, note });
  if (error) throw error;
  return data;
}

export async function clientApproveDesignProof(projectId, productType, reviewerName = null, reviewerEmail = null, client = supabase) {
  const { error } = await client.rpc('client_approve_design_proof', {
    target_project_id: projectId,
    target_product_type: productType,
    reviewer_name: reviewerName,
    reviewer_email: reviewerEmail,
  });
  if (error) throw error;
}

export async function clientRejectDesignProof(projectId, productType, note = null, client = supabase) {
  const { error } = await client.rpc('client_reject_design_proof', { target_project_id: projectId, target_product_type: productType, note });
  if (error) throw error;
}

export async function clientSetVariationQty(projectId, productType, variationId, qty, client = supabase) {
  const { error } = await client.rpc('client_set_variation_qty', {
    target_project_id: projectId,
    target_product_type: productType,
    target_variation_id: String(variationId),
    new_qty: qty,
  });
  if (error) throw error;
}

export async function adminMarkDesignSentToPrint(projectId, productType, storagePath = null, note = null) {
  const { error } = await supabase.rpc('admin_mark_design_sent_to_print', {
    target_project_id: projectId,
    target_product_type: productType,
    storage_path: storagePath,
    note,
  });
  if (error) throw error;
}

// Most recent reason a design was kicked back to needs_changes - shown to
// the owner on project.html. Owners can read their own project's
// admin_actions rows (see "owners can read own project admin_actions" RLS
// policy); note can be null if the actor didn't leave one.
export async function loadLatestChangeNote(projectId, productType) {
  const { data, error } = await supabase
    .from('admin_actions')
    .select('note, created_at, action')
    .eq('project_id', projectId)
    .eq('product_type', productType)
    .in('action', ['admin_request_changes', 'client_reject_proof'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// Most recent time this design was sent/resent to print - admin_mark_design_
// sent_to_print logs a fresh 'sent_to_print' admin_actions row on every send,
// including resends (see 20260915000000_allow_resend_to_print.sql), so this
// is the authoritative "last sent" timestamp - unlike flag_config/hole_sign_
// config.updated_at, which also moves on unrelated edits made after the print
// action.
export async function loadLatestPrintAction(projectId, productType) {
  const { data, error } = await supabase
    .from('admin_actions')
    .select('created_at')
    .eq('project_id', projectId)
    .eq('product_type', productType)
    .eq('action', 'sent_to_print')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// ── Order intake ──────────────────────────────────────────
export async function loadOrderIntake(projectId) {
  const { data, error } = await supabase
    .from('order_intakes')
    .select('*')
    .eq('project_id', projectId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// Customer-facing event name (distinct from the internal project name) —
// prefers the editable customer_info record, falls back to the original
// order-form intake.
export async function loadEventName(projectId) {
  const [{ data: project }, { data: intake }] = await Promise.all([
    supabase.from('projects').select('customer_info').eq('id', projectId).maybeSingle(),
    supabase.from('order_intakes').select('event_name').eq('project_id', projectId).maybeSingle(),
  ]);
  return project?.customer_info?.event_name || intake?.event_name || null;
}

// ── Customer info (editable, separate from original intake) ──
export async function upsertCustomerInfo(projectId, info) {
  const { error } = await supabase
    .from('projects')
    .update({ customer_info: info, updated_at: new Date().toISOString() })
    .eq('id', projectId);
  if (error) throw error;
  // order_intakes has no UPDATE policy; keep its event_date (which drives
  // approval_deadline and the reminder emails) in step with the correction.
  if (/^\d{4}-\d{2}-\d{2}$/.test(info?.event_date || '')) {
    const { error: syncErr } = await supabase.rpc('sync_intake_event_date', { p_project_id: projectId, p_event_date: info.event_date });
    if (syncErr) throw syncErr;
  }
  notifyDesignChanged(projectId);
}

// ── Feedback ───────────────────────────────────────────────
export async function submitFeedback(projectId, productType, feedbackItems, client = supabase) {
  const { error } = await client
    .from('variation_feedback')
    .upsert(
      feedbackItems.map(f => ({ project_id: projectId, product_type: productType, resolved: false, ...f })),
      { onConflict: 'project_id,product_type,variation_id' }
    );
  if (error) throw error;
}

export async function resolveFeedback(projectId, productType, variationId = null) {
  let q = supabase
    .from('variation_feedback')
    .update({ resolved: true })
    .eq('project_id', projectId)
    .eq('product_type', productType)
    .eq('status', 'needs_edits');
  if (variationId) q = q.eq('variation_id', variationId);
  const { error } = await q;
  if (error) throw error;
}

export async function getFeedback(projectId, productType = 'flags', client = supabase) {
  const { data, error } = await client
    .from('variation_feedback')
    .select('*')
    .eq('project_id', projectId)
    .eq('product_type', productType);
  if (error) throw error;
  return data || [];
}

// Deleting a variation should not leave its feedback row behind — an orphan
// there would keep showing up in the "Edit requested" banner's count forever
// since nothing else ever resolves or deletes it.
export async function deleteFeedbackForVariation(projectId, productType, variationId) {
  const { error } = await supabase
    .from('variation_feedback')
    .delete()
    .eq('project_id', projectId)
    .eq('product_type', productType)
    .eq('variation_id', variationId);
  if (error) throw error;
}

// ── Edge functions ─────────────────────────────────────────
// Local dev only: the email edge functions honor `testTo` (dane@danestahr.com
// only) to redirect the send, so localhost testing never mails real recipients.
const IS_LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
const TEST_TO = IS_LOCAL ? { testTo: 'dane@danestahr.com' } : {};

async function callEdgeFunction(name, body) {
  const url = `${SUPABASE_URL}/functions/v1/${name}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    },
    body: JSON.stringify({ ...body, ...(name.startsWith('send-') ? TEST_TO : {}) }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Edge function ${name} failed: ${text}`);
  }
  return res.json();
}

// Newest emails for the staff email log page (staff/admin only via RLS), with
// each project's name attached (blank if it has none or was deleted).
export async function loadEmailLog(limit = 500) {
  const { data, error } = await supabase
    .from('email_log')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  const ids = [...new Set(data.map(r => r.project_id).filter(Boolean))];
  const names = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const { data: projects, error: projectsError } = await supabase
      .from('projects').select('id, name').in('id', ids.slice(i, i + 100));
    if (projectsError) throw projectsError;
    projects.forEach(p => names.set(p.id, p.name));
  }
  return { rows: data.map(r => ({ ...r, projectName: names.get(r.project_id) || '' })), limit };
}

// Latest failed send for a project (staff/admin only via RLS; null for anyone
// else). Rows are written by the send-* edge functions.
export async function loadLatestEmailFailure(projectId, kind) {
  const { data, error } = await supabase
    .from('email_log')
    .select('recipient, http_status, error, created_at')
    .eq('project_id', projectId)
    .eq('kind', kind)
    .eq('status', 'failed')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

// Upserts the order_intakes row for a project (SECURITY DEFINER RPC - anon
// customers can't select/update the table directly). Pass finalize=true on the
// real "Submit Order" to stamp submitted_at; earlier calls leave it null so
// staff can tell a started order from a placed one.
export async function saveOrderIntake(projectId, data, finalize = false) {
  const { error } = await supabase.rpc('save_order_intake', {
    p_project_id: projectId,
    p_data: data,
    p_finalize: finalize,
  });
  if (error) throw error;
  notifyDesignChanged(projectId);
}

// Customer-facing "order started" email with the resume link - see
// send-order-started edge function. Only the project id is sent; the function
// looks up the recipient itself.
export async function sendOrderStarted(projectId) {
  return callEdgeFunction('send-order-started', { projectId });
}

// Staff "Resend email" on the project overview. Sends the caller's own JWT: the
// edge function only allows a resend for staff/admin.
export async function resendOrderStarted(projectId, email) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Not signed in');
  const res = await fetch(`${SUPABASE_URL}/functions/v1/send-order-started`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({ projectId, resend: true, email, ...TEST_TO }),
  });
  if (!res.ok) throw new Error(`Order started email failed (${res.status}): ${await res.text()}`);
  return res.json();
}

// Intake row for the order form's ?resume=<project id> link, or null if the
// order was already submitted / doesn't exist. See get_order_intake_for_resume.
export async function loadOrderIntakeForResume(projectId) {
  const { data, error } = await supabase.rpc('get_order_intake_for_resume', { p_project_id: projectId });
  if (error) throw error;
  return data;
}

export async function sendOrderConfirmation(payload) {
  return callEdgeFunction('send-order-confirmation', payload);
}

// Internal notification (design@gsds.space) fired when a customer submits an
// order via /orders - see send-order-notification edge function.
export async function sendOrderNotification(payload) {
  return callEdgeFunction('send-order-notification', payload);
}

// Internal notification (design@gsds.space) fired when a customer uploads
// logos to their project via the public /upload-logos page — see
// send-logo-upload-notification edge function.
export async function sendLogoUploadNotification(payload) {
  return callEdgeFunction('send-logo-upload-notification', payload);
}

// Given a GolfStatus event page URL, returns { eventName, courseName,
// eventDate, logoBase64, logoContentType } (nulls for whatever's missing) —
// see supabase/functions/sync-event-info for the GolfStatus API details.
// Unwraps the edge function's { error } body into a plain Error message
// where possible, so callers can show it directly rather than
// callEdgeFunction's generic "Edge function X failed: <raw body>" text.
export async function syncEventInfo(url) {
  try {
    return await callEdgeFunction('sync-event-info', { url });
  } catch (err) {
    const prefix = 'Edge function sync-event-info failed: ';
    if (err.message?.startsWith(prefix)) {
      let parsed = null;
      try { parsed = JSON.parse(err.message.slice(prefix.length)); } catch { /* not JSON, fall through */ }
      if (parsed?.error) throw new Error(parsed.error);
    }
    throw err;
  }
}

export async function sendProofReady(payload) {
  return callEdgeFunction('send-proof-ready', payload);
}

// Internal notification (design@gsds.space) fired when a client acts on a
// proof from review.html - see send-review-decision edge function.
export async function sendReviewDecision(payload) {
  return callEdgeFunction('send-review-decision', payload);
}

// Approver-facing confirmation (contact, shipping, approved previews) sent
// after a design is approved - see send-approval-confirmation edge function.
export async function sendApprovalConfirmation(payload) {
  return callEdgeFunction('send-approval-confirmation', payload);
}

// Stable fingerprint of everything the Prestige print zip is built from: the
// saved design (template flag_id + colors, variations incl. quantities and
// layers) plus the customer-facing data the order summary prints (project name,
// the editable customer_info contact record, and the original order intake it
// falls back to). Status/approval/timestamps are deliberately excluded - they
// don't change the files. Recorded on each prestige_orders row so staff can tell
// a real change from a status-only save. Compute it BEFORE building the zip: an
// edit that lands mid-build then leaves the hash older than the zip, which only
// costs one harmless extra rebuild (never a missed one).
const canonJson = v => Array.isArray(v) ? v.map(canonJson)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonJson(v[k])]))
  : v;
export async function currentFlagDesignHash(projectId) {
  const [cfg, proj, intake] = await Promise.all([
    loadFlagConfig(projectId),
    supabase.from('projects').select('name, customer_info').eq('id', projectId).maybeSingle().then(r => r.data),
    loadOrderIntake(projectId),
  ]);
  if (!cfg) return null;
  const { flag_id, colors, variations, same_logo_on_both_sides } = cfg;
  const { id: _i, project_id: _p, created_at: _c, submitted_at: _s, ...intakeFields } = intake || {};
  const bytes = new TextEncoder().encode(JSON.stringify(canonJson({
    flag_id, colors, variations, same_logo_on_both_sides,
    name: proj?.name ?? null, customer_info: proj?.customer_info ?? null, intake: intakeFields,
  })));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function sendPrestigeOrder(projectId, projectName, zipBlob, { prepareOnly = false, designHash = null, summaryPdf = null, note = '' } = {}) {
  const params = new URLSearchParams({ projectId, projectName, origin: window.location.origin, ...TEST_TO });
  if (prepareOnly) params.set('prepare', '1');
  if (designHash) params.set('designHash', designHash);
  const { data: { session } } = await supabase.auth.getSession();
  // Upload the zip straight to storage (staff RLS) so the edge function never
  // buffers it - big zips hit WORKER_LIMIT. Falls back to sending it in the body.
  let zipSent = false;
  if (session) {
    const zipPath = `prestige/${projectId}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.zip`;
    const { error: upErr } = await supabase.storage
      .from(PRINT_SHEETS_BUCKET)
      .upload(zipPath, zipBlob, { upsert: false, contentType: 'application/zip' });
    if (upErr) console.warn('Direct zip upload failed, sending via function', upErr);
    else { params.set('zipPath', zipPath); params.set('zipSize', String(zipBlob.size)); zipSent = true; }
  }
  const url = `${SUPABASE_URL}/functions/v1/send-prestige-order?${params}`;
  const token = session?.access_token || SUPABASE_ANON_KEY;
  // With a summary PDF the body is multipart (zip + summary, which the email
  // attaches); otherwise the raw zip, as before.
  let body = zipSent ? new Blob([]) : zipBlob;
  const headers = { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` };
  if (summaryPdf || note) {
    body = new FormData();
    if (!zipSent) body.append('zip', zipBlob, 'order.zip');
    if (summaryPdf) body.append('summary', new Blob([summaryPdf], { type: 'application/pdf' }), 'Order Summary.pdf');
    // Staff's note for the Prestige email (the function ignores it for anyone else).
    if (note) body.append('note', note);
  } else {
    headers['Content-Type'] = 'application/octet-stream';
  }
  const res = await fetch(url, { method: 'POST', headers, body });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Prestige send failed (${res.status}): ${text}`);
  }
  return res.json();
}

// Latest Prestige order for a project plus everyone who has downloaded it
// (staff/owner via RLS - see 20261014000000_prestige_orders.sql). Null when
// nothing has been sent to Prestige yet.
export async function loadLatestPrestigeOrder(projectId, { sentOnly = false, unsentOnly = false } = {}) {
  let q = supabase
    .from('prestige_orders')
    .select('id, filename, size_bytes, variation_count, flag_count, in_hand_date, created_at, sent_at, design_hash, delivery_status, delivery_detail, delivery_updated_at')
    .eq('project_id', projectId);
  if (sentOnly) q = q.not('sent_at', 'is', null);
  if (unsentOnly) q = q.is('sent_at', null);
  const { data: order, error } = await q
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!order) return null;
  const { data: downloads, error: dlErr } = await supabase
    .from('prestige_downloads')
    .select('downloaded_at')
    .eq('order_id', order.id)
    .order('downloaded_at', { ascending: true });
  if (dlErr) throw dlErr;
  return { ...order, downloads: downloads || [] };
}

// Most recent Prestige download across ALL of a project's orders - prepared-only
// pages and orders sent outside the platform included, regardless of design status.
// Null when Prestige has never downloaded anything.
export async function loadLatestPrestigeDownload(projectId) {
  const { data, error } = await supabase
    .from('prestige_downloads')
    .select('downloaded_at, prestige_orders!inner(project_id)')
    .eq('prestige_orders.project_id', projectId)
    .order('downloaded_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data ? { downloaded_at: data.downloaded_at } : null;
}

// Public download page backend. Without `download` returns metadata only; with
// it, logs the download and returns { url } (see prestige-download function).
async function prestigeCall(payload) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/prestige-download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  // The function sees Supabase at its internal address (http://kong:8000 in local
  // dev), which a browser can't reach - keep only path+query and use ours.
  if (body.url) { const u = new URL(body.url); body.url = `${SUPABASE_URL}${u.pathname}${u.search}`; }
  return body;
}

// `ref` is an order id, or { projectId } for a project that may not have an order yet.
const refOf = ref => (typeof ref === 'string' ? { id: ref } : ref);
export const prestigeDownload = (ref, download = false) => prestigeCall({ ...refOf(ref), download });

// Short-lived signed URL for the Order Summary PDF kept with the order.
export const prestigeSummaryUrl = ref => prestigeCall({ ...refOf(ref), summary: true });

// Saves/edits the flags tracking number ('' removes it). The server moves the design
// to Shipped (or back to Ordered when removed) and returns the refreshed page metadata.
export const setPrestigeTracking = (ref, tracking) => prestigeCall({ ...refOf(ref), setTracking: true, tracking });

// Line-up of flag projects for the public Prestige schedule page (key = access token).
export async function prestigeSchedule(key) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/prestige-schedule`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
    body: JSON.stringify({ key }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body.projects;
}

// Tracking number from the line-up page ('' removes it); returns { status, trackingNumber }.
export async function setPrestigeScheduleTracking(key, projectId, tracking) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/prestige-schedule`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
    body: JSON.stringify({ key, setTracking: true, projectId, tracking }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// Staff only (RLS): the access token behind /prestige-schedule?key=...
export async function loadPrestigeScheduleToken() {
  const { data, error } = await supabase.from('prestige_portal').select('schedule_token').limit(1).maybeSingle();
  if (error) throw error;
  return data?.schedule_token ?? null;
}

// Reports the outcome of a download attempt: event 'complete' logs a download,
// 'error' logs a failure (stage = sign | fetch | write). Never throws - logging
// must not turn a finished download into an error on the page.
export async function logPrestigeDownloadEvent(id, event, { stage, message } = {}) {
  try {
    await fetch(`${SUPABASE_URL}/functions/v1/prestige-download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      body: JSON.stringify({ id, event, stage, error: message }),
    });
  } catch (err) {
    console.error('Could not log download event', err);
  }
}

// Latest failed Prestige download across all of a project's orders, or null.
export async function loadLatestPrestigeDownloadError(projectId) {
  const { data, error } = await supabase
    .from('prestige_download_errors')
    .select('created_at, stage, error, prestige_orders!inner(project_id)')
    .eq('prestige_orders.project_id', projectId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data ? { created_at: data.created_at, stage: data.stage, error: data.error } : null;
}

// ── Print sheet email (staff/admin only) ────────────────────
const PRINT_SHEETS_BUCKET = 'print-sheets';

export async function uploadPrintSheet(projectId, productType, blob) {
  const path = `${projectId}/${productType}-${Date.now()}.zip`;
  const { error } = await supabase.storage
    .from(PRINT_SHEETS_BUCKET)
    .upload(path, blob, { upsert: false, contentType: 'application/zip' });
  if (error) throw error; // a non-staff caller sees a clear RLS-denied error here
  return path;
}

// Unlike callEdgeFunction() (always anon-key auth, fine for the token-gated
// send-proof-ready/send-order-confirmation), this carries the caller's real
// identity - the edge function re-derives role from this token itself and
// never trusts the client's own isStaffOrAdmin() check. Fails closed rather
// than falling back to the anon key like sendPrestigeOrder() does, since
// this is a privileged action with no legitimate anonymous caller.
export async function sendPrintSheetReady(payload) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Not signed in');
  const res = await fetch(`${SUPABASE_URL}/functions/v1/send-print-sheet-ready`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({ ...payload, ...TEST_TO }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Print sheet email failed (${res.status}): ${text}`);
  }
  return res.json();
}

// Browsing (not uploading) previously-generated print sheets - relies
// entirely on the print-sheets bucket's own staff/admin-only RLS (no
// ownership branch), same as uploadPrintSheet() above. createSignedUrl()/
// list() are evaluated against the caller's own JWT, not the anon key, so
// no edge function is needed just to mint a browse-time signed URL.
export async function listPrintSheets(projectId) {
  const { data, error } = await supabase.storage
    .from(PRINT_SHEETS_BUCKET)
    .list(projectId, { sortBy: { column: 'created_at', order: 'desc' } });
  if (error) throw error;
  return (data || [])
    .filter(f => f.id)
    .map(f => ({ name: f.name, path: `${projectId}/${f.name}`, createdAt: f.created_at }));
}

export async function getPrintSheetDownloadUrl(path, expiresIn = 300) {
  const { data, error } = await supabase.storage.from(PRINT_SHEETS_BUCKET).createSignedUrl(path, expiresIn);
  if (error) throw error;
  return data.signedUrl;
}

// ── Pipedrive (staff/admin only) ─────────────────────────────
// Forwards the caller's real JWT so the `pipedrive` edge function re-derives
// role itself (same as sendPrintSheetReady) - never the anon key, never a
// client-asserted role. Pipelines/stages are managed in Pipedrive; Studio only
// writes deals, so the one thing stored here is the status -> stage mapping.
async function callPipedrive(action, body = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Not signed in');
  const res = await fetch(`${SUPABASE_URL}/functions/v1/pipedrive`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({ action, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Pipedrive request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const pipedriveListPipelines = () => callPipedrive('list-pipelines');
export const pipedriveSearchDeals = (term, productType) => callPipedrive('search-deals', { term, productType });
export const pipedriveListBoard = (productType) => callPipedrive('list-board', { productType });
// Creates (or returns) the Studio project for a deal, prefilled from it. -> { projectId, created }
export const pipedriveCreateFromDeal = (dealId, productType) => callPipedrive('create-from-deal', { dealId, productType });
export const pipedriveGetDeal = (dealId) => callPipedrive('get-deal', { dealId });
// dealId = null unlinks. productType is 'flags' | 'hole-signs'.
export const pipedriveLinkDeal = (projectId, productType, dealId) =>
  callPipedrive('link-deal', { projectId, productType, dealId });

export async function loadPipedriveStageMap() {
  const { data, error } = await supabase
    .from('pipedrive_stage_map')
    .select('product_type, studio_status, pipeline_id, stage_id');
  if (error) throw error;
  return data;
}

// rows: [{ product_type, studio_status, pipeline_id, stage_id }]. A status left
// unmapped is simply absent (the sync skips it), so unmapped = delete the row.
export async function savePipedriveStageMap(rows, unmapped) {
  if (rows.length) {
    const { error } = await supabase
      .from('pipedrive_stage_map')
      .upsert(rows.map(r => ({ ...r, updated_at: new Date().toISOString() })), { onConflict: 'product_type,studio_status' });
    if (error) throw error;
  }
  for (const u of unmapped) {
    const { error } = await supabase
      .from('pipedrive_stage_map')
      .delete()
      .eq('product_type', u.product_type)
      .eq('studio_status', u.studio_status);
    if (error) throw error;
  }
}

// Which Pipedrive stage means "Committed" (auto-creates a Studio project). One row per product;
// absent/disabled = feature off. Staff/admin only via RLS.
export async function loadPipedriveAutocreateConfig() {
  const { data, error } = await supabase
    .from('pipedrive_autocreate_config')
    .select('product_type, pipeline_id, stage_id, enabled');
  if (error) throw error;
  return data;
}

// stage = { pipeline_id, stage_id } or null (null removes the row = auto-create off).
export async function savePipedriveAutocreateConfig(productType, stage) {
  if (!stage) {
    const { error } = await supabase.from('pipedrive_autocreate_config').delete().eq('product_type', productType);
    if (error) throw error;
    return;
  }
  const { error } = await supabase
    .from('pipedrive_autocreate_config')
    .upsert({ product_type: productType, ...stage, enabled: true, updated_at: new Date().toISOString() }, { onConflict: 'product_type' });
  if (error) throw error;
}

// Latest Pipedrive sync attempt for one design (staff/admin only via RLS; null for anyone
// else or when nothing has synced yet). Rows are written by the admin_actions trigger, the
// `pipedrive` edge function and the retry cron - see 20261117020000_pipedrive_sync_log.sql.
export async function loadLatestPipedriveSync(projectId, productType) {
  const { data, error } = await supabase
    .from('pipedrive_sync_log')
    .select('state, attempts, retryable, last_error, studio_status, updated_at')
    .eq('project_id', projectId)
    .eq('product_type', productType)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

// Staff "Retry now": re-syncs the design's CURRENT status (the function reads it itself),
// and records a fresh sync_log row, so repeating it is safe.
export const pipedriveMoveDeal = (projectId, productType) =>
  callPipedrive('move-deal', { projectId, productType });

// Projects linked to a Pipedrive deal, keyed for the board view (staff/admin; RLS lets them read all).
export async function listPipedriveLinkedProjects(productType) {
  const col = productType === 'flags' ? 'pipedrive_flags_deal_id' : 'pipedrive_hs_deal_id';
  // Same shape listProjects() returns, so the landing page's status/deadline filters apply as-is.
  const { data, error } = await supabase
    .from('projects')
    .select(`id, name, customer_info, pipedrive_flags_deal_id, pipedrive_hs_deal_id, order_intakes(event_date, country), flag_config(id, status), hole_sign_config(id, status)`)
    .not(col, 'is', null)
    .limit(2000);
  if (error) throw error;
  return data;
}
