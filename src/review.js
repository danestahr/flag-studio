import './icons.js';
import { S, findLogo, loadTemplateBack } from './state.js';
import { FLAGS, LISTED_FLAGS } from './data.js';
import { HS_DEFAULT_TEMPLATES } from './hole-sign-data.js';
import { getFlag, renderInto, preloadLogoAspects, withMasterText, tplImages, customTplImages, normaliseLogos, resolveColors, printOpts, backSpecOf, showsBackFace } from './render.js';
import { loadAllFlags } from './svgLoader.js';
import { getProjectByToken, loadLogosForProject, submitFeedback, getFeedback, supabase, createReviewClient, clientApproveDesignProof, clientRejectDesignProof, clientSetVariationQty, sendReviewDecision, sendApprovalConfirmation, uploadFeedbackLogo, loadOrderIntake } from './supabase.js';
import { renderHoleSignInto } from './hole-sign-render.js';
import { esc } from './dom-utils.js';

const root = document.getElementById('reviewRoot');
const localFeedback = {};    // flags: { [variation_id]: { status, note, resolved } }
const localHsFeedback = {};  // hole signs: same
const submittedFlags = new Set();   // variation_ids loaded from DB (already submitted)
const submittedHs    = new Set();
let previousReviewerName = '';
let previousReviewerEmail = '';
let previousGeneralNote = '';
let hsState = null;
let hsVariations = [];
let projectId = null;
let projectName = null;
let reviewToken = null;
let reviewClient = null;
let configChannel = null;
let currentProject = null;
// 'flags' | 'hole-signs' | null (null = not yet decided; renderPage() picks a
// default once it knows which product types this project actually has).
// Seeded from the ?tab= URL param so a gallery's "share for review" link can
// deep-link a reviewer straight to the relevant product.
let activeTab = null;
let scopedTab = null;   // set from ?tab=; hides the other product entirely

// Loads the flag design (template, colors, variations, logo library) from a
// freshly-fetched project record into `S`. Shared by the initial load and the
// realtime refresh so the designer's edits don't require the customer to
// reload the page to see them.
async function loadFlagsInto(project) {
  const flagCfg = project.flagConfig;
  if (!flagCfg) { S.variations = []; return; }
  S.flagId = flagCfg.flag_id;
  S.colors = flagCfg.colors || {};
  try { S.library = await loadLogosForProject(project.id, reviewClient); } catch { S.library = []; }
  await preloadLogoAspects(S.library);
  const varData = flagCfg.variations || [];
  const varItems = Array.isArray(varData) ? varData : (varData.items || []);
  S.logoLayout = Array.isArray(varData) ? 'single' : (varData.layout || 'single');
  S.gsTag = Array.isArray(varData) ? false : (varData.gsTag ?? false);
  S.gsTagMode = Array.isArray(varData) ? 'auto' : (varData.gsTagMode ?? 'auto');
  S.textLayers = Array.isArray(varData) ? [] : (varData.textLayers || []);
  S.imageLayers = Array.isArray(varData) ? [] : (varData.imageLayers || []);
  loadTemplateBack(varData);
  S.printSpec = Array.isArray(varData) ? 'legacy' : (varData.printSpec ?? 'legacy');
  await preloadLogoAspects([...S.imageLayers, ...S.backImageLayers, ...customTplImages(varItems)]);
  S.variations = varItems.map(v => ({ ...v }));
  await loadAllFlags(FLAGS);
  const activeFlag = FLAGS.find(f => f.id === S.flagId);
  if (activeFlag?.logoZoneSets && S.logoLayout) {
    activeFlag.logoZones = activeFlag.logoZoneSets[S.logoLayout] || activeFlag.logoZones;
  }
}

// Same idea as loadFlagsInto, for the hole-sign design.
function loadHsInto(project) {
  const hsCfg = project.holeSignConfig;
  if (!hsCfg) { hsState = null; hsVariations = []; return; }
  // Spread all fields from `colors` so new design properties are picked up
  // automatically when the hole sign editor adds them, without needing to
  // manually update this page. `template_style` lives as a top-level DB
  // column, not inside `colors`, so it's merged in separately.
  hsState = {
    templateStyle: hsCfg.template_style || 'hole-sign-1',
    ...(hsCfg.colors || {}),
  };
  hsVariations = hsCfg.variations || [];
}

// Re-fetches the design (not feedback — that's a separate concern the
// reviewer's own actions already keep in sync) and re-renders. Any
// not-yet-submitted local approve/edit selections survive since `localFeedback`
// /`localHsFeedback` are keyed by variation id and untouched here.
async function reloadDesigns() {
  try {
    const project = await getProjectByToken(reviewToken, reviewClient);
    currentProject = project;
    await loadFlagsInto(project);
    loadHsInto(project);
    renderPage(project);
  } catch (err) {
    console.error('Could not refresh review page with latest design:', err);
  }
}

function subscribeToDesignChanges() {
  if (configChannel) configChannel.unsubscribe();
  configChannel = supabase
    .channel('review-config-' + projectId)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'flag_config', filter: `project_id=eq.${projectId}` }, reloadDesigns)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'hole_sign_config', filter: `project_id=eq.${projectId}` }, reloadDesigns)
    .subscribe();
}

// A variation can override the project's flag template/colors/GS-tag
// (mirrors the same resolution used in the designer's own gallery).
function getVarFlag(v) {
  if (!v) return getFlag();
  const id = v.flagId || S.flagId;
  return FLAGS.find(f => f.id === id) || getFlag();
}
function getVarColors(v) { return (v && v.colors) ? v.colors : S.colors; }
function getVarGsTagOpts(v) {
  if (!v || (v.gsTag === undefined && v.gsTagMode === undefined)) return null;
  return { enabled: v.gsTag ?? S.gsTag, mode: v.gsTagMode ?? S.gsTagMode };
}

async function init() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token');
  if (!token) { showError('Invalid review link.'); return; }
  reviewToken = token;
  reviewClient = createReviewClient(token);

  // Deep-link support: a gallery's "share for review" link carries
  // ?tab=flags or ?tab=hole-signs so the reviewer lands on the product they
  // were actually shown, instead of always defaulting to flags first.
  const tabParam = params.get('tab');
  activeTab = (tabParam === 'flags' || tabParam === 'hole-signs') ? tabParam : null;
  // A link carrying ?tab= is a per-product link: it shows only that design.
  // (Same share token as the project - this scopes the page, it isn't a
  // separate credential.) Without ?tab= both designs show, as before.
  scopedTab = activeTab;

  root.innerHTML = '<div class="rv-loading">Loading…</div>';

  try {
    const project = await getProjectByToken(token, reviewClient);
    currentProject = project;
    projectId = project.id;
    projectName = project.name;

    // ── Flags ──────────────────────────────────────────────
    await loadFlagsInto(project);
    if (project.flagConfig) {
      try {
        (await getFeedback(project.id, 'flags', reviewClient)).forEach(f => {
          localFeedback[f.variation_id] = { status: f.status, note: f.note || '', resolved: f.resolved || false };
          submittedFlags.add(f.variation_id);
          if (!previousReviewerName && f.reviewer_name) previousReviewerName = f.reviewer_name;
          if (!previousReviewerEmail && f.reviewer_email) previousReviewerEmail = f.reviewer_email;
          if (!previousGeneralNote && f.general_note) previousGeneralNote = f.general_note;
        });
      } catch (e) { console.warn('Could not load flag feedback:', e); }
    }

    // ── Hole signs ─────────────────────────────────────────
    loadHsInto(project);
    if (project.holeSignConfig) {
      try {
        (await getFeedback(project.id, 'hole-signs', reviewClient)).forEach(f => {
          localHsFeedback[f.variation_id] = { status: f.status, note: f.note || '', resolved: f.resolved || false };
          submittedHs.add(f.variation_id);
          if (!previousReviewerName && f.reviewer_name) previousReviewerName = f.reviewer_name;
          if (!previousReviewerEmail && f.reviewer_email) previousReviewerEmail = f.reviewer_email;
          if (!previousGeneralNote && f.general_note) previousGeneralNote = f.general_note;
        });
      } catch (e) { console.warn('Could not load hole sign feedback:', e); }
    }

    // A returning reviewer's own prior submission wins; otherwise default the
    // name/email fields to the project's known contact details - customer_info
    // (staff-corrected) falling back to the original order intake, same
    // precedence as the Customer details modal in project.js.
    if (!previousReviewerName || !previousReviewerEmail) {
      const ci = project.customer_info || {};
      let intake = null;
      try { intake = await loadOrderIntake(project.id); } catch { intake = null; }
      if (!previousReviewerName) previousReviewerName = ci.contact_name ?? intake?.contact_name ?? '';
      if (!previousReviewerEmail) previousReviewerEmail = ci.contact_email ?? intake?.contact_email ?? '';
    }

    renderPage(project);
    subscribeToDesignChanges();
  } catch (err) {
    console.error('Review page failed to load:', err);
    showError('Could not load this review. The link may be invalid or expired.');
  }
}

function showError(msg) {
  root.innerHTML = `<div class="rv-error"><p style="font-size:15px;color:var(--gray-600)">${msg}</p></div>`;
}

