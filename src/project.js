import './landing.css';
import './icons.js';
import { requireAuth, isStaffOrAdmin } from './auth.js';
import { loadProject, loadFlagConfig, loadHoleSignConfig, loadOrderIntake,
         updateProject, deleteProject, upsertCustomerInfo,
         submitDesignForReview, adminRequestDesignChanges, adminReopenDesignReview, adminCancelDesignCompletion, adminSendDesignProof, resolveFeedback, adminMarkDesignSentToPrint,
         sendProofReady, loadLatestEmailFailure, loadLatestChangeNote, loadLatestPrintAction, sendPrestigeOrder, loadLatestPrestigeOrder, currentFlagDesignHash, loadLatestPrestigeDownload, loadLatestPrestigeDownloadError,
         resendOrderStarted,
         pipedriveSearchDeals, pipedriveGetDeal, pipedriveLinkDeal, loadLatestPipedriveSync, pipedriveMoveDeal } from './supabase.js';
import { FLAGS, LISTED_FLAGS } from './data.js';
import { loadAllFlags } from './svgLoader.js';
import { hydrateFlagStateForProject, buildFlagsPrintZip } from './flags/print-export.js';
import { toast } from './toast.js';
import { esc, trackingLinkHtml } from './dom-utils.js';
import { calcEffectiveDeadline, leadExtraFor, formatDate, savedDeadlineFor } from './intake-shared.js';
import { confirmPrestigeSend } from './prestige-send-modal.js';
import { STATUS_LABEL, deliveryLineHtml } from './status-labels.js';

const session = await requireAuth();
const isAdmin = await isStaffOrAdmin(session);

const pid = new URLSearchParams(window.location.search).get('project');
if (!pid) window.location.href = '/';

let _project = null;
let _intake = null;
let _flagCfg = null;
let _holeCfg = null;

// Flags and hole signs each carry their own status (flag_config.status /
// hole_sign_config.status - see supabase/migrations/
// 20260913000000_per_design_status_workflow.sql) and progress through
// review independently - a project can have Flags: Draft and Hole Signs:
// In Review at once. `projects.share_token`/`proof_shared_at` stay
// project-level: one shared review link for both design types. Each design's
// card (see renderToolCards()) combines the tool launcher with this status,
// so everything for one product type lives in one place.
const DESIGN_TYPES = [
  { productType: 'flags', label: 'Flags', name: 'Tournament Flags', unit: 'flag', editorHref: `/flags?project=${pid}` },
  { productType: 'hole-signs', label: 'Hole Signs', name: 'Hole Signs', unit: 'hole sign', editorHref: `/hole-signs?project=${pid}` },
];

// Section-jump targets for each design type's wizard - shown as numbered
// links in the tool card footer once a design has been started (cfg
// exists), so staff/customers can deep-link straight into a specific step
// instead of always landing on Design. Flags' three steps are separate
// pages (flags.html / flags-variations.html / flags-gallery.html); hole
// signs is one page that reads `panel` from the URL (see hs/app.js).
const STEP_SECTIONS = {
  flags: [
    { label: 'Template', href: p => `/flags?project=${p}` },
    { label: 'Flags', href: p => `/flags-variations?project=${p}` },
    { label: 'Review', href: p => `/flags-gallery?project=${p}` },
  ],
  'hole-signs': [
    { label: 'Templates', href: p => `/hole-signs?project=${p}&panel=1` },
    { label: 'Hole Signs', href: p => `/hole-signs?project=${p}&panel=2` },
    { label: 'Review', href: p => `/hole-signs?project=${p}&panel=3` },
  ],
};

function cfgFor(productType) { return productType === 'flags' ? _flagCfg : _holeCfg; }

// flag_config.variations is a wrapper object ({layout, items, gsTag, ...} -
// see saveFlagConfig); hole_sign_config.variations is a plain array (see
// saveHoleSignConfig). A shared `(cfg.variations || []).length` check across
// both product types silently always reads 0 for flags, since a plain
// object has no .length - this unwraps each shape correctly instead.
function designHasVariations(productType, cfg) {
  if (!cfg) return false;
  if (productType === 'flags') {
    const v = cfg.variations;
    return (Array.isArray(v) ? v : (v?.items || [])).length > 0;
  }
  return (cfg.variations || []).length > 0;
}

// Same shape-unwrap as designHasVariations, but returns the counts themselves
// - variation count, and total printed-unit count (sum of each variation's
// qty, defaulting to 1 for any variation created before qty existed).
function variationStats(productType, cfg) {
  if (!cfg) return { count: 0, qty: 0 };
  const items = productType === 'flags'
    ? (Array.isArray(cfg.variations) ? cfg.variations : (cfg.variations?.items || []))
    : (cfg.variations || []);
  return {
    count: items.length,
    qty: items.reduce((sum, v) => sum + (parseInt(v.qty, 10) || 1), 0),
  };
}

// Flags only: the order intake's flag_qty is what the customer actually
// ordered. A draft's variations are often just the single auto-seeded one, so
// its count says nothing about order size until the designer assigns flags.
function orderedFlagQty(productType) {
  return productType === 'flags' ? (parseInt(_intake?.flag_qty, 10) || 0) : 0;
}

// Flags only: has any real design work happened? A logo placed on any
// variation (front or back), or more than the single auto-seeded variation.
// Removing the logo from a lone variation puts it back to "not started".
function flagDesignStarted(cfg) {
  if (!cfg) return false;
  const items = Array.isArray(cfg.variations) ? cfg.variations : (cfg.variations?.items || []);
  return items.length > 1 || items.some(v => (v.logos?.length || 0) + (v.backLogos?.length || 0) > 0);
}

// Hole signs don't auto-seed a blank variation, so any variation means started.
function designStarted(productType, cfg) {
  return productType === 'flags' ? flagDesignStarted(cfg) : designHasVariations(productType, cfg);
}

function statsLineHtml(t, stats) {
  // Ordered qty only before design starts; after that the project's own
  // variation qtys are the source of truth so added flags stay in sync.
  const ordered = designStarted(t.productType, cfgFor(t.productType)) ? 0 : orderedFlagQty(t.productType);
  const plural = (n, w) => `${n} ${w[0].toUpperCase()}${w.slice(1)}${n === 1 ? '' : 's'}`;
  if (!ordered) return `${plural(stats.count, 'variation')} &middot; ${plural(stats.qty, t.unit)} total`;
  return `${plural(ordered, t.unit)}${stats.count ? ` &middot; ${plural(stats.count, 'variation')}` : ''}`;
}

// Re-fetches project/flagCfg/holeCfg/intake fresh from Supabase — split out
// of init() so the "Update" button (next to each design's review-link Copy
// button) can re-run just the fetch, without init()'s one-time DOM wiring
// (re-running that on every click would stack a duplicate nameInput
// listener per click, firing updateProject() multiple times per keystroke).
async function loadProjectData() {
  const [project, flagCfg, holeCfg, intake] = await Promise.all([
    loadProject(pid),
    loadFlagConfig(pid).catch(() => null),
    loadHoleSignConfig(pid).catch(() => null),
    loadOrderIntake(pid).catch(() => null),
  ]);
  _project = project;
  _intake = intake;
  _flagCfg = flagCfg;
  _holeCfg = holeCfg;
}

async function init() {
  try {
    await loadProjectData();

    const nameInput = document.getElementById('projectNameInput');
    nameInput.value = _project.name || '';
    nameInput.addEventListener('input', e => {
      updateProject(pid, { name: e.target.value || null }).catch(() => {});
    });

    // Same anonymous-order fallback as landing.js's project cards: no
    // `profiles` row exists until the order is claimed by a real account, so
    // fall back to the contact email on file in the meantime. A project made
    // via landing.js's "+ New project" admin fast-path instead has
    // `created_by` = the staff/admin's own uid — label it as staff-created
    // rather than implying that email is the customer's.
    const creatorName = [_project.profiles?.first_name, _project.profiles?.last_name].filter(Boolean).join(' ');
    const isStaffCreated = _project.profiles?.role === 'staff' || _project.profiles?.role === 'admin';
    const creator = isStaffCreated
      ? (creatorName || _project.profiles?.email || 'unknown')
      : creatorName || _project.profiles?.email || _project.customer_info?.contact_email || _intake?.contact_email;
    const creatorEl = document.getElementById('projectCreatorInfo');
    if (creatorEl && creator) {
      creatorEl.textContent = `Created by ${creator}`;
      creatorEl.style.display = '';
    }

    // Show a summary line if customer info exists
    const ci = _project.customer_info;
    if (ci?.contact_name || ci?.event_name || _intake?.contact_name || _intake?.event_name) {
      const name = ci?.contact_name || _intake?.contact_name || '';
      const event = ci?.event_name || _intake?.event_name || '';
      const summary = [name, event].filter(Boolean).join(' · ');
      const summaryEl = document.getElementById('customerInfoSummary');
      if (summaryEl && summary) summaryEl.textContent = summary;
    }

    renderToolCards();
  } catch (err) {
    console.error('Failed to load project', err);
  }
}

// ── Unfinished order ───────────────────────────────────────────
// An intake row with no submitted_at is an order the customer started but never
// placed. Shown under the Flags card's status (the order form is for flags):
// copy the resume link, plus a staff-only resend of the "started" email.
function resumeOrderUrl() {
  return `${window.location.origin}/order?resume=${pid}`;
}

function resumeOrderHtml(productType) {
  if (productType !== 'flags' || !_intake || _intake.submitted_at) return '';
  return `
    <div class="tool-card-stats">Order started, but not completed.</div>
    <div style="display:flex;flex-wrap:wrap;gap:.5rem">
      <button class="btn-secondary" onclick="window.copyResumeLink()">Copy link</button>
      ${isAdmin ? '<button id="resendStartedBtn" class="btn-secondary" onclick="window.resendStartedEmail()">Resend email</button>' : ''}
    </div>`;
}

window.copyResumeLink = function () {
  navigator.clipboard.writeText(resumeOrderUrl())
    .then(() => toast.success('Resume link copied'))
    .catch(() => toast.error('Could not copy the link'));
};

// Reuses the Send proof modal: recipient prefilled and editable, no note. An
// edited address applies to this send only; Customer Details is left as is.
window.resendStartedEmail = function () {
  _modalResend = true;
  setProofModalCopy('Resend "order started" email', 'Resend email');
  document.getElementById('proofEmailRecipient').textContent = 'The link to finish the order will be emailed to:';
  const input = document.getElementById('proofEmailInput');
  input.value = contactInfo().email;
  input.style.display = '';
  document.getElementById('proofNoteGroup').style.display = 'none';
  document.getElementById('proofEmailStatus').textContent = '';
  document.getElementById('proofEmailModal').style.display = 'flex';
  input.focus();
};

async function confirmResendStarted() {
  const input = document.getElementById('proofEmailInput');
  const status = document.getElementById('proofEmailStatus');
  const btn = document.getElementById('proofEmailSaveBtn');
  if (btn.disabled) return; // Enter pressed again mid-send
  const email = input.value.trim();
  if (!email || !input.checkValidity()) {
    status.textContent = 'Please enter a valid email address.';
    return;
  }
  btn.disabled = true;
  status.textContent = '';
  try {
    // `skipped` means nothing went out (a send-order-started deploy without resend support).
    const res = await resendOrderStarted(pid, email);
    if (res.skipped) throw new Error(`Not sent: ${res.skipped}`);
    window.closeProofEmailModal();
    toast.success('Email sent', { message: `Sent to ${email}.` });
  } catch (err) {
    console.error('Failed to resend order started email', err);
    status.textContent = 'Could not send the email — please try again.';
  } finally {
    btn.disabled = false;
  }
}

// ── Tool cards ("Choose a tool") ───────────────────────────────
// One card per design type, combining the tool launcher with that design's
// review/approval status and actions (admin) or submit/status (customer) -
// merged into a single stacked column instead of separate sections.
function renderToolCards() {
  const cardsEl = document.getElementById('toolCards');
  cardsEl.innerHTML = DESIGN_TYPES.map(t => `
    <div class="tool-card">
      <div class="tool-card-body">
        <div class="tool-card-name">${esc(t.name)}</div>
      </div>
      <div id="toolCardStatus-${t.productType}" class="tool-card-status"></div>
    </div>`).join('');

  // Pipedrive deal links live in their own staff-only section under Customer Info.
  const pdSection = document.getElementById('pipedriveSection');
  if (pdSection) {
    pdSection.style.display = isAdmin ? '' : 'none';
    if (isAdmin) {
      document.getElementById('pipedriveRows').innerHTML = DESIGN_TYPES.map(t => `
        <div class="tool-card" style="padding:1.25rem 1.5rem">
          <div class="tool-card-name" style="font-size:16px">${esc(t.name)}</div>
          <div id="pipedriveRow-${t.productType}"></div>
        </div>`).join('');
    }
  }

  DESIGN_TYPES.forEach(t => renderToolCardStatus(t));
}

// Flags only: an order inside the 17-day window is a rush and must be approved
// 10 days before the working Friday instead. Hidden once approved.
function rushBannerHtml(productType, status) {
  if (productType !== 'flags' || ['approved', 'sent_to_print'].includes(status)) return '';
  const eventIso = _project?.customer_info?.event_date || _intake?.event_date;
  const dl = calcEffectiveDeadline(eventIso, new Date(), leadExtraFor(_project?.customer_info?.country || _intake?.country),
    savedDeadlineFor(_intake, eventIso, _project?.customer_info?.country || _intake?.country));
  if (!dl?.rush) return '';
  return `<div class="draft-card-meta"><span class="rush-badge">RUSH</span></div>
    <div class="draft-card-meta">Approval due ${esc(dl.display)} for ${esc(formatDate(eventIso))} delivery</div>`;
}