function getEffectiveStatus(fb) {
  if (!fb || !fb.status) return 'pending';
  if (fb.status === 'approved') return 'approved';
  if (fb.status === 'rejected') return 'rejected';
  if (fb.status === 'needs_edits' && !fb.resolved) return 'needs_edits';
  return 'pending';
}

function updateSummary() {
  const total = S.variations.length;
  if (!total) return;
  const approved = S.variations.filter(v => getEffectiveStatus(localFeedback[v.id]) === 'approved').length;
  const edits    = S.variations.filter(v => getEffectiveStatus(localFeedback[v.id]) === 'needs_edits').length;
  const rejected = S.variations.filter(v => getEffectiveStatus(localFeedback[v.id]) === 'rejected').length;
  const pending  = total - approved - edits - rejected;
  const el = document.getElementById('rcApproved');
  if (!el) return;
  document.getElementById('rcApproved').textContent = `${approved} approved`;
  document.getElementById('rcRejected').textContent = `${rejected} not wanted`;
  document.getElementById('rcEdits').textContent    = `${edits} needs edits`;
  document.getElementById('rcPending').textContent  = `${pending} pending`;
  document.getElementById('rvBarApproved').style.width = `${(approved / total) * 100}%`;
  document.getElementById('rvBarEdits').style.width    = `${(edits   / total) * 100}%`;
}

// ── Flag card helpers ─────────────────────────────────────────────────────────

// Renders both faces of a flag variation. When "same front & back" is on
// (the default) the back mirrors the front's logos/text, matching gallery.js.
function renderFlagFaces(frontEl, backEl, v) {
  const frontLogos = v.logos || v.assignment || [];
  const back = backSpecOf(v);
  if (frontEl) renderInto(frontEl, frontLogos, 'front', false, getVarFlag(v), getVarColors(v), withMasterText(v), getVarGsTagOpts(v), tplImages(v), printOpts(getVarFlag(v)));
  if (backEl && !showsBackFace(v)) {
    (backEl.parentElement?.parentElement?.classList.contains('rv-dual-preview') ? backEl.parentElement : backEl).style.display = 'none';
  } else if (backEl) renderInto(backEl, back.logos, 'back', back.mirrored, getVarFlag(v), getVarColors(v), back.textLayers, getVarGsTagOpts(v), back.imageLayers, printOpts(getVarFlag(v)));
}

function collapseRejectedCard(card, v, map, thumbHtml, renderThumbs) {
  card.className = 'rv-card rv-rejected rv-card-collapsed';
  card.innerHTML = `
    <div class="rv-collapsed-row">
      ${thumbHtml}
      <div class="rv-vname">${esc(v.name)} <span class="rv-qty">&times; ${parseInt(v.qty, 10) || 1}</span></div>
      <span class="rv-status-badge rejected"><i class="fa-solid fa-ban" aria-hidden="true"></i> Not wanted</span>
      <button class="rv-unapprove-btn" id="rvundo-${v.id}">Undo</button>
    </div>`;
  renderThumbs(card);
  card.querySelector('#rvundo-' + v.id)?.addEventListener('click', () => unapproveVariation(map, v.id));
}

function collapseCard(card, v) {
  card.className = 'rv-card rv-approved rv-card-collapsed';
  card.innerHTML = `
    <div class="rv-collapsed-row">
      <div class="rv-collapsed-thumb" id="rvct-${v.id}"></div>
      <div class="rv-collapsed-thumb" id="rvct-back-${v.id}"></div>
      <div class="rv-vname">${esc(v.name)} <span class="rv-qty">&times; ${parseInt(v.qty, 10) || 1}</span></div>
      <span class="rv-status-badge approved"><i class="fa-solid fa-check" aria-hidden="true"></i> Approved</span>
      <button class="rv-unapprove-btn" id="rvunapprove-${v.id}">Unapprove</button>
    </div>`;
  renderFlagFaces(card.querySelector('#rvct-' + v.id), card.querySelector('#rvct-back-' + v.id), v);
  card.querySelector('#rvunapprove-' + v.id)?.addEventListener('click', () => unapproveVariation(localFeedback, v.id));
}

function collapseFlagRejected(card, v) {
  collapseRejectedCard(card, v, localFeedback,
    `<div class="rv-collapsed-thumb" id="rvct-${v.id}"></div><div class="rv-collapsed-thumb" id="rvct-back-${v.id}"></div>`,
    c => renderFlagFaces(c.querySelector('#rvct-' + v.id), c.querySelector('#rvct-back-' + v.id), v));
}

function collapseHsRejected(card, v) {
  collapseRejectedCard(card, v, localHsFeedback,
    `<div class="hs-rv-thumb" id="hscthumb-${v.id}"></div>`,
    c => {
      const el = c.querySelector('#hscthumb-' + v.id);
      const state = effectiveHsState(v);
      if (el && state) renderHoleSignInto(el, state, v);
    });
}

// Reverts a locally/previously approved variation back to pending so the
// reviewer can change their mind before (or after) submitting. Only clears
// local UI state — a variation that was already submitted as 'approved'
// stays that way in the DB until the reviewer submits a new decision for it
// (submitFeedback upserts by variation_id, so the next submit overwrites it).
function unapproveVariation(map, variationId) {
  const fb = map[variationId];
  if (fb) delete fb.status;
  renderPage(currentProject);
}

window.approveAll = function () {
  S.variations.forEach(v => {
    if (['approved', 'rejected'].includes(getEffectiveStatus(localFeedback[v.id]))) return;
    localFeedback[v.id] = { ...(localFeedback[v.id] || {}), status: 'approved' };
    const card = document.getElementById('rvc-' + v.id);
    if (card) collapseCard(card, v);
  });
  updateSummary();
};

function updateHsSummary() {
  const total = hsVariations.length;
  if (!total) return;
  const approved = hsVariations.filter(v => getEffectiveStatus(localHsFeedback[v.id]) === 'approved').length;
  const edits    = hsVariations.filter(v => getEffectiveStatus(localHsFeedback[v.id]) === 'needs_edits').length;
  const rejected = hsVariations.filter(v => getEffectiveStatus(localHsFeedback[v.id]) === 'rejected').length;
  const pending  = total - approved - edits - rejected;
  const el = document.getElementById('hsrcApproved');
  if (!el) return;
  document.getElementById('hsrcApproved').textContent = `${approved} approved`;
  document.getElementById('hsrcRejected').textContent = `${rejected} not wanted`;
  document.getElementById('hsrcEdits').textContent    = `${edits} needs edits`;
  document.getElementById('hsrcPending').textContent  = `${pending} pending`;
  document.getElementById('hsrvBarApproved').style.width = `${(approved / total) * 100}%`;
  document.getElementById('hsrvBarEdits').style.width    = `${(edits   / total) * 100}%`;
}

window.approveAllHs = function () {
  hsVariations.forEach(v => {
    if (['approved', 'rejected'].includes(getEffectiveStatus(localHsFeedback[v.id]))) return;
    localHsFeedback[v.id] = { ...(localHsFeedback[v.id] || {}), status: 'approved' };
    const card = document.getElementById('hsc-' + v.id);
    if (card) collapseHsCard(card, v);
  });
  updateHsSummary();
};

// ── Hole sign card helpers ────────────────────────────────────────────────────

// Mirrors the per-variation template resolution in hs/state.js getEffectiveState,
// without the editing-draft logic (not applicable on the review page).
function effectiveHsState(v) {
  if (!hsState) return null;
  const out = { ...hsState };
  if (v?.template) {
    if (v.template.templateStyle) out.templateStyle = v.template.templateStyle;
    if (v.template.background)    out.background    = v.template.background;
    if (v.template.topText)       out.topText       = v.template.topText;
    if (v.template.bottomText)    out.bottomText    = v.template.bottomText;
    if (v.template.bannerTop)     out.bannerTop     = v.template.bannerTop;
    if (v.template.bannerBottom)  out.bannerBottom  = v.template.bannerBottom;
    if (v.template.templateLogos) out.templateLogos = v.template.templateLogos;
  }
  // Quick-edited per-slot sponsor logo overrides (see getEffectiveState in
  // hs/state.js) — without this, a variation whose sponsor logo was swapped
  // via a quick-edit (rather than a full v.template snapshot) would render
  // here with the unmodified template logo, and the "replace a logo" quick-pick
  // below would offer the wrong current image to replace.
  if (v?.templateLogoOverrides) {
    const slots = (out.templateLogos?.slots || []).map((s, i) => {
      const ov = v.templateLogoOverrides[i];
      return ov ? { ...s, ...ov } : s;
    });
    out.templateLogos = { ...out.templateLogos, slots };
  }
  return out;
}

function collapseHsCard(card, v) {
  card.className = 'rv-card rv-approved rv-card-collapsed';
  card.innerHTML = `
    <div class="rv-collapsed-row">
      <div class="hs-rv-thumb" id="hscthumb-${v.id}"></div>
      <div class="rv-vname">${esc(v.name)} <span class="rv-qty">&times; ${parseInt(v.qty, 10) || 1}</span></div>
      <span class="rv-status-badge approved"><i class="fa-solid fa-check" aria-hidden="true"></i> Approved</span>
      <button class="rv-unapprove-btn" id="hsunapprove-${v.id}">Unapprove</button>
    </div>`;
  const el = card.querySelector('#hscthumb-' + v.id);
  const state = effectiveHsState(v);
  if (el && state) renderHoleSignInto(el, state, v);
  card.querySelector('#hsunapprove-' + v.id)?.addEventListener('click', () => unapproveVariation(localHsFeedback, v.id));
}