// Refreshes one design type's status block - called from init() and from
// every action that changes that design's status (submit, request changes,
// send proof, mark sent to print), so only that card needs to re-render.
function renderToolCardStatus(t) {
  const statusEl = document.getElementById(`toolCardStatus-${t.productType}`);
  const cfg = cfgFor(t.productType);

  if (!cfg) {
    const ordered = orderedFlagQty(t.productType);
    statusEl.innerHTML = `
      <div class="tool-card-group">
        ${ordered ? `<div class="tool-card-stats">${statsLineHtml(t, { count: 0, qty: 0 })}</div>` : ''}
        <div class="status-block status-draft">
          <div class="status-block-label">Status</div>
          <div class="status-block-value">${_intake ? 'Ready for design' : 'Not started'}</div>
        </div>
        ${resumeOrderHtml(t.productType)}
        <div class="tool-card-footer">
          <a class="btn primary block" href="${esc(t.editorHref)}">Start designing</a>
        </div>
      </div>`;
    if (isAdmin) renderPipedriveRow(t);
    return;
  }

  // Same "which step is next" logic the wizard sidebar uses for its own
  // active/done split (n < activeStep), just fed by design-progress signals
  // instead of "which panel is open" - there's no open wizard here. Design
  // is always done by this point (cfg exists), so activeStep only needs to
  // distinguish "no variations yet" (Variations is next) from "has
  // variations" (Review is next). Review itself is only marked done once the
  // design has actually been sent to print - short of that there's no signal
  // that it was ever visited.
  const activeStep = designHasVariations(t.productType, cfg) ? 3 : 2;
  const stepLinks = STEP_SECTIONS[t.productType].map((s, i) => {
    const n = i + 1;
    const done = n < activeStep || (n === 3 && ['sent_to_print', 'shipped'].includes(cfg.status));
    const state = (n === activeStep ? ' active' : '') + (done ? ' done' : '');
    return `
    <a class="step-item${state}" href="${esc(s.href(pid))}" title="${esc(s.label)}">
      <div class="step-num"><span>${n}</span></div>
      <div class="step-label">${esc(s.label)}</div>
    </a>`;
  }).join('');

  const status = cfg.status || 'draft';
  const stats = variationStats(t.productType, cfg);
  statusEl.innerHTML = `
    <div class="tool-card-group">
      ${rushBannerHtml(t.productType, status)}
      <div class="tool-card-stats">${statsLineHtml(t, stats)}</div>
      <div id="statusBlock-${t.productType}" class="status-block">
        <div class="status-block-label">Status</div>
        <div id="statusValue-${t.productType}" class="status-block-value"></div>
      </div>
      ${isAdmin ? `<div id="reopenRow-${t.productType}"></div>` : ''}
      ${resumeOrderHtml(t.productType)}
      <div class="tool-steps-nav">${stepLinks}</div>
    </div>
    ${isAdmin ? `
    <hr class="tool-card-divider" id="reviewLinkDividerTop-${t.productType}" style="display:none">
    <div id="reviewLinkRow-${t.productType}" style="display:none">
      <div style="font-size:12px;color:var(--gray-400);margin-bottom:6px">Review link</div>
      <div class="link-btn-row" id="reviewLinkBtnRow-${t.productType}"></div>
    </div>
    <hr class="tool-card-divider" id="reviewLinkDividerBottom-${t.productType}" style="display:none">
    <div id="statusActions-${t.productType}"></div>
    <div id="requestChangesForm-${t.productType}" style="display:none;margin-top:.75rem">
      <textarea class="form-textarea" id="requestChangesNote-${t.productType}" placeholder="What needs to change?"></textarea>
      <div style="display:flex;gap:8px;margin-top:8px">
        <button class="btn primary" onclick="window.confirmRequestChanges('${t.productType}')">Send to client</button>
        <button class="btn-secondary" onclick="window.cancelRequestChanges('${t.productType}')">Cancel</button>
      </div>
    </div>
    <div id="reviewPanelStatus-${t.productType}" style="font-size:12px;color:var(--gray-400);min-height:16px;margin-top:8px"></div>
    <div id="printSection-${t.productType}" style="display:flex;flex-direction:column;gap:.75rem"></div>
    ` : `<div id="customerStatusBody-${t.productType}" style="margin-top:1.5rem;font-size:13px;color:var(--gray-600);line-height:1.5"></div>`}
  `;

  setStatusValue(t.productType, status);

  if (isAdmin) { renderDesignAdminActions(t, cfg, status); renderPipedriveRow(t); }
  else renderCustomerDesignBody(t, cfg, status);
}

// STATUS_LABEL (status-labels.js) deliberately collapses draft/submitted
// (and approved/sent_to_print) into one bucket each for the landing-page
// filter list - but here on project.html, the status badge sits directly
// above renderCustomerDesignBody's/renderDesignAdminActions' own per-status
// message ("Submitted - our design team will review it shortly", "Request
// changes", etc.), which already reads the raw, uncollapsed status. Showing
// the collapsed "Draft" bucket label right next to that text made a freshly
// submitted design look stuck in Draft, so - same reasoning as
// sent_to_print needing to read differently from merely "Approved" - both
// get their own label here instead of falling through to the shared bucket.
function displayStatusLabel(status, productType) {
  // An order has come in but nothing has been submitted for review: staff's
  // next step is to design it, not "wait on the client".
  if (status === 'draft' && isAdmin) return designStarted(productType, cfgFor(productType)) ? 'In design' : 'Ready for design';
  if (status === 'submitted') return 'Submitted';
  if (status === 'sent_to_print') return 'Sent to Print';
  return STATUS_LABEL[status] || status;
}

// Paints the colored status block - the normal state shows the status
// label; passing `loading` swaps the value for a spinner + an in-progress
// message without losing the status-colored container, so an in-flight
// send-proof/send-to-print action reads as part of the same status block
// instead of a separate transient line below it.
function setStatusValue(productType, status, loading) {
  const block = document.getElementById(`statusBlock-${productType}`);
  const value = document.getElementById(`statusValue-${productType}`);
  if (!block || !value) return;
  block.className = 'status-block status-' + status;
  value.innerHTML = loading
    ? `<span class="spinner-sm"></span>${esc(loading)}`
    : esc(displayStatusLabel(status, productType));
}

// ── Admin actions (staff/admin only) ──────────────────────────
function renderDesignAdminActions(t, cfg, status) {
  const actionsEl = document.getElementById(`statusActions-${t.productType}`);
  document.getElementById(`requestChangesForm-${t.productType}`).style.display = 'none';

  const btn = (label, onClick, primary = false) => {
    const b = document.createElement('button');
    b.className = 'btn' + (primary ? ' primary' : '');
    b.style.marginRight = '8px';
    b.textContent = label;
    b.onclick = onClick;
    return b;
  };

  actionsEl.innerHTML = '';
  actionsEl.style.cssText = '';
  // Sits directly under the status tile, full width (not with the other
  // actions below the review link) since it undoes the tile's own state.
  const reopenEl = document.getElementById(`reopenRow-${t.productType}`);
  reopenEl.innerHTML = '';
  if (status === 'approved') {
    const b = btn('Cancel Approval', () => window.reopenForReview(t.productType));
    b.classList.add('block');
    b.style.marginRight = '0';
    reopenEl.appendChild(b);
  }
  if (status === 'sent_to_print') {
    const b = btn('Cancel Completion', () => window.cancelCompletion(t.productType));
    b.classList.add('block');
    b.style.marginRight = '0';
    reopenEl.appendChild(b);
  }
  if (status === 'submitted') {
    actionsEl.appendChild(btn('Request changes', () => {
      document.getElementById(`requestChangesForm-${t.productType}`).style.display = '';
      document.getElementById(`requestChangesNote-${t.productType}`).value = '';
    }));
  } else if (status === 'draft') {
    // Normally the client submits it themselves - but an admin-created
    // project (landing.js's "+ New project" fast path, owned by the staff
    // member who made it) has no separate client to do that, so it would
    // otherwise sit in draft forever. Staff can submit on its behalf here
    // too - the RPC already allows staff/admin to call
    // submit_design_for_review for any project, owned or not.
    {
      const hasVars = designStarted(t.productType, cfg);
      const a = document.createElement('a');
      a.className = 'btn primary block';
      a.href = t.editorHref;
      a.textContent = hasVars ? 'Continue designing' : 'Start designing';
      actionsEl.appendChild(a);
      if (hasVars) {
        const sub = btn('Send for review', () => window.sendProofToClient(t.productType));
        sub.classList.add('block');
        sub.style.marginRight = '0';
        actionsEl.appendChild(sub);
      }
      actionsEl.style.cssText = 'display:flex;flex-direction:column;gap:8px';
    }
  }
  // needs_changes/proof_sent: nothing extra here - sending/resending a
  // proof is handled by the "Send proof" button in the review-link section
  // below. approved/sent_to_print: handled by the full-width print section.

  renderReviewLinkSection(t.productType, status);
  renderPrintSection(t.productType, status, cfg);
}

// Once a proof has gone out at least once (share_token set), surface the
// same link staff already emailed so it can be copied again - one shared
// link/token for both design types. The "Send proof" button covers both
// the very first send and every resend/reshare after (admin_send_design_proof
// accepts submitted/needs_changes/proof_sent and reuses the existing token -
// see 20260913000000_per_design_status_workflow.sql), so there's no separate
// "resend" action to maintain.
function renderReviewLinkSection(productType, status) {
  const row = document.getElementById(`reviewLinkRow-${productType}`);
  const dividerTop = document.getElementById(`reviewLinkDividerTop-${productType}`);
  const dividerBottom = document.getElementById(`reviewLinkDividerBottom-${productType}`);
  const hasToken = !!_project.share_token;
  const canSend = ['submitted', 'needs_changes', 'proof_sent'].includes(status);
  if (!hasToken && !canSend) {
    row.style.display = 'none';
    dividerTop.style.display = 'none';
    dividerBottom.style.display = 'none';
    return;
  }
  row.style.display = '';
  dividerTop.style.display = '';
  dividerBottom.style.display = '';

  // No visible URL - just the actions. Copy/refreshProjectStatus build the
  // link straight from _project.share_token instead of reading it back out
  // of an input.
  document.getElementById(`reviewLinkBtnRow-${productType}`).innerHTML = `
    ${hasToken ? `<button class="btn sm" onclick="window.copyReviewLink('${productType}')">Copy</button>` : ''}
    ${hasToken ? `<button class="btn sm" onclick="window.refreshProjectStatus('${productType}')" title="Refresh with the latest saved design"><i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i> Update</button>` : ''}
    ${canSend ? `<button class="btn sm primary" onclick="window.sendProofToClient('${productType}')">Send proof</button>` : ''}
  `;
}

// Prestige's side of the handoff, whatever the design status: the latest completed
// download across the project's order pages, "not yet downloaded" while a Prestige
// link exists but nothing has been downloaded, and a failure line if the newest
// attempt failed. Nothing at all until a Prestige link has been generated.
function fillPrestigeReceived() {
  Promise.all([loadLatestPrestigeDownload(pid), loadLatestPrestigeDownloadError(pid), loadLatestPrestigeOrder(pid)]).then(([last, failed, order]) => {
    const recvEl = document.getElementById('prestigeReceived');
    if (!recvEl) return;
    const fmt = iso => new Date(iso).toLocaleString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
    });
    const lines = [];
    const delivery = deliveryLineHtml(order);
    if (delivery) lines.push(delivery);
    if (last) lines.push(`<i class="fa-solid fa-circle-check" aria-hidden="true"></i> <strong>Downloaded by Prestige</strong> · latest ${fmt(last.downloaded_at)}`);
    else if (order) lines.push('Not yet downloaded by Prestige');
    // Only surface a failure that hasn't since been followed by a successful download.
    if (failed && (!last || failed.created_at > last.downloaded_at)) {
      lines.push(`<span style="color:#c0392b" title="${esc(`${failed.stage || 'unknown'}: ${failed.error || ''}`)}"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i> <strong>Prestige download failed</strong> · ${fmt(failed.created_at)}</span>`);
    }
    recvEl.innerHTML = lines.join('<br>');
  }).catch(err => console.error('Failed to load Prestige download', err));
}

// Full-width, divider-separated print action - split out from the other
// (lighter-weight) review actions above since sending to print is the
// irreversible, "this is really happening" step. Flags can still be
// tweaked and resent after going to print (a client-requested change
// caught late, a vendor-flagged issue) - see
// 20260915000000_allow_resend_to_print.sql. Hole signs go through a
// separate, non-automated print process, so there's nothing to resend.
function renderPrintSection(productType, status, cfg) {
  const el = document.getElementById(`printSection-${productType}`);
  // Shipped (flags only) = Prestige added a tracking number; it can still be resent, and stays shipped.
  const sentOut = status === 'sent_to_print' || status === 'shipped';
  const label = productType === 'flags'
    ? (sentOut ? 'Resend to Prestige Flag' : 'Send to Prestige Flag')
    : 'Mark sent to print';
  const show = status === 'approved' || (sentOut && productType === 'flags');
  if (!show) {
    // Prestige may have downloaded a file even when the design isn't
    // approved / sent (e.g. a prepared page, or an order sent outside the app),
    // so the received line stands alone here.
    el.innerHTML = productType === 'flags' ? `<div id="prestigeReceived" style="font-size:12px;color:var(--gray-400)"></div>` : '';
    if (productType === 'flags') fillPrestigeReceived();
    return;
  }

  const approverText = cfg?.approved_by_name || cfg?.approved_by_email
    ? `Approved by ${esc(cfg.approved_by_name || '')}${cfg.approved_by_email ? ` (${esc(cfg.approved_by_email)})` : ''}`
    : '';

  // The "last sent" label only applies once there's actually a previous
  // send to show (sent_to_print) - omitted entirely for 'approved' (nothing
  // sent yet) rather than left as an empty flex child, which would still
  // eat a gap slot between the divider and the button.
  el.innerHTML = `
    <hr class="tool-card-divider">
    ${approverText ? `<div style="font-size:12px;color:var(--gray-400)">${approverText}</div>` : ''}
    ${status === 'shipped' && _project?.flag_tracking_number ? `<div style="font-size:12px;color:var(--gray-400)">Tracking #: ${trackingLinkHtml(_project.flag_tracking_number)}</div>` : ''}
    ${sentOut ? `<div id="printMeta-${productType}" style="font-size:12px;color:var(--gray-400)"></div>` : ''}
    <button class="btn primary block" onclick="window.confirmMarkSentToPrint('${productType}')">${esc(label)}</button>
    ${productType === 'flags' && status === 'approved' ? `<button class="btn block" onclick="window.markSentToPrestigeManually()" title="Files were sent to Prestige outside the app - record it without emailing them">Mark as complete</button>` : ''}
    ${productType === 'flags' ? `<div id="prestigeReceived" style="font-size:12px;color:var(--gray-400)"></div>` : ''}
  `;

  // Prestige's side of the handoff: the latest download of any of this project's order pages.
  if (productType === 'flags') fillPrestigeReceived();

  // Fetched separately (not awaited) so the button itself renders instantly
  // - the timestamp just fills in a beat later once the query resolves.
  if (sentOut) {
    loadLatestPrintAction(pid, productType).then(action => {
      if (!action?.created_at) return;
      const metaEl = document.getElementById(`printMeta-${productType}`);
      if (!metaEl) return;
      const stamp = new Date(action.created_at).toLocaleString('en-US', {
        month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
      });
      metaEl.textContent = `Last sent ${stamp}`;
    }).catch(err => console.error('Failed to load last print timestamp', err));
  }
}

// ── Customer status body (non-admin owners) ───────────────────
async function renderCustomerDesignBody(t, cfg, status) {
  const body = document.getElementById(`customerStatusBody-${t.productType}`);
  const hasVariations = designHasVariations(t.productType, cfg);
  const submitBtn = (label) => `<br><button type="button" class="btn sm primary" style="margin-top:8px" onclick="window.submitForReview('${t.productType}')">${esc(label)}</button>`;

  if (status === 'draft') {
    body.innerHTML = hasVariations
      ? `Finish your design, then submit for review when you’re ready.${submitBtn('Submit for review')}`
      : 'Choose a tool above to start designing. You’ll be able to submit for review once you have a variation.';
  } else if (status === 'needs_changes') {
    let note = null;
    try {
      note = await loadLatestChangeNote(pid, t.productType);
    } catch (err) {
      console.error('Failed to load change note', err);
    }
    const noteText = note?.note ? `"${note.note}"` : 'Changes were requested.';
    body.innerHTML = `${esc(noteText)}<br><a href="${esc(t.editorHref)}" style="color:var(--accent)">Make your changes →</a>${hasVariations ? submitBtn('Resubmit for review') : ''}`;
  } else if (status === 'submitted') {
    body.textContent = 'Submitted — our design team will review it shortly.';
  } else if (status === 'proof_sent') {
    body.textContent = 'We’ve sent your proof for review. We’ll follow up once you’ve responded.';
  } else if (status === 'approved') {
    body.innerHTML = `Approved — your order is being prepared for print.${approvedByLine(cfg)}`;
  } else if (status === 'sent_to_print') {
    body.innerHTML = `Sent to print.${approvedByLine(cfg)}`;
  } else if (status === 'shipped') {
    body.innerHTML = `Shipped${_project?.flag_tracking_number ? ` — tracking # ${trackingLinkHtml(_project.flag_tracking_number)}` : ''}.${approvedByLine(cfg)}`;
  }
}

// Design-level approver identity, stamped by client_approve_design_proof at
// the moment of approval (flag_config.approved_by_name/approved_by_email or
// the hole-sign equivalent) - shared by the customer and admin status bodies
// so both surfaces read from the same source.
function approvedByLine(cfg) {
  if (!cfg?.approved_by_name && !cfg?.approved_by_email) return '';
  return `<br><span style="color:var(--gray-400)">Approved by ${esc(cfg.approved_by_name || '')}${cfg.approved_by_email ? ` (${esc(cfg.approved_by_email)})` : ''}</span>`;
}

// Shared by the customer status body's own button and the admin panel's
// staff-submit action below (submit_design_for_review's RPC already permits
// staff/admin to call this for any project, not just ones they own - see
// 20260913000000_per_design_status_workflow.sql).
// ── Pipedrive deal link (staff/admin only) ────────────────────
// Studio moves the linked deal through Pipedrive stages as this design's status
// changes (DB trigger -> `pipedrive` edge function; see
// supabase/migrations/20261117010000_pipedrive_status_sync_trigger.sql). Staff
// link a deal manually, one per design type. UI-convenience only: the deal-id
// columns are guarded by a DB trigger and the edge function re-checks the role.
const PIPEDRIVE_DEAL_COLUMN = { flags: 'pipedrive_flags_deal_id', 'hole-signs': 'pipedrive_hs_deal_id' };
const _dealCache = new Map(); // dealId -> { deal } | { missing: true } | { unavailable: true }

async function lookupDeal(dealId) {
  if (_dealCache.has(dealId)) return _dealCache.get(dealId);
  let result;
  try {
    result = await pipedriveGetDeal(dealId);
  } catch (err) {
    result = err.status === 404 ? { missing: true } : { unavailable: true };
  }
  _dealCache.set(dealId, result);
  return result;
}

async function renderPipedriveRow(t, { searching = false } = {}) {
  const el = document.getElementById(`pipedriveRow-${t.productType}`);
  if (!el) return;
  const pt = t.productType;
  const dealId = _project?.[PIPEDRIVE_DEAL_COLUMN[pt]];
  const label = '<div style="font-size:12px;color:var(--gray-400);margin-bottom:6px">Pipedrive deal</div>';
  const wrap = inner => `${label}${inner}`;

  if (searching) {
    el.innerHTML = wrap(`
      <input class="ci-input" id="pdSearch-${pt}" type="text" placeholder="Search deals by title…" autocomplete="off">
      <div id="pdResults-${pt}" style="margin-top:6px;font-size:13px"></div>
      <button class="btn-secondary" style="margin-top:8px" onclick="window.cancelPipedriveSearch('${pt}')">Cancel</button>`);
    const input = document.getElementById(`pdSearch-${pt}`);
    input.focus();
    let timer;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => runPipedriveSearch(pt, input.value), 300);
    });
    return;
  }

  if (!dealId) {
    el.innerHTML = wrap(`<button class="btn block" onclick="window.startPipedriveSearch('${pt}')">Link Pipedrive deal</button>`);
    return;
  }

  el.innerHTML = wrap(`<div style="font-size:13px;color:var(--gray-400)">Deal #${esc(String(dealId))}…</div>`);
  const info = await lookupDeal(dealId);
  // Re-check: the row may have been re-rendered/unlinked while the lookup was in flight.
  if (_project?.[PIPEDRIVE_DEAL_COLUMN[pt]] !== dealId) return;
  const name = info.deal
    ? `<a href="${esc(info.deal.url)}" target="_blank" rel="noopener">${esc(info.deal.title)} ↗</a>`
    : info.missing
      ? `Deal #${esc(String(dealId))} <span style="color:var(--gray-400)">(not found in Pipedrive - it may have been deleted or merged)</span>`
      : `Deal #${esc(String(dealId))} <span style="color:var(--gray-400)">(couldn't reach Pipedrive)</span>`;
  el.innerHTML = wrap(`
    <div style="font-size:13px;margin-bottom:8px;word-break:break-word">${name}</div>
    <div style="display:flex;gap:8px">
      <button class="btn-secondary" onclick="window.startPipedriveSearch('${pt}')">Change</button>
      <button class="btn-secondary" onclick="window.unlinkPipedriveDeal('${pt}')">Unlink</button>
    </div>
    <div id="pdSync-${pt}" style="margin-top:8px;font-size:12px;line-height:1.4"></div>`);
  renderPipedriveSync(t);
}