// ── Page render ───────────────────────────────────────────────────────────────

// A design only becomes visible to the reviewer once a proof has actually
// gone out for it - 'draft'/'submitted' mean the designer hasn't shared
// anything yet, so there's nothing here for the reviewer to look at even if
// the design already has variations. Without this, a project with (say)
// flags proof_sent but hole signs still mid-draft would show a Hole Signs
// tab the client was never actually invited to review.
const SENT_FOR_REVIEW_STATUSES = ['proof_sent', 'needs_changes', 'approved', 'sent_to_print', 'shipped'];
function isSentForReview(status) { return SENT_FOR_REVIEW_STATUSES.includes(status); }

// Shared by renderPage (drives the locked/approved UI per tab) and the
// post-submit success screen (which needs to know if the *whole* project -
// every product type it actually has, not just the one tab just submitted -
// just became fully approved).
function computeApprovalState() {
  const hasFlags = scopedTab !== 'hole-signs' && S.variations.length > 0 && isSentForReview(currentProject?.flagConfig?.status);
  const hasHoleSigns = scopedTab !== 'flags' && hsVariations.length > 0 && isSentForReview(currentProject?.holeSignConfig?.status);

  // Locked when every variation of that product type has been submitted with
  // feedback that is still active (approved, or needs_edits and not yet
  // resolved). In that state the reviewer has nothing left to submit for
  // that product until the designer responds, so its submit row disappears.
  const allFlagsLocked = !hasFlags || S.variations.every(v => {
    const fb = localFeedback[v.id];
    if (!submittedFlags.has(v.id)) return false;
    return fb?.status === 'approved' || fb?.status === 'rejected' || (fb?.status === 'needs_edits' && !fb?.resolved);
  });
  const allHsLocked = !hasHoleSigns || hsVariations.every(v => {
    const fb = localHsFeedback[v.id];
    if (!submittedHs.has(v.id)) return false;
    return fb?.status === 'approved' || fb?.status === 'rejected' || (fb?.status === 'needs_edits' && !fb?.resolved);
  });
  const allLocked = (hasFlags || hasHoleSigns) && allFlagsLocked && allHsLocked
    && (submittedFlags.size > 0 || submittedHs.size > 0);

  // All approved is a strict subset of locked — every variation has status='approved'.
  // "Not wanted" variations don't block approval, but at least one must be kept.
  const isApprovedSet = (vars, map) => vars.every(v => ['approved', 'rejected'].includes(map[v.id]?.status))
    && vars.some(v => map[v.id]?.status === 'approved');
  const allFlagsApproved = !hasFlags || isApprovedSet(S.variations, localFeedback);
  const allHsApproved    = !hasHoleSigns || isApprovedSet(hsVariations, localHsFeedback);
  const allApproved = allLocked && allFlagsApproved && allHsApproved;

  // "Revising": the client has sent notes and the designer is working on
  // them. Hide the design entirely so a refresh can't expose work in
  // progress. Covers staff kick-back (needs_changes) and a submitted
  // edit request that staff haven't yet answered with a new proof.
  const isRevising = (cfg, vars, map, submitted) => {
    if (cfg?.status === 'needs_changes') return true;
    if (cfg?.status !== 'proof_sent') return false;
    return vars.length > 0 && vars.every(v => submitted.has(v.id))
      && vars.some(v => map[v.id]?.status === 'needs_edits' && !map[v.id]?.resolved);
  };
  const flagsRevising = hasFlags && isRevising(currentProject?.flagConfig, S.variations, localFeedback, submittedFlags);
  const hsRevising = hasHoleSigns && isRevising(currentProject?.holeSignConfig, hsVariations, localHsFeedback, submittedHs);

  return { flagsRevising, hsRevising, hasFlags, hasHoleSigns, allFlagsLocked, allHsLocked, allLocked, allFlagsApproved, allHsApproved, allApproved };
}

// Per-variation quantity stepper on the proof. Editable only while that
// design's proof is out for review (the RPC enforces the same); otherwise
// read-only. `kind` is 'flags' or 'hole-signs'.
const QTY_KINDS = {
  'flags':      { cfg: 'flagConfig',      list: () => S.variations, summary: '#rvSummary .rv-summary-total',   noun: 'flag' },
  'hole-signs': { cfg: 'holeSignConfig',  list: () => hsVariations, summary: '#hsRvSummary .rv-summary-total', noun: 'sign' },
};

function qtyStepperHtml(v, kind) {
  const qty = parseInt(v.qty, 10) || 1;
  if (currentProject?.[QTY_KINDS[kind].cfg]?.status !== 'proof_sent') {
    return `<span class="rv-qty">&times; ${qty}</span>`;
  }
  return `<span class="rv-qty-stepper qty-stepper" data-qty-for="${v.id}">
    <button class="qty-btn" type="button" data-qty-step="-1" aria-label="Decrease quantity"><i class="fa-solid fa-minus" aria-hidden="true"></i></button>
    <input class="var-qty-input" type="number" min="1" step="1" value="${qty}" aria-label="Quantity for ${esc(v.name)}">
    <button class="qty-btn" type="button" data-qty-step="1" aria-label="Increase quantity"><i class="fa-solid fa-plus" aria-hidden="true"></i></button>
  </span>`;
}

async function commitQty(kind, v, raw, input) {
  const { list, summary, noun } = QTY_KINDS[kind];
  const next = Math.max(1, parseInt(raw, 10) || 1);
  const prev = parseInt(v.qty, 10) || 1;
  input.value = next;
  if (next === prev) return;
  try {
    await clientSetVariationQty(projectId, kind, v.id, next, reviewClient);
    v.qty = next;
    const items = list();
    const total = items.reduce((sum, x) => sum + (parseInt(x.qty, 10) || 1), 0);
    const n = items.length;
    const el = document.querySelector(summary);
    if (el) el.innerHTML = `${n} variation${n === 1 ? '' : 's'} &middot; ${total} ${noun}${total === 1 ? '' : 's'} total`;
  } catch (e) {
    console.warn('Could not update quantity:', e);
    input.value = prev;
    alert('Could not update the quantity. Please try again.');
  }
}

function wireQty(card, v, kind) {
  const wrap = card.querySelector('.rv-qty-stepper');
  if (!wrap) return;
  const input = wrap.querySelector('input');
  wrap.querySelectorAll('[data-qty-step]').forEach(btn => btn.addEventListener('click', () =>
    commitQty(kind, v, (parseInt(input.value, 10) || 1) + parseInt(btn.dataset.qtyStep, 10), input)));
  input.addEventListener('change', () => commitQty(kind, v, input.value, input));
}