// Pipedrive's error bodies are JSON ("Pipedrive 403: {...,"error":"Cannot update..."}"); show just the message.
function prettySyncError(raw) {
  const m = /"error":"([^"]+)"/.exec(raw || '');
  return m ? m[1] : (raw || 'Unknown error');
}

const SYNC_MAX_ATTEMPTS = 5; // keep in sync with pipedrive_retry_due() in the sync_log migration

// Shows the outcome of the last sync of this design's status to its Pipedrive deal: a spinner while
// in flight, a quiet "synced" line on success, and an explicit failure (with Retry now) otherwise.
async function renderPipedriveSync(t, polls = 0) {
  const pt = t.productType;
  const el = document.getElementById(`pdSync-${pt}`);
  if (!el) return;
  let row;
  try { row = await loadLatestPipedriveSync(pid, pt); } catch { return; }
  // Re-check: the row may have been re-rendered (unlinked/changed) while the query was in flight.
  const el2 = document.getElementById(`pdSync-${pt}`);
  if (!el2) return;
  const muted = txt => `<span style="color:var(--gray-400)">${txt}</span>`;
  const retryBtn = `<button class="btn-secondary" style="margin-top:6px" onclick="window.retryPipedriveSync('${pt}')">Retry now</button>`;
  if (!row) { el2.innerHTML = ''; return; }

  if (row.state === 'pending') {
    el2.innerHTML = muted('<span class="spinner-sm"></span>Syncing to Pipedrive…');
    if (polls < 5) setTimeout(() => renderPipedriveSync(t, polls + 1), 4000);
  } else if (row.state === 'ok') {
    el2.innerHTML = muted(`Synced to Pipedrive ${esc(new Date(row.updated_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))}`);
  } else if (row.state === 'skipped') {
    el2.innerHTML = row.last_error === 'no_stage_mapped'
      ? muted(`No Pipedrive stage is mapped for this status, so the deal wasn't moved.`)
      : '';
  } else if (row.state === 'failed') {
    const retrying = row.retryable && row.attempts < SYNC_MAX_ATTEMPTS;
    el2.innerHTML = `
      <div style="color:var(--red, #b3261e)">Pipedrive sync failed: ${esc(prettySyncError(row.last_error))}</div>
      <div>${retrying
        ? muted(`Retrying automatically (attempt ${row.attempts} of ${SYNC_MAX_ATTEMPTS}).`)
        : muted(row.retryable ? `Gave up after ${SYNC_MAX_ATTEMPTS} attempts.` : `This won't succeed on retry - check the linked deal.`)}</div>
      ${retryBtn}`;
  }
}

window.retryPipedriveSync = async function (pt) {
  const t = DESIGN_TYPES.find(x => x.productType === pt);
  const el = document.getElementById(`pdSync-${pt}`);
  if (el) el.innerHTML = '<span class="spinner-sm"></span>Retrying…';
  try { await pipedriveMoveDeal(pid, pt); } catch { /* the failure is recorded on the sync_log row and shown below */ }
  renderPipedriveSync(t);
};

async function runPipedriveSearch(pt, term) {
  const out = document.getElementById(`pdResults-${pt}`);
  if (!out) return;
  if (term.trim().length < 2) { out.innerHTML = ''; return; }
  out.innerHTML = '<span class="spinner-sm"></span>Searching…';
  try {
    const { deals } = await pipedriveSearchDeals(term, pt);
    // Drop a stale response if the user kept typing.
    if (document.getElementById(`pdSearch-${pt}`)?.value !== term) return;
    out.innerHTML = deals.length
      ? deals.map(d => `<button class="btn-secondary block" style="text-align:left;margin-bottom:4px" data-deal="${esc(String(d.id))}">${esc(d.title)} <span style="color:var(--gray-400)">#${esc(String(d.id))}${d.status && d.status !== 'open' ? ' · ' + esc(d.status) : ''}</span></button>`).join('')
      : '<span style="color:var(--gray-400)">No matching deals</span>';
    out.querySelectorAll('[data-deal]').forEach(b => {
      b.onclick = () => linkPipedriveDeal(pt, Number(b.dataset.deal));
    });
  } catch (err) {
    out.innerHTML = `<span style="color:var(--red, #b3261e)">${esc(err.message)}</span>`;
  }
}

async function linkPipedriveDeal(pt, dealId) {
  const t = DESIGN_TYPES.find(x => x.productType === pt);
  const out = document.getElementById(`pdResults-${pt}`);
  let filledFromDeal = false;
  if (out) out.innerHTML = '<span class="spinner-sm"></span>Linking…';
  try {
    const { deal, filled, named } = await pipedriveLinkDeal(pid, pt, dealId);
    filledFromDeal = filled?.length > 0 || !!named;
    _project[PIPEDRIVE_DEAL_COLUMN[pt]] = dealId;
    if (deal) _dealCache.set(dealId, { deal });
    renderPipedriveRow(t);
  } catch (err) {
    if (out) out.innerHTML = `<span style="color:var(--red, #b3261e)">${esc(err.message)}</span>`;
    return;
  }
  // Sync immediately so the deal lands on the stage for the design's current status instead of
  // waiting for the next status change. Failures are recorded on the sync_log row and shown by
  // renderPipedriveSync, so they're swallowed here.
  try { await pipedriveMoveDeal(pid, pt); } catch { /* shown below */ }
  renderPipedriveRow(t);
  // The link pulled event/contact details into the project: reload so the header summary, deadline
  // and contact info reflect them instead of waiting for a manual refresh.
  if (filledFromDeal) window.location.reload();
}

window.startPipedriveSearch = function (pt) {
  renderPipedriveRow(DESIGN_TYPES.find(x => x.productType === pt), { searching: true });
};
window.cancelPipedriveSearch = function (pt) {
  renderPipedriveRow(DESIGN_TYPES.find(x => x.productType === pt));
};
window.unlinkPipedriveDeal = async function (pt) {
  const t = DESIGN_TYPES.find(x => x.productType === pt);
  try {
    await pipedriveLinkDeal(pid, pt, null);
    _project[PIPEDRIVE_DEAL_COLUMN[pt]] = null;
  } catch (err) {
    alert(`Couldn't unlink: ${err.message}`);
  }
  renderPipedriveRow(t);
};

window.submitForReview = async function (productType) {
  try {
    await submitDesignForReview(pid, productType);
    const cfg = cfgFor(productType);
    if (cfg) cfg.status = 'submitted';
    renderToolCardStatus(DESIGN_TYPES.find(t => t.productType === productType));
  } catch (err) {
    console.error('Failed to submit for review', err);
    alert('Could not submit for review — please try again.');
  }
};

init();

// ── Customer details modal ──────────────────────────────────
// The dedicated /customer.html page was removed (it depended on a local-only
// package path that broke the Vercel build). This is an editable form instead
// of a read-only view — customer_info is separate from the original order
// intake, so designers can fill in or correct details straight from here,
// including for projects where no order form was ever submitted.
const customerModal = document.getElementById('customerModal');

// Covers every field the order form collects across Steps 1-3 (event
// details, contact/shipping, design preferences) so staff can see and correct
// the full original submission in one place - not just name/address.
// flag_style/flag_setup use the same option sets as the order form's picker/
// toggle so saved values stay clean (a fixed vocabulary, not free text).
// flag_colors is a structured {zones,gsTag,gsTagMode} object from the order
// form's color pickers — shown read-only (a "colors-display" field, skipped
// by the save loop below since it has no input element) rather than made
// editable here; see the flag/hole-sign designer for that instead. It always
// reads from customer_info/intake, never from the live flag_config, so it
// stays a fixed snapshot of what was ordered even after the design is edited.
const FLAG_SETUP_OPTIONS = [
  { value: 'same', label: 'Same Front & Back' },
  { value: 'different', label: 'Different Front & Back' },
];

const CUSTOMER_FIELDS = [
  { key: 'event_name', label: 'Event Name', type: 'text' },
  { key: 'course_name', label: 'Course Name', type: 'text' },
  { key: 'event_date', label: 'Delivery Date', type: 'date' },
  { key: 'event_source_url', label: 'Event Site Link', type: 'url' },
  { key: 'contact_name', label: 'Contact Name', type: 'text' },
  { key: 'contact_email', label: 'Contact Email', type: 'email' },
  { key: 'ship_to', label: 'Ship To (Full Name)', type: 'text' },
  { key: 'attn', label: 'ATTN', type: 'text' },
  { key: 'address_line1', label: 'Address Line 1', type: 'text' },
  { key: 'address_line2', label: 'Address Line 2', type: 'text' },
  { key: 'city', label: 'City', type: 'text', pair: true },
  { key: 'state_province', label: 'State / Province', type: 'text', pair: true },
  { key: 'postal_code', label: 'Postal Code', type: 'text', pair: true },
  { key: 'country', label: 'Country', type: 'text', pair: true },
  { key: 'flag_style', label: 'Flag Style', type: 'select', options: LISTED_FLAGS.map(f => ({ value: f.id, label: f.name })) },
  { key: 'flag_colors', label: 'Flag Colors', type: 'colors-display' },
  { key: 'flag_setup', label: 'Flag Setup', type: 'select', options: FLAG_SETUP_OPTIONS },
  { key: 'flag_qty', label: 'Quantity', type: 'number' },
  { key: 'design_source', label: 'Design Source', type: 'select', options: [{ value: 'new', label: 'New design' }, { value: 'repeat', label: 'Reuse past design' }] },
  { key: 'repeat_event_name', label: 'Reusing Design From', type: 'text' },
  { key: 'design_notes', label: 'Design Description / Changes', type: 'textarea' },
  { key: 'front_design_notes', label: 'Front Design Notes', type: 'textarea' },
  { key: 'back_design_notes', label: 'Back Design Notes', type: 'textarea' },
];

function flagColorsDisplayHtml(colors) {
  const zones = colors && Array.isArray(colors.zones) ? colors.zones : [];
  if (!zones.length) return '<span style="color:var(--gray-400);font-size:13px">No colors on file</span>';
  return `<div style="display:flex;flex-wrap:wrap;gap:12px;padding:.3rem 0">${zones.map(z => `
    <span style="display:inline-flex;align-items:center;gap:6px;font-size:13px">
      <span style="display:inline-block;width:13px;height:13px;border-radius:50%;background:${esc(z.hex || '#fff')};border:1px solid var(--gray-100);flex-shrink:0"></span>
      ${esc(z.label || z.zone || '')}: ${esc(z.name || z.hex || '—')}
    </span>`).join('')}</div>`;
}

function fieldHtml(f, value) {
  const inputId = 'cf-' + f.key;
  if (f.type === 'textarea') {
    const v = esc(value ?? '');
    return `<div class="form-row"><label class="form-label" for="${inputId}">${f.label}</label><textarea class="form-textarea" id="${inputId}">${v}</textarea></div>`;
  }
  if (f.type === 'select') {
    const opts = f.options.map(o => `<option value="${esc(o.value)}"${o.value === value ? ' selected' : ''}>${esc(o.label)}</option>`).join('');
    return `<div class="form-row"><label class="form-label" for="${inputId}">${f.label}</label><select class="form-select" id="${inputId}"><option value=""${value ? '' : ' selected'}>—</option>${opts}</select></div>`;
  }
  if (f.type === 'colors-display') {
    return `<div class="form-row"><label class="form-label">${f.label}</label>${flagColorsDisplayHtml(value)}</div>`;
  }
  const v = esc(value ?? '');
  return `<div class="form-row"><label class="form-label" for="${inputId}">${f.label}</label><input class="form-input" id="${inputId}" type="${f.type}" value="${v}"></div>`;
}