function renderPage(project) {
  currentProject = project;
  const { flagsRevising, hsRevising, hasFlags, hasHoleSigns, allFlagsLocked, allHsLocked, allLocked, allFlagsApproved, allHsApproved, allApproved } = computeApprovalState();
  const showTabs = hasFlags && hasHoleSigns;
  const n = S.variations.length;
  const flagTotalQty = S.variations.reduce((sum, v) => sum + (parseInt(v.qty, 10) || 1), 0);
  const hsTotalQty = hsVariations.reduce((sum, v) => sum + (parseInt(v.qty, 10) || 1), 0);

  // Keep activeTab valid for whatever this project actually has — falls
  // back to whichever product type exists when unset (fresh load with no
  // ?tab= param) or when it pointed at a type this project doesn't have.
  if (!activeTab || (activeTab === 'flags' && !hasFlags) || (activeTab === 'hole-signs' && !hasHoleSigns)) {
    activeTab = hasFlags ? 'flags' : 'hole-signs';
  }

  const meta = hasFlags && hasHoleSigns ? 'Flags & Hole Signs' : hasFlags ? 'Flags' : hasHoleSigns ? 'Hole Signs' : '';

  // The instructions banner reflects whichever product is on screen right
  // now (the active tab), not the other one — a reviewer who just finished
  // flags shouldn't be told to keep reviewing because hole signs are still
  // pending underneath a tab they're not looking at.
  const hasAny = hasFlags || hasHoleSigns;
  const activeIsFlags = showTabs ? activeTab === 'flags' : hasFlags;
  const activeApproved = hasAny && (activeIsFlags ? allFlagsApproved : allHsApproved);
  const activeLocked   = hasAny && (activeIsFlags ? allFlagsLocked   : allHsLocked);
  const activeRevising = hasAny && (activeIsFlags ? flagsRevising : hsRevising);

  const instructionsText = activeApproved
    ? 'Approved — this design will be sent to print.'
    : activeLocked
      ? 'Feedback has been received. The designer will notify you once changes are made.'
      : 'Review each variation below. Mark it as approved or request changes — add a note to explain what needs adjusting.';

  const instructionsClass = activeApproved
    ? ' rv-instructions-approved'
    : activeLocked
      ? ' rv-instructions-locked'
      : '';

  // Design-level approver identity (stamped by client_approve_design_proof
  // at the moment of approval) - not the same thing as previousReviewerName/
  // Email above, which is prefilled from the latest variation_feedback row
  // and can point at whoever most recently submitted ANY feedback, not
  // necessarily the person who approved.
  const approvedCfg = activeIsFlags ? project.flagConfig : project.holeSignConfig;
  const approverName = approvedCfg?.approved_by_name;
  const approverEmail = approvedCfg?.approved_by_email;
  const approvedByHtml = activeApproved && (approverName || approverEmail)
    ? `<div class="rv-approved-by">Approved by ${esc(approverName || '')}${approverEmail ? ` (${esc(approverEmail)})` : ''}</div>`
    : '';

  // Staff's note for the proof currently out for review (also in the email).
  const proofNote = approvedCfg?.status === 'proof_sent' ? approvedCfg.proof_note : '';
  const proofNoteHtml = proofNote
    ? `<div class="rv-proof-note"><div class="rv-field-label">A note from your designer</div><div class="rv-proof-note-text">${esc(proofNote)}</div></div>`
    : '';

  // The name/email/general-note fields stay single, project-wide values
  // (only freeze once truly everything is locked) — unlike the instructions
  // banner, there's only ever one reviewer identity regardless of which tab
  // is active. Once the active tab's design is fully approved there's
  // nothing left to submit for it, so the contact/notes fields (and the
  // variations grid below, see allFlagsApproved/allHsApproved) disappear
  // entirely rather than lingering as a read-only summary - if the other
  // product type still needs review, switching tabs brings them right back.
  const nameRow = activeApproved
    ? ''
    : allLocked
      ? ((previousReviewerName || previousReviewerEmail || previousGeneralNote)
          ? `<div class="rv-name-row">
               ${previousReviewerName ? `<div class="rv-field"><div class="rv-field-label">Your name</div><div class="rv-name-readonly">${esc(previousReviewerName)}</div></div>` : ''}
               ${previousReviewerEmail ? `<div class="rv-field"><div class="rv-field-label">Your email</div><div class="rv-name-readonly">${esc(previousReviewerEmail)}</div></div>` : ''}
               ${previousGeneralNote ? `<div class="rv-field"><div class="rv-field-label">Notes</div><div class="rv-name-readonly">${esc(previousGeneralNote)}</div></div>` : ''}
             </div>`
          : '')
      : `<div class="rv-name-row">
           <div class="rv-field">
             <div class="rv-field-label">Full name *</div>
             <input class="rv-name-input" id="reviewerName" type="text" placeholder="e.g. Sarah Johnson" value="${esc(previousReviewerName)}">
           </div>
           <div class="rv-field">
             <div class="rv-field-label">Email *</div>
             <input class="rv-name-input" id="reviewerEmail" type="email" placeholder="e.g. sarah@email.com" value="${esc(previousReviewerEmail)}">
           </div>
           <div class="rv-field">
             <div class="rv-field-label">General notes</div>
             <textarea class="rv-note rv-general-note" id="reviewerGeneralNote" placeholder="Anything else we should know?">${esc(previousGeneralNote)}</textarea>
           </div>
         </div>`;

  const tabsHtml = showTabs ? `
    <div class="rv-product-tabs">
      <button class="rv-product-tab${activeTab === 'flags' ? ' active' : ''}" onclick="setActiveTab('flags')"><i class="fa-solid fa-flag" aria-hidden="true"></i> Flags</button>
      <button class="rv-product-tab${activeTab === 'hole-signs' ? ' active' : ''}" onclick="setActiveTab('hole-signs')"><i class="fa-solid fa-signs-post" aria-hidden="true"></i> Hole Signs</button>
    </div>` : '';

  root.innerHTML = `
    <div class="rv-root">
      ${activeApproved ? '' : `<div class="rv-hero">
        <div class="rv-hero-tag">Design Review</div>
        <div class="rv-project">${esc(project.name) || 'Review'}</div>
        <div class="rv-meta">${meta}</div>
      </div>`}
      ${tabsHtml}
      ${activeRevising ? confirmCardHtml('Your notes are being reviewed', "The designer is reviewing your notes and will let you know when they're ready for review.") : activeApproved ? `${confirmCardHtml('Approved', 'This design will be sent to print.')}${approvedByHtml}` : `<div class="rv-info-section">
        ${proofNoteHtml}
        <div class="rv-instructions${instructionsClass}">${instructionsText}</div>
        ${nameRow}
      </div>`}

      ${hasFlags && !flagsRevising ? `
        <div class="rv-tab-panel" data-tab="flags"${showTabs && activeTab !== 'flags' ? ' hidden' : ''}>
          ${allFlagsApproved ? '' : `
          <div class="rv-summary" id="rvSummary">
            <div class="rv-summary-left">
              <div class="rv-summary-total">${n} variation${n === 1 ? '' : 's'} &middot; ${flagTotalQty} flag${flagTotalQty === 1 ? '' : 's'} total</div>
              <div class="rv-summary-counts">
                <span class="rv-count approved" id="rcApproved">0 approved</span>
                <span class="rv-count needs-edits" id="rcEdits">0 needs edits</span>
                <span class="rv-count rejected" id="rcRejected">0 not wanted</span>
                <span class="rv-count pending" id="rcPending">${n} pending</span>
              </div>
              <div class="rv-progress-bar">
                <div class="rv-progress-approved" id="rvBarApproved" style="width:0%"></div>
                <div class="rv-progress-edits" id="rvBarEdits" style="width:0%"></div>
              </div>
            </div>
            <button class="rv-approve-all-btn" onclick="approveAll()">Approve all</button>
          </div>
          <div class="rv-variations" id="rvVariations"></div>
          ${allFlagsLocked ? '' : `
          <div class="rv-submit-row">
            <button class="rv-submit-btn" id="rvSubmit" onclick="submitProductReview('flags')">Submit flag feedback <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></button>
          </div>`}`}
        </div>
      ` : ''}

      ${hasHoleSigns && !hsRevising ? `
        <div class="rv-tab-panel" data-tab="hole-signs"${showTabs && activeTab !== 'hole-signs' ? ' hidden' : ''}>
          ${allHsApproved ? '' : `
          <div class="rv-summary" id="hsRvSummary">
            <div class="rv-summary-left">
              <div class="rv-summary-total">${hsVariations.length} variation${hsVariations.length === 1 ? '' : 's'} &middot; ${hsTotalQty} sign${hsTotalQty === 1 ? '' : 's'} total</div>
              <div class="rv-summary-counts">
                <span class="rv-count approved" id="hsrcApproved">0 approved</span>
                <span class="rv-count needs-edits" id="hsrcEdits">0 needs edits</span>
                <span class="rv-count rejected" id="hsrcRejected">0 not wanted</span>
                <span class="rv-count pending" id="hsrcPending">${hsVariations.length} pending</span>
              </div>
              <div class="rv-progress-bar">
                <div class="rv-progress-approved" id="hsrvBarApproved" style="width:0%"></div>
                <div class="rv-progress-edits" id="hsrvBarEdits" style="width:0%"></div>
              </div>
            </div>
            <button class="rv-approve-all-btn" onclick="approveAllHs()">Approve all</button>
          </div>
          <div class="rv-variations" id="hsRvVariations"></div>
          ${allHsLocked ? '' : `
          <div class="rv-submit-row">
            <button class="rv-submit-btn" id="hsRvSubmit" onclick="submitProductReview('hole-signs')">Submit hole sign feedback <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></button>
          </div>`}`}
        </div>
      ` : ''}
    </div>`;

  if (hasFlags && !flagsRevising && !allFlagsApproved) {
    const container = document.getElementById('rvVariations');
    S.variations.forEach(v => container.appendChild(buildCard(v, localFeedback[v.id] || {})));
    updateSummary();
  }

  if (hasHoleSigns && !hsRevising && !allHsApproved) {
    const container = document.getElementById('hsRvVariations');
    hsVariations.forEach(v => container.appendChild(buildHsCard(v, localHsFeedback[v.id] || {})));
    updateHsSummary();
  }
}

// Switches which product's panel is visible. A full re-render (rather than
// just toggling `hidden`) is cheap here (at most a couple dozen cards) and
// means the instructions banner/tab active-state stay in sync for free.
window.setActiveTab = function (tab) {
  activeTab = tab;
  renderPage(currentProject);
};

// ── Card builders ─────────────────────────────────────────────────────────────