window.openCustomerModal = function () {
  const body = document.getElementById('customerModalBody');
  const status = document.getElementById('customerModalStatus');
  if (status) status.textContent = '';
  // customer_info is the editable record; fall back to the original order-form
  // submission only to pre-fill fields that have never been edited here yet.
  const ci = _project?.customer_info || {};
  const intake = _intake || {};
  const get = key => ci[key] ?? intake[key] ?? '';

  let html = '';
  let i = 0;
  while (i < CUSTOMER_FIELDS.length) {
    const f = CUSTOMER_FIELDS[i];
    if (f.pair && CUSTOMER_FIELDS[i + 1]?.pair) {
      html += `<div class="form-row-pair">${fieldHtml(f, get(f.key))}${fieldHtml(CUSTOMER_FIELDS[i + 1], get(CUSTOMER_FIELDS[i + 1].key))}</div>`;
      i += 2;
    } else {
      html += fieldHtml(f, get(f.key));
      i += 1;
    }
  }
  body.innerHTML = html;
  customerModal.style.display = 'flex';
};

window.saveCustomerInfo = async function () {
  const btn = document.getElementById('customerSaveBtn');
  const status = document.getElementById('customerModalStatus');
  const info = { ..._project?.customer_info };
  CUSTOMER_FIELDS.forEach(f => {
    const el = document.getElementById('cf-' + f.key);
    if (el) info[f.key] = el.value || null;
  });
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    await upsertCustomerInfo(pid, info);
    _project = { ..._project, customer_info: info };
    const name = info.contact_name || '';
    const event = info.event_name || '';
    const summary = [name, event].filter(Boolean).join(' · ');
    const summaryEl = document.getElementById('customerInfoSummary');
    if (summaryEl) summaryEl.textContent = summary || 'Contact, shipping & design preferences';
    customerModal.style.display = 'none';
  } catch (err) {
    console.error('Failed to save customer info', err);
    if (status) status.textContent = 'Could not save — please try again.';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save';
  }
};

window.closeCustomerModal = function () {
  customerModal.style.display = 'none';
};

// ── Delete modal ───────────────────────────────────────────
const deleteModal = document.getElementById('deleteModal');
const deleteBtn   = document.getElementById('deleteConfirmBtn');

window.openDeleteModal = function() {
  if (_project?.pipedrive_flags_deal_id || _project?.pipedrive_hs_deal_id) {
    alert('This project is linked to a Pipedrive deal. Unlink the deal (Pipedrive section below) before deleting the project.');
    return;
  }
  deleteModal.style.display = 'flex';
};

window.closeDeleteModal = function() {
  deleteModal.style.display = 'none';
};

window.confirmDelete = async function() {
  deleteBtn.disabled = true;
  deleteBtn.textContent = 'Deleting…';
  try {
    await deleteProject(pid);
    window.location.href = '/';
  } catch (err) {
    console.error(err);
    alert(err?.hint === 'pipedrive_linked'
      ? 'This project is linked to a Pipedrive deal. Unlink it before deleting.'
      : 'Could not delete project.');
    deleteBtn.disabled = false;
    deleteBtn.textContent = 'Delete';
  }
};

function setReviewPanelStatus(productType, message) {
  const el = document.getElementById(`reviewPanelStatus-${productType}`);
  if (el) el.textContent = message || '';
}

window.cancelRequestChanges = function (productType) {
  document.getElementById(`requestChangesForm-${productType}`).style.display = 'none';
};

window.confirmRequestChanges = async function (productType) {
  const note = document.getElementById(`requestChangesNote-${productType}`).value.trim() || null;
  setReviewPanelStatus(productType, '');
  try {
    await adminRequestDesignChanges(pid, productType, note);
    const cfg = cfgFor(productType);
    if (cfg) cfg.status = 'needs_changes';
    renderToolCardStatus(DESIGN_TYPES.find(t => t.productType === productType));
  } catch (err) {
    console.error('Failed to request changes', err);
    setReviewPanelStatus(productType, 'Could not request changes — please try again.');
  }
};

window.cancelCompletion = async function (productType) {
  if (!confirm('Cancel completion? The design goes back to "Approved" so it can be edited and sent to print again.')) return;
  setReviewPanelStatus(productType, '');
  try {
    await adminCancelDesignCompletion(pid, productType);
    const cfg = cfgFor(productType);
    if (cfg) cfg.status = 'approved';
    renderToolCardStatus(DESIGN_TYPES.find(t => t.productType === productType));
  } catch (err) {
    console.error('Failed to cancel completion', err);
    setReviewPanelStatus(productType, 'Could not cancel completion — please try again.');
  }
};

window.reopenForReview = async function (productType) {
  if (!confirm('Cancel this approval? The design goes back to "Proof sent", the review link stays live, and every variation must be re-approved by the client.')) return;
  setReviewPanelStatus(productType, '');
  try {
    await adminReopenDesignReview(pid, productType);
    const cfg = cfgFor(productType);
    if (cfg) {
      cfg.status = 'proof_sent';
      cfg.approved_by_name = cfg.approved_by_email = cfg.approved_at = null;
    }
    renderToolCardStatus(DESIGN_TYPES.find(t => t.productType === productType));
  } catch (err) {
    console.error('Failed to reopen for review', err);
    setReviewPanelStatus(productType, 'Could not reopen for review — please try again.');
  }
};

// Same "best known contact" precedence as the Customer details modal's `get`
// (line ~246): customer_info overrides only exist because staff corrected or
// filled in a value there, so they take priority; the order-submitted intake
// is the default for anything staff hasn't touched.
function contactInfo() {
  const ci = _project?.customer_info || {};
  const intake = _intake || {};
  return {
    name: ci.contact_name ?? intake.contact_name ?? '',
    email: ci.contact_email ?? intake.contact_email ?? '',
    eventName: ci.event_name ?? intake.event_name ?? '',
  };
}

let _proofEmailProductType = null;
let _modalResend = false; // modal is resending the "order started" email, not a proof

function setProofModalCopy(title, button) {
  document.getElementById('proofEmailTitle').textContent = title;
  document.getElementById('proofEmailSaveBtn').textContent = button;
}

window.closeProofEmailModal = function () {
  document.getElementById('proofEmailModal').style.display = 'none';
  _proofEmailProductType = null;
};

window.confirmProofEmail = async function () {
  if (_modalResend) return confirmResendStarted();
  const input = document.getElementById('proofEmailInput');
  const status = document.getElementById('proofEmailStatus');
  const btn = document.getElementById('proofEmailSaveBtn');
  const productType = _proofEmailProductType;
  const note = document.getElementById('proofNoteInput').value.trim();
  const needsEmail = !contactInfo().email;
  const email = input.value.trim();
  if (needsEmail && (!email || !input.checkValidity())) {
    status.textContent = 'Please enter a valid email address.';
    return;
  }
  btn.disabled = true;
  try {
    if (needsEmail) {
      const info = { ..._project?.customer_info, contact_email: email };
      await upsertCustomerInfo(pid, info);
      _project = { ..._project, customer_info: info };
    }
    window.closeProofEmailModal();
    await sendProof(productType, note);
  } catch (err) {
    console.error('Failed to save contact email', err);
    status.textContent = 'Could not save — please try again.';
  } finally {
    btn.disabled = false;
  }
};

window.sendProofToClient = function (productType) {
  _proofEmailProductType = productType;
  _modalResend = false;
  setProofModalCopy('Send proof', 'Send proof');
  document.getElementById('proofNoteGroup').style.display = '';
  const { email } = contactInfo();
  const input = document.getElementById('proofEmailInput');
  input.value = '';
  input.style.display = email ? 'none' : '';
  document.getElementById('proofEmailRecipient').textContent = email
    ? `The review link will be emailed to ${email}.`
    : "There's no contact email on file for this project. Add one so the proof link can be emailed to the client.";
  document.getElementById('proofNoteInput').value = '';
  document.getElementById('proofEmailStatus').textContent = '';
  document.getElementById('proofEmailModal').style.display = 'flex';
  (email ? document.getElementById('proofNoteInput') : input).focus();
};