function buildCard(v, fb) {
  const effectiveStatus = getEffectiveStatus(fb);
  const card = document.createElement('div');
  card.id = 'rvc-' + v.id;

  if (effectiveStatus === 'approved') { collapseCard(card, v); return card; }
  if (effectiveStatus === 'rejected') { collapseFlagRejected(card, v); return card; }

  // Lock the card once feedback was previously submitted and is still active
  // (needs_edits, not yet resolved by designer). The customer can't change
  // their request until the designer resolves it.
  const isLocked = submittedFlags.has(v.id) && fb?.status === 'needs_edits' && !fb?.resolved;

  card.className = 'rv-card' + (effectiveStatus === 'needs_edits' ? ' rv-needs-edits' : '') + (isLocked ? ' rv-locked' : '');

  const reApprovalHint = (fb?.status === 'needs_edits' && fb?.resolved)
    ? '<div class="rv-reapproval-hint">The designer has updated this design — please review again.</div>' : '';

  const statusTile = effectiveStatus === 'needs_edits'
    ? '<span class="rv-status-tile needs-edits">Needs edits</span>'
    : '';

  const previewHtml = `<div class="rv-dual-preview">
         <div><div class="rv-face-label">Front</div><div class="rv-preview" id="rvp-front-${v.id}"></div></div>
         <div><div class="rv-face-label">Back</div><div class="rv-preview" id="rvp-back-${v.id}"></div></div>
       </div>`;

  const actionsHtml = isLocked
    ? '<div class="rv-locked-msg">Edit request submitted. The designer has been notified and will update this design.</div>'
    : `<div class="rv-actions">
        <button class="rv-btn approve" id="rapprove-${v.id}"><i class="fa-solid fa-check" aria-hidden="true"></i> Approve</button>
        <button class="rv-btn edits${effectiveStatus === 'needs_edits' ? ' active' : ''}" id="redits-${v.id}"><i class="fa-solid fa-xmark" aria-hidden="true"></i> Request edits</button>
        <button class="rv-btn reject" id="rreject-${v.id}"><i class="fa-solid fa-ban" aria-hidden="true"></i> Don't want this</button>
      </div>
      <div class="rv-note-wrap${effectiveStatus === 'needs_edits' ? ' visible' : ''}" id="rnw-${v.id}">
        <textarea class="rv-note" id="rnote-${v.id}" placeholder="What needs to change?">${effectiveStatus === 'needs_edits' ? (fb.note || '') : ''}</textarea>
        ${quickPicksHtml('r', v.id)}
      </div>`;

  const lockedNote = (isLocked && fb?.note)
    ? `<div class="rv-locked-note"><span class="rv-locked-note-label">Your note:</span>${esc(fb.note)}</div>`
    : '';

  card.innerHTML = `
    <div class="rv-card-header">
      <div class="rv-vname">${esc(v.name)}</div>
      ${statusTile}
      ${qtyStepperHtml(v, 'flags')}
    </div>
    ${reApprovalHint}${previewHtml}
    ${lockedNote}
    ${actionsHtml}`;

  renderFlagFaces(card.querySelector('#rvp-front-' + v.id), card.querySelector('#rvp-back-' + v.id), v);

  if (!isLocked) {
    // wireFlagQuickPicks renders one full flag SVG per template (see below) —
    // cheap for a single card, but multiplied across every variation on the
    // page it added a full extra render pass of every flag style, for a
    // panel that stays collapsed until the reviewer actually clicks "Request
    // edits". Build it lazily the first time that panel is shown (either
    // right now, if it's already open from a previous session, or on that
    // click) instead of unconditionally for every card up front.
    let quickPicksWired = false;
    const ensureFlagQuickPicksWired = () => {
      if (quickPicksWired) return;
      quickPicksWired = true;
      wireFlagQuickPicks(card, v);
    };

    card.querySelector('#rapprove-' + v.id).addEventListener('click', () => {
      localFeedback[v.id] = { ...(localFeedback[v.id] || {}), status: 'approved' };
      collapseCard(card, v); updateSummary();
    });
    card.querySelector('#rreject-' + v.id).addEventListener('click', () => {
      localFeedback[v.id] = { ...(localFeedback[v.id] || {}), status: 'rejected', resolved: false };
      collapseFlagRejected(card, v); updateSummary();
    });
    card.querySelector('#redits-' + v.id).addEventListener('click', () => {
      localFeedback[v.id] = { ...(localFeedback[v.id] || {}), status: 'needs_edits', resolved: false };
      card.querySelector('#redits-' + v.id).classList.add('active');
      card.querySelector('#rapprove-' + v.id).classList.remove('active');
      card.querySelector('#rnw-' + v.id).classList.add('visible');
      card.className = 'rv-card rv-needs-edits';
      card.querySelector('#rnote-' + v.id)?.focus();
      updateSummary();
      ensureFlagQuickPicksWired();
    });
    card.querySelector('#rnote-' + v.id)?.addEventListener('input', e => {
      if (!localFeedback[v.id]) localFeedback[v.id] = {};
      localFeedback[v.id].note = e.target.value;
    });
    if (effectiveStatus === 'needs_edits') ensureFlagQuickPicksWired();
  }
  wireQty(card, v, 'flags');

  return card;
}

// ── Quick-pick "Request edits" extras ──────────────────────────────────────────
// Optional structured add-ons to the freeform note: a different flag style /
// hole-sign template, different colors, a replacement logo. Stored on
// localFeedback[v.id]/localHsFeedback[v.id] alongside note/status, uploaded
// (logo only) and submitted as part of the same variation_feedback row in
// submitProductReview() below. Entirely optional — none of this blocks submitting
// just a note, same as today.

// Shared shell markup for both flag and hole-sign cards; `prefix` is 'r' or
// 'hs' to keep element ids distinct per product type.
function quickPicksHtml(prefix, id) {
  return `
    <div class="rv-quickpicks" id="${prefix}qp-${id}">
      <div class="rv-qp-row">
        <div class="rv-qp-label">${prefix === 'r' ? 'Flags' : 'Template'}</div>
        <div class="rv-qp-styles" id="${prefix}qpStyles-${id}"></div>
      </div>
      <div class="rv-qp-row">
        <div class="rv-qp-label">Color</div>
        <div class="rv-qp-colors" id="${prefix}qpColors-${id}"></div>
      </div>
      <div class="rv-qp-row">
        <div class="rv-qp-label">Logos</div>
        <div class="rv-qp-logo-list" id="${prefix}qpLogoList-${id}"></div>
      </div>
    </div>`;
}

// Every logo currently placed on a flag variation — front zone(s) plus back
// zone(s) when the variation has a back design — each carrying an `id` local
// to this page (a copy of the placement's own id, 'back-' prefixed for a
// back-face placement so it can't collide with a front one) used only to
// track which one a pending replacement targets.
function flagLogoRefs(v) {
  const refs = [];
  normaliseLogos(v.logos || v.assignment).forEach(item => {
    const entry = findLogo(item.logoId);
    if (entry) refs.push({ id: item.id, src: entry.src });
  });
  normaliseLogos(v.backLogos || v.backAssignment).forEach(item => {
    const entry = findLogo(item.logoId);
    if (entry) refs.push({ id: 'back-' + item.id, src: entry.src });
  });
  // Template-level free images (S.imageLayers, or this variation's own
  // customized v.tpl copy) — shared across variations by default, unlike the per-variation placements above, but just
  // as replaceable from the reviewer's point of view. Their own 'fil-'-
  // prefixed ids (see addFlagImageLayer, flags/image-layers.js) already
  // can't collide with a zone placement id or the 'back-' prefix above.
  tplImages(v).forEach(layer => {
    if (layer.src) refs.push({ id: layer.id, src: layer.src });
  });
  return refs;
}

// Every hole-sign template logo slot that actually has an image in it right
// now (an empty slot has nothing to replace) — 'slot-<index>' as the id
// since slots carry no id of their own, stable for as long as the template's
// slot count/order doesn't change mid-review.
function hsLogoRefs(v) {
  const slots = effectiveHsState(v)?.templateLogos?.slots || [];
  return slots
    .map((slot, i) => (slot?.logoSrc ? { id: 'slot-' + i, src: slot.logoSrc } : null))
    .filter(Boolean);
}

// Renders one row per current logo (`logoRefs`), each with its own "Replace
// logo" button, plus a trailing "Add a logo" row that isn't tied to
// replacing anything — covers both a variation with no logo placed yet (no
// row to attach a replacement to) and a variation that already has one but
// the customer just wants to add another rather than swap it out. Any
// number of pending uploads can be queued at once — one per existing logo
// row, plus any number of "Add a logo" entries — tracked as
// fb.requestedLogos, an object keyed by a locally-generated id (not
// review.js's own ref.id, since more than one "Add" entry can exist with no
// target to key off of) to `{ file, targetId }`, matching the
// requested_logos jsonb array it's ultimately submitted as. Picking
// "Replace" on a second logo no longer discards the first.
function renderLogoReplaceRows(listEl, logoRefs, map, variationId) {
  const rerender = () => renderLogoReplaceRows(listEl, logoRefs, map, variationId);
  listEl.innerHTML = '';
  const fb = map[variationId] || {};
  const pending = fb.requestedLogos || {};

  const addPending = (key, file, targetId) => {
    if (!map[variationId]) map[variationId] = {};
    if (!map[variationId].requestedLogos) map[variationId].requestedLogos = {};
    map[variationId].requestedLogos[key] = { file, targetId };
  };
  const removePending = (key) => {
    delete pending[key];
    if (!Object.keys(pending).length) delete fb.requestedLogos;
  };

  if (!logoRefs.length) {
    const empty = document.createElement('div');
    empty.className = 'rv-qp-empty';
    empty.textContent = 'No logo placed on this design yet.';
    listEl.appendChild(empty);
  }

  logoRefs.forEach(ref => {
    const pendingEntry = Object.entries(pending).find(([, p]) => p.targetId === ref.id);
    const isPending = !!pendingEntry;
    const row = document.createElement('div');
    row.className = 'rv-qp-logo-item';
    row.innerHTML = `
      <div class="rv-qp-logo-thumb"><img src="${esc(ref.src)}" alt=""></div>
      ${isPending ? `
        <i class="fa-solid fa-right-left rv-qp-swap-icon" aria-hidden="true"></i>
        <div class="rv-qp-logo-thumb rv-qp-logo-new"></div>
        <button type="button" class="rv-qp-logo-remove-btn" title="Remove"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
      ` : `
        <button type="button" class="rv-qp-logo-replace-btn">Replace logo</button>
        <input type="file" accept="image/*" class="rv-qp-file" hidden>
      `}`;
    listEl.appendChild(row);

    if (isPending) {
      const [key, p] = pendingEntry;
      const objUrl = URL.createObjectURL(p.file);
      row.querySelector('.rv-qp-logo-new').innerHTML = `<img src="${objUrl}" alt="">`;
      row.querySelector('.rv-qp-logo-remove-btn').addEventListener('click', () => {
        URL.revokeObjectURL(objUrl);
        removePending(key);
        rerender();
      });
    } else {
      const fileInput = row.querySelector('.rv-qp-file');
      row.querySelector('.rv-qp-logo-replace-btn').addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', e => {
        const file = e.target.files?.[0];
        if (!file) return;
        addPending(ref.id, file, ref.id);
        rerender();
      });
    }
  });

  const addEntries = Object.entries(pending).filter(([, p]) => !p.targetId);
  addEntries.forEach(([key, p]) => {
    const row = document.createElement('div');
    row.className = 'rv-qp-logo-item';
    const objUrl = URL.createObjectURL(p.file);
    row.innerHTML = `
      <div class="rv-qp-logo-thumb rv-qp-logo-new"><img src="${objUrl}" alt=""></div>
      <span class="rv-qp-logo-add-label">New logo</span>
      <button type="button" class="rv-qp-logo-remove-btn" title="Remove"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>`;
    listEl.appendChild(row);
    row.querySelector('.rv-qp-logo-remove-btn').addEventListener('click', () => {
      URL.revokeObjectURL(objUrl);
      removePending(key);
      rerender();
    });
  });

  const addRow = document.createElement('div');
  addRow.className = 'rv-qp-logo-item';
  addRow.innerHTML = `
    <button type="button" class="rv-qp-logo-replace-btn"><i class="fa-solid fa-plus" aria-hidden="true"></i> Add a logo</button>
    <input type="file" accept="image/*" class="rv-qp-file" hidden>`;
  listEl.appendChild(addRow);
  const fileInput = addRow.querySelector('.rv-qp-file');
  addRow.querySelector('.rv-qp-logo-replace-btn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', e => {
    const file = e.target.files?.[0];
    if (!file) return;
    addPending('add-' + Date.now() + '-' + Math.random().toString(36).slice(2), file, null);
    rerender();
  });
}

function wireFlagQuickPicks(card, v) {
  const stylesEl = card.querySelector('#rqpStyles-' + v.id);
  const colorsEl = card.querySelector('#rqpColors-' + v.id);
  const logoListEl = card.querySelector('#rqpLogoList-' + v.id);
  if (!stylesEl || !colorsEl || !logoListEl) return;
  renderLogoReplaceRows(logoListEl, flagLogoRefs(v), localFeedback, v.id);

  const setRequested = (patch) => {
    localFeedback[v.id] = { ...(localFeedback[v.id] || {}), ...patch };
  };

  // A previously chosen "different flag style" (from earlier in this same
  // session — this card is rebuilt from scratch on every renderPage(), but
  // localFeedback[v.id] survives that) still counts as the reviewer's actual
  // current selection, not the variation's own flag — otherwise a later
  // unrelated re-render would silently snap the colors section below back
  // to the ORIGINAL flag's zones even though requestedFlagId still points
  // at the new one.
  const requestedFlagId = localFeedback[v.id]?.requestedFlagId;
  const initialFlag = FLAGS.find(f => f.id === requestedFlagId) || getVarFlag(v);

  const currentFlag = getVarFlag(v);
  const flagThumb = (f, extraCls = '') => {
    const thumb = document.createElement('div');
    thumb.className = 'rv-qp-style-thumb rv-qp-flag-thumb' + extraCls;
    renderInto(thumb, [], 'front', false, f, getVarColors(v), [], null, [], printOpts(f));
    return thumb;
  };

  // Same shape as the logo swap rows: nothing picked yet shows the grid of
  // alternatives; once one is picked the grid collapses to
  // current → swap icon → new (green) plus an X to undo, and the colors
  // section below follows whichever flag is in effect.
  const renderStyles = () => {
    stylesEl.innerHTML = '';
    const pickedId = localFeedback[v.id]?.requestedFlagId;
    const picked = FLAGS.find(f => f.id === pickedId);
    stylesEl.classList.toggle('rv-qp-styles-swap', !!picked);
    if (picked) {
      stylesEl.append(
        flagThumb(currentFlag),
        Object.assign(document.createElement('i'), { className: 'fa-solid fa-right-left rv-qp-swap-icon' }),
        flagThumb(picked, ' rv-qp-logo-new'),
      );
      const name = document.createElement('span');
      name.className = 'rv-qp-logo-add-label';
      name.textContent = picked.name;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'rv-qp-logo-remove-btn';
      remove.title = 'Remove';
      remove.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
      remove.addEventListener('click', () => {
        setRequested({ requestedFlagId: undefined });
        renderStyles();
        renderColorZoneRows(colorsEl, currentFlag, v);
      });
      stylesEl.append(name, remove);
      return;
    }
    LISTED_FLAGS.filter(f => f.id !== currentFlag.id).forEach(f => {
      const opt = document.createElement('div');
      opt.className = 'rv-qp-style-opt';
      opt.dataset.flagId = f.id;
      opt.appendChild(flagThumb(f));
      const label = document.createElement('div');
      label.className = 'rv-qp-style-name';
      label.textContent = f.name;
      opt.appendChild(label);
      opt.addEventListener('click', () => {
        setRequested({ requestedFlagId: f.id });
        renderStyles();
        // Different flag styles carry different color zones (e.g. Bristol's
        // primary/secondary/border vs. Plain's primary only) — re-render for
        // the newly picked flag's own zones rather than leaving whatever the
        // previous style's rows happened to be.
        renderColorZoneRows(colorsEl, f, v);
      });
      stylesEl.appendChild(opt);
    });
  };
  renderStyles();

  renderColorZoneRows(colorsEl, initialFlag, v);
}