async function sendProof(productType, note) {
  // Any send that isn't the client's very first proof - a resend after
  // needs_changes, or a reshare of an updated design while still proof_sent -
  // gets the "revised proof" copy instead of the original "ready for review".
  const status = cfgFor(productType)?.status || 'draft';
  const isRevision = status !== 'submitted' && status !== 'draft';
  setStatusValue(productType, status, 'Sending proof…');
  try {
    // Staff sending straight from a draft (the order-intake flow) skips the
    // separate submitted/"Request changes" stop: submit, then send the proof.
    // admin_send_design_proof only accepts submitted/needs_changes/proof_sent.
    if (status === 'draft') await submitDesignForReview(pid, productType);
    const token = await adminSendDesignProof(pid, productType, note);
    // Sending the proof reopens the design for the client: mark the edit
    // requests they sent as addressed so review.html stops showing the
    // "designer is reviewing your notes" holding screen.
    await resolveFeedback(pid, productType).catch(err => console.warn('resolveFeedback failed', err));
    const reviewUrl = `${window.location.origin}/review?token=${token}&tab=${productType === 'flags' ? 'flags' : 'hole-signs'}`;
    const contact = contactInfo();
    let emailProblem = '';
    if (!contact.email) {
      emailProblem = 'no customer email on file';
    } else {
      await sendProofReady({
        contactName: contact.name,
        contactEmail: contact.email,
        eventName: contact.eventName || 'your event',
        reviewUrl,
        isRevision,
        productType,
      }).catch(async err => {
        console.error('sendProofReady failed', err);
        const row = await loadLatestEmailFailure(pid, 'proof-ready').catch(() => null);
        emailProblem = row
          ? `the email to ${row.recipient} failed (${row.http_status ?? 'no response'}: ${extractSendGridMessage(row.error)})`
          : 'the email failed to send';
      });
    }
    const [project, flagCfg, holeCfg] = await Promise.all([
      loadProject(pid),
      loadFlagConfig(pid).catch(() => null),
      loadHoleSignConfig(pid).catch(() => null),
    ]);
    _project = project;
    _flagCfg = flagCfg;
    _holeCfg = holeCfg;
    renderToolCardStatus(DESIGN_TYPES.find(t => t.productType === productType));
    setReviewPanelStatus(productType, emailProblem
      ? `Proof is ready, but ${emailProblem} — use Copy review link to send it manually.`
      : 'Proof sent.');
  } catch (err) {
    console.error('Failed to send proof', err);
    setStatusValue(productType, status);
    setReviewPanelStatus(productType, 'Could not send the proof — please try again.');
  }
}

// SendGrid error bodies are JSON like {"errors":[{"message":"..."}]}.
function extractSendGridMessage(raw) {
  try { return JSON.parse(raw).errors?.[0]?.message || raw; } catch { return raw || 'unknown error'; }
}

window.copyReviewLink = function (productType) {
  if (!_project?.share_token) return;
  const url = `${window.location.origin}/review?token=${_project.share_token}&tab=${productType === 'flags' ? 'flags' : 'hole-signs'}`;
  navigator.clipboard.writeText(url).then(() => {
    toast.success('Review link copied');
  });
};

// Re-fetches the project/flag/hole-sign config and re-renders both tool
// cards — for staff's own peace of mind before sharing/copying the link,
// since this page (unlike review.html) has no realtime subscription of its
// own and only ever reflects whatever was loaded at page load or the last
// refresh. Refreshing here doesn't need to write anything: review.html
// always reads the current DB row itself, so once a design is actually
// saved, the review page already has it either way — this just brings
// THIS page's own view back in sync so staff aren't looking at a stale
// status/variation count while copying the link.
window.refreshProjectStatus = async function (productType) {
  try {
    // Update = "the design is ready again": reopen it for the client. Only
    // from needs_changes/proof_sent - a first send still goes through
    // Send proof so the email goes out.
    const status = cfgFor(productType)?.status;
    if (status === 'needs_changes' || status === 'proof_sent') {
      await adminSendDesignProof(pid, productType);
      await resolveFeedback(pid, productType);
    }
    await loadProjectData();
    renderToolCards();
    setReviewPanelStatus(productType, '');
    toast.success('Updated', { message: 'The review link now shows the latest design.' });
  } catch (err) {
    console.error('Failed to refresh project status', err);
    setReviewPanelStatus(productType, '');
    toast.error('Could not refresh', { message: 'Please try again.' });
  }
};

// Files went to Prestige outside the app (emailed/uploaded by hand): record
// the status transition only - no zip build, no Prestige email.
window.markSentToPrestigeManually = async function () {
  if (!window.confirm('Mark flags as sent to print? This will NOT email Prestige - use it only if you already sent the files yourself.')) return;
  setReviewPanelStatus('flags', '');
  try {
    await adminMarkDesignSentToPrint(pid, 'flags', null, 'Sent to Prestige manually (outside the app)');
    _flagCfg = await loadFlagConfig(pid);
    renderToolCardStatus(DESIGN_TYPES.find(t => t.productType === 'flags'));
    setReviewPanelStatus('flags', 'Marked as sent to print.');
  } catch (err) {
    console.error('Failed to mark sent manually', err);
    setReviewPanelStatus('flags', 'Could not update status — please try again.');
  }
};

// For flags, this actually builds the print PDFs and emails them to
// Prestige Flag (same pipeline as flags/gallery.js's "Send to Prestige
// Flag") before marking the design sent to print - see ./flags/print-export.js.
// Hole signs go through a separate, non-automated process, so this just
// records the status transition for them, as it always has. Runs directly
// off the button click - the prominent status block above already makes
// what's about to happen ("Approved" → sending → "Sent to print") clear
// enough that a separate explain-and-confirm step would be redundant.
window.confirmMarkSentToPrint = async function (productType) {
  const status = cfgFor(productType)?.status || 'draft';
  const ok = productType === 'flags'
    ? await confirmPrestigeSend()
    : window.confirm('Mark this design as sent to print?');
  if (!ok) return;
  setReviewPanelStatus(productType, '');
  let prestigeSent = false;
  try {
    if (productType === 'flags') {
      setStatusValue(productType, status, 'Preparing print files…');
      await loadAllFlags(FLAGS);
      await hydrateFlagStateForProject(pid);
      const designHash = await currentFlagDesignHash(pid);
      const { zipBlob, summaryPdf } = await buildFlagsPrintZip(msg => setStatusValue(productType, status, msg));
      setStatusValue(productType, status, 'Sending to Prestige…');
      await sendPrestigeOrder(pid, _project?.name || 'Flag Order', zipBlob, { designHash, summaryPdf, note: ok.note });
      prestigeSent = true;
    } else {
      setStatusValue(productType, status, 'Sending to print…');
    }
    await adminMarkDesignSentToPrint(pid, productType);
    if (productType === 'flags') _flagCfg = await loadFlagConfig(pid);
    else _holeCfg = await loadHoleSignConfig(pid);
    renderToolCardStatus(DESIGN_TYPES.find(t => t.productType === productType));
    setReviewPanelStatus(productType, productType === 'flags' ? 'Sent to Prestige Flag.' : '');
  } catch (err) {
    console.error('Failed to send to print', err);
    setStatusValue(productType, status);
    // The Prestige email can succeed even if the status-update RPC that
    // follows it then fails (network blip, RLS hiccup) - the "Send to
    // print"/"Resend to print" button is still what re-triggers this whole
    // function, so a plain "please try again" here would invite staff to
    // re-click and email Prestige a second time for the same order. Callers
    // can still explicitly resend (that's what "Resend to print" is for
    // once status is sent_to_print) - this message just stops a *failed*
    // attempt from being mistaken for one that needs a plain retry.
    if (prestigeSent) {
      setReviewPanelStatus(productType, 'Sent to Prestige Flag, but updating the status failed — refresh and check before sending again to avoid a duplicate order email.');
    } else {
      setReviewPanelStatus(productType, 'Could not send to print — please try again.');
    }
  }
};