// One row per color zone `flag` actually has — called both up front and
// again whenever the reviewer picks a different flag style in the section
// above, since switching styles can change which zones exist at all:
//  - a zone the new flag doesn't have just isn't rendered anymore (and any
//    already-picked value for it is dropped from requestedColors, so a
//    resubmit doesn't carry a color request for a zone that no longer
//    applies), and
//  - a zone that's newly there defaults the same way the main designer's
//    own Step 2 does (see resolveColors, render.js): white for a plain
//    zone, or the secondary/primary color for a border zone — not left
//    blank, so the reviewer can see and adjust it rather than having to
//    notice it's missing.
function renderColorZoneRows(colorsEl, flag, v) {
  colorsEl.innerHTML = '';
  const zones = flag?.colorZones || [];
  const zoneIds = new Set(zones.map(z => z.id));

  const fb = localFeedback[v.id];
  if (fb?.requestedColors) {
    const pruned = Object.fromEntries(Object.entries(fb.requestedColors).filter(([id]) => zoneIds.has(id)));
    fb.requestedColors = Object.keys(pruned).length ? pruned : undefined;
  }

  const resolvedDefaults = resolveColors(getVarColors(v), flag);
  zones.forEach(zone => {
    const row = document.createElement('div');
    row.className = 'rv-qp-color-row';
    const currentHex = localFeedback[v.id]?.requestedColors?.[zone.id] || resolvedDefaults[zone.id] || '#FFFFFF';
    row.innerHTML = `
      <span class="rv-qp-color-label">${esc(zone.label)}</span>
      <input type="color" class="rv-qp-swatch" value="${currentHex}">
      <input type="text" class="rv-qp-hex" value="${currentHex}" maxlength="7">`;
    const swatchEl = row.querySelector('.rv-qp-swatch');
    const hexEl = row.querySelector('.rv-qp-hex');
    const commit = (hex) => {
      const requested = { ...(localFeedback[v.id]?.requestedColors || {}), [zone.id]: hex };
      localFeedback[v.id] = { ...(localFeedback[v.id] || {}), requestedColors: requested };
    };
    swatchEl.addEventListener('input', e => { hexEl.value = e.target.value; commit(e.target.value); });
    hexEl.addEventListener('input', e => {
      const hex = e.target.value.startsWith('#') ? e.target.value : '#' + e.target.value;
      if (/^#[0-9A-Fa-f]{6}$/.test(hex)) { swatchEl.value = hex; commit(hex); }
    });
    colorsEl.appendChild(row);
  });
}

function buildHsCard(v, fb) {
  const effectiveStatus = getEffectiveStatus(fb);
  const card = document.createElement('div');
  card.id = 'hsc-' + v.id;

  if (effectiveStatus === 'approved') { collapseHsCard(card, v); return card; }
  if (effectiveStatus === 'rejected') { collapseHsRejected(card, v); return card; }

  const isLocked = submittedHs.has(v.id) && fb?.status === 'needs_edits' && !fb?.resolved;

  card.className = 'rv-card' + (effectiveStatus === 'needs_edits' ? ' rv-needs-edits' : '') + (isLocked ? ' rv-locked' : '');

  const reApprovalHint = (fb?.status === 'needs_edits' && fb?.resolved)
    ? '<div class="rv-reapproval-hint">The designer has updated this design — please review again.</div>' : '';

  const statusTile = effectiveStatus === 'needs_edits'
    ? '<span class="rv-status-tile needs-edits">Needs edits</span>'
    : '';

  const actionsHtml = isLocked
    ? '<div class="rv-locked-msg">Edit request submitted. The designer has been notified and will update this design.</div>'
    : `<div class="rv-actions">
        <button class="rv-btn approve" id="hsapprove-${v.id}"><i class="fa-solid fa-check" aria-hidden="true"></i> Approve</button>
        <button class="rv-btn edits${effectiveStatus === 'needs_edits' ? ' active' : ''}" id="hsedits-${v.id}"><i class="fa-solid fa-xmark" aria-hidden="true"></i> Request edits</button>
        <button class="rv-btn reject" id="hsreject-${v.id}"><i class="fa-solid fa-ban" aria-hidden="true"></i> Don't want this</button>
      </div>
      <div class="rv-note-wrap${effectiveStatus === 'needs_edits' ? ' visible' : ''}" id="hsnw-${v.id}">
        <textarea class="rv-note" id="hsnote-${v.id}" placeholder="What needs to change?">${effectiveStatus === 'needs_edits' ? (fb.note || '') : ''}</textarea>
        ${quickPicksHtml('hs', v.id)}
      </div>`;

  const lockedNote = (isLocked && fb?.note)
    ? `<div class="rv-locked-note"><span class="rv-locked-note-label">Your note:</span>${esc(fb.note)}</div>`
    : '';

  card.innerHTML = `
    <div class="rv-card-header">
      <div class="rv-vname">${esc(v.name)}</div>
      ${statusTile}
      ${qtyStepperHtml(v, 'hole-signs')}
    </div>
    ${reApprovalHint}
    <div class="rv-preview hs-rv-preview" id="hsrvp-${v.id}"></div>
    ${lockedNote}
    ${actionsHtml}`;

  const effectiveState = effectiveHsState(v);
  if (effectiveState) renderHoleSignInto(card.querySelector('#hsrvp-' + v.id), effectiveState, v);

  if (!isLocked) {
    card.querySelector('#hsapprove-' + v.id).addEventListener('click', () => {
      localHsFeedback[v.id] = { ...(localHsFeedback[v.id] || {}), status: 'approved' };
      collapseHsCard(card, v);
      updateHsSummary();
    });
    card.querySelector('#hsreject-' + v.id).addEventListener('click', () => {
      localHsFeedback[v.id] = { ...(localHsFeedback[v.id] || {}), status: 'rejected', resolved: false };
      collapseHsRejected(card, v); updateHsSummary();
    });
    card.querySelector('#hsedits-' + v.id).addEventListener('click', () => {
      localHsFeedback[v.id] = { ...(localHsFeedback[v.id] || {}), status: 'needs_edits', resolved: false };
      card.querySelector('#hsedits-' + v.id).classList.add('active');
      card.querySelector('#hsapprove-' + v.id).classList.remove('active');
      card.querySelector('#hsnw-' + v.id).classList.add('visible');
      card.className = 'rv-card rv-needs-edits';
      card.querySelector('#hsnote-' + v.id)?.focus();
      updateHsSummary();
    });
    card.querySelector('#hsnote-' + v.id)?.addEventListener('input', e => {
      if (!localHsFeedback[v.id]) localHsFeedback[v.id] = {};
      localHsFeedback[v.id].note = e.target.value;
    });
    wireHsQuickPicks(card, v);
  }
  wireQty(card, v, 'hole-signs');

  return card;
}

function wireHsQuickPicks(card, v) {
  const stylesEl = card.querySelector('#hsqpStyles-' + v.id);
  const colorsEl = card.querySelector('#hsqpColors-' + v.id);
  const logoListEl = card.querySelector('#hsqpLogoList-' + v.id);
  if (!stylesEl || !colorsEl || !logoListEl) return;
  renderLogoReplaceRows(logoListEl, hsLogoRefs(v), localHsFeedback, v.id);

  const setRequested = (patch) => {
    localHsFeedback[v.id] = { ...(localHsFeedback[v.id] || {}), ...patch };
  };

  if (HS_DEFAULT_TEMPLATES.length) {
    const select = document.createElement('select');
    select.className = 'rv-qp-select';
    select.innerHTML = '<option value="">Keep current template</option>' +
      HS_DEFAULT_TEMPLATES.map(t => `<option value="default:${t.id}">${esc(t.name)}</option>`).join('');
    select.addEventListener('change', e => {
      setRequested({ requestedTemplateId: e.target.value || undefined });
    });
    stylesEl.appendChild(select);
  } else {
    stylesEl.innerHTML = '<div class="rv-qp-empty">No alternate templates available yet — describe what you\'d like in the note above.</div>';
  }

  const state = effectiveHsState(v) || {};
  const colorFields = [
    { key: 'background', label: 'Background', hex: state.background?.color },
    { key: 'topText',    label: 'Top text',    hex: state.topText?.color },
    { key: 'bottomText', label: 'Bottom text', hex: state.bottomText?.color },
  ];
  colorFields.forEach(({ key, label, hex: currentHex }) => {
    const hex = currentHex || '#111110';
    const row = document.createElement('div');
    row.className = 'rv-qp-color-row';
    row.innerHTML = `
      <span class="rv-qp-color-label">${esc(label)}</span>
      <input type="color" class="rv-qp-swatch" value="${hex}">
      <input type="text" class="rv-qp-hex" value="${hex}" maxlength="7">`;
    const swatchEl = row.querySelector('.rv-qp-swatch');
    const hexEl = row.querySelector('.rv-qp-hex');
    const commit = (h) => {
      const requested = { ...(localHsFeedback[v.id]?.requestedColors || {}), [key]: h };
      setRequested({ requestedColors: requested });
    };
    swatchEl.addEventListener('input', e => { hexEl.value = e.target.value; commit(e.target.value); });
    hexEl.addEventListener('input', e => {
      const h = e.target.value.startsWith('#') ? e.target.value : '#' + e.target.value;
      if (/^#[0-9A-Fa-f]{6}$/.test(h)) { swatchEl.value = h; commit(h); }
    });
    colorsEl.appendChild(row);
  });
}

// ── Submit ────────────────────────────────────────────────────────────────────

// Builds one variation_feedback row, uploading every pending quick-pick
// logo file first (if any — fb.requestedLogos can hold any number of
// them). Quick-pick fields the customer didn't touch are written as
// explicit null — a fresh "Request edits" submission fully replaces
// whatever was requested last time, same semantics note/status already
// have via the same upsert (see submitFeedback, src/supabase.js).
// Shared by both tabs' independent submitProductReview() calls below.
async function buildFeedbackRow(variation_id, fb, reviewerName, reviewerEmail, generalNote, kind) {
  const pendingLogos = Object.values(fb.requestedLogos || {});
  const requested_logos = [];
  for (const p of pendingLogos) {
    const uploaded = await uploadFeedbackLogo(projectId, variation_id, p.file, reviewClient);
    requested_logos.push({ target_id: p.targetId || null, url: uploaded.url, path: uploaded.storagePath });
  }
  return {
    variation_id,
    status: fb.status,
    note: fb.note || '',
    reviewer_name: reviewerName || null,
    reviewer_email: reviewerEmail || null,
    general_note: generalNote || null,
    resolved: false,
    requested_flag_id: kind === 'flags' ? (fb.requestedFlagId || null) : null,
    requested_template_id: kind === 'hole-signs' ? (fb.requestedTemplateId || null) : null,
    requested_colors: (fb.requestedColors && Object.keys(fb.requestedColors).length) ? fb.requestedColors : null,
    requested_logos: requested_logos.length ? requested_logos : null,
  };
}

// Submits feedback for exactly one product type (`kind`: 'flags' or
// 'hole-signs') — the two tabs are independently submittable, so a reviewer
// can finish flags now and come back for hole signs later without either
// blocking the other. Flags and hole signs each have their own status
// (flag_config.status / hole_sign_config.status), so syncProofStatus()
// below only looks at THIS tab's variations and advances only this
// design's status, not the other tab's.
window.submitProductReview = async function (kind) {
  const isFlags = kind === 'flags';
  const map = isFlags ? localFeedback : localHsFeedback;
  const submittedSet = isFlags ? submittedFlags : submittedHs;
  const btnId = isFlags ? 'rvSubmit' : 'hsRvSubmit';
  const label = isFlags ? 'Submit flag feedback' : 'Submit hole sign feedback';
  const btn = document.getElementById(btnId);
  const reviewerName = document.getElementById('reviewerName')?.value.trim() || previousReviewerName || '';
  const reviewerEmail = document.getElementById('reviewerEmail')?.value.trim() || previousReviewerEmail || '';
  const generalNote = document.getElementById('reviewerGeneralNote')?.value.trim() || previousGeneralNote || '';

  if (!reviewerName) {
    alert('Please enter your full name before submitting.');
    return;
  }
  if (!reviewerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reviewerEmail)) {
    alert('Please enter a valid email address before submitting.');
    return;
  }

  // Every variation needs a decision - a partial review never reaches staff
  // (no status transition, no email), so don't let it through. A variation
  // whose earlier edit request was resolved counts as undecided until the
  // reviewer approves it again (getEffectiveStatus).
  const allVariations = isFlags ? S.variations : hsVariations;
  const undecided = allVariations.filter(v => {
    const st = getEffectiveStatus(map[v.id]);
    return !['approved', 'needs_edits', 'rejected'].includes(st);
  });
  if (undecided.length) {
    const names = undecided.map(v => v.name).filter(Boolean).slice(0, 5).join(', ');
    alert(`Please approve or request edits on every variation before submitting (approve, request edits, or mark it as not wanted). Still waiting on ${undecided.length} of ${allVariations.length}${names ? `: ${names}` : ''}.`);
    return;
  }

  if (btn) { btn.textContent = 'Submitting…'; btn.disabled = true; }

  let items;
  try {
    items = await Promise.all(
      Object.entries(map)
        .filter(([, fb]) => fb.status)
        .map(([variation_id, fb]) => buildFeedbackRow(variation_id, fb, reviewerName, reviewerEmail, generalNote, kind))
    );
  } catch (err) {
    console.error('Uploading requested logo failed:', err);
    if (btn) { btn.innerHTML = `${label} <i class="fa-solid fa-arrow-right" aria-hidden="true"></i>`; btn.disabled = false; }
    alert('Something went wrong uploading your logo. Please try again.');
    return;
  }

  try {
    await submitFeedback(projectId, kind, items, reviewClient);
    items.forEach(it => submittedSet.add(it.variation_id));
    if (reviewerName) previousReviewerName = reviewerName;
    if (reviewerEmail) previousReviewerEmail = reviewerEmail;
    if (generalNote) previousGeneralNote = generalNote;

    const outcome = await syncProofStatus(kind, reviewerName, reviewerEmail, generalNote);
    if (outcome === 'partial' || outcome === 'approved') {
      // Stay on the review page rather than taking over the whole screen —
      // an approval only covers THIS tab's design; the reviewer may still
      // have another product type (the other tab) left to review, and a
      // full-page takeover would block them from switching to it. The
      // "sent to print" confirmation shows inline, scoped to this tab, via
      // the instructions banner's activeApproved branch below the tabs.
      renderPage(currentProject);
    } else {
      renderSuccessScreen();
    }
  } catch (err) {
    console.error('Submit failed:', err);
    if (btn) { btn.innerHTML = `${label} <i class="fa-solid fa-arrow-right" aria-hidden="true"></i>`; btn.disabled = false; }
    alert('Something went wrong submitting your feedback. Please try again.');
  }
};

// Per-design-type status transition, layered on top of the per-variation
// variation_feedback writes above. Only fires once every variation of THIS
// design (`kind`) has a decision recorded - firing on a partial submission
// would unlock editing before the reviewer finishes the rest. The other
// design type's status is untouched, whatever state it's in. Safe to call
// on a stray double-submit: the RPC's own "wrong source status"
// precondition error is expected once this design has already moved past
// proof_sent, and is swallowed as a no-op rather than surfaced to the
// reviewer.
async function syncProofStatus(kind, reviewerName, reviewerEmail, generalNote) {
  const variations = kind === 'flags' ? S.variations : hsVariations;
  const map = kind === 'flags' ? localFeedback : localHsFeedback;
  const statuses = variations.map(v => map[v.id]?.status).filter(Boolean);
  const allDecided = variations.length > 0 && statuses.length === variations.length;
  const projectUrl = `${window.location.origin}/project?project=${projectId}`;
  const notifyChangesRequested = (note) =>
    sendReviewDecision({ decision: 'changes_requested', projectName, projectId, projectUrl, productType: kind, note, reviewerName: reviewerName || undefined, reviewerEmail: reviewerEmail || undefined, generalNote: generalNote || undefined })
      .catch(err => console.error('sendReviewDecision failed', err));

  if (!allDecided) {
    // No status transition yet, but staff still need to hear about edit
    // requests - otherwise they only show up in the designer's banner.
    const editCount = statuses.filter(s => s === 'needs_edits').length;
    if (editCount > 0) {
      notifyChangesRequested(`Partial submission: ${statuses.length} of ${variations.length} variations decided, ${editCount} with edit requests. See per-variation feedback for details.`);
    }
    return 'partial';
  }

  // Rejected ("don't want this") variations don't block approval, but a
  // design where everything was rejected has nothing to print — that goes
  // back to staff as a changes request instead.
  const allApprovedNow = statuses.every(s => s === 'approved' || s === 'rejected') && statuses.some(s => s === 'approved');
  try {
    if (allApprovedNow) {
      await clientApproveDesignProof(projectId, kind, reviewerName, reviewerEmail, reviewClient);
      // Stamp the approver onto the in-memory project immediately, rather
      // than waiting on the realtime subscription's reloadDesigns() round
      // trip - syncProofStatus's caller re-renders with `currentProject`
      // right after this resolves, and it should already reflect who just
      // approved it.
      const cfgKey = kind === 'flags' ? 'flagConfig' : 'holeSignConfig';
      if (currentProject?.[cfgKey]) {
        currentProject[cfgKey] = { ...currentProject[cfgKey], approved_by_name: reviewerName || null, approved_by_email: reviewerEmail || null };
      }
      sendReviewDecision({ decision: 'approved', projectName, projectId, projectUrl, productType: kind, reviewerName: reviewerName || undefined, reviewerEmail: reviewerEmail || undefined, generalNote: generalNote || undefined })
        .catch(err => console.error('sendReviewDecision failed', err));
      sendApproverConfirmation(kind).catch(err => console.error('sendApprovalConfirmation failed', err));
      return 'approved';
    }
    const allRejected = statuses.every(s => s === 'rejected');
    const note = `${reviewerName ? reviewerName + ': ' : ''}${allRejected ? 'None of these options are wanted.' : 'See per-variation feedback for details.'}`;
    await clientRejectDesignProof(projectId, kind, note, reviewClient);
    notifyChangesRequested(note);
    return 'rejected';
  } catch (err) {
    const msg = err?.message || '';
    if (msg.includes('cannot approve') || msg.includes('cannot reject')) {
      console.warn('Proof status already transitioned, skipping:', msg);
      // The feedback rows were saved even though the status didn't move
      // (e.g. design not in proof_sent), so staff still get the email.
      if (!allApprovedNow) notifyChangesRequested(`${reviewerName ? reviewerName + ': ' : ''}See per-variation feedback for details.`);
      return allApprovedNow ? 'approved' : 'rejected';
    }
    console.error('Failed to update proof status:', err);
    throw err;
  }
}

// Confirmation email to the approver (contact, shipping, previews, qty).
// Recipient/address/qty are resolved server-side; we only supply the rendered
// previews, which can only be produced in the browser. Fire-and-forget: a
// failure here must never affect the approval itself. Hole signs are sent
// without previews.
async function sendApproverConfirmation(kind) {
  const previews = {};
  if (kind === 'flags') {
    try {
      const { buildVariationSheetData } = await import('./flags/print-export.js');
      const toB64 = async (u8) => {
        let bin = '';
        for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
        return btoa(bin);
      };
      for (const v of S.variations) {
        const d = await buildVariationSheetData(v, 480);
        const imgs = [];
        if (d.frontPng) imgs.push({ label: 'Front', base64: await toB64(d.frontPng) });
        if (d.backPng) imgs.push({ label: 'Back', base64: await toB64(d.backPng) });
        previews[v.id] = imgs;
      }
    } catch (err) {
      console.warn('Could not render approval email previews:', err);
    }
  }
  await sendApprovalConfirmation({ projectId, productType: kind, previews });
}

// Same layout as order.js's "We'll take it from here!" confirmation: icon,
// title, sub-copy, then a detail box with the project name and event date.
function confirmCardHtml(title, sub) {
  const eventDate = currentProject?.customer_info?.event_date;
  return `
    <div class="rv-confirm">
      <div class="rv-confirm-icon"><i class="fa-solid fa-flag" aria-hidden="true"></i></div>
      <div class="rv-confirm-title">${title}</div>
      <div class="rv-confirm-sub">${sub}</div>
      <div class="rv-confirm-detail">
        <div><strong>${esc(currentProject?.name) || 'Review'}</strong></div>
        ${eventDate ? `<div>${esc(formatEventDate(eventDate))}</div>` : ''}
      </div>
    </div>`;
}

function formatEventDate(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  if (!y || !m || !d) return String(iso);
  const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  return `${months[m - 1]} ${d}, ${y}`;
}

function renderSuccessScreen() {
  root.innerHTML = `
    <div class="rv-root">
      ${confirmCardHtml('Edits requested', 'The design team will review your feedback and be in touch shortly.')}
    </div>`;
}

init();
