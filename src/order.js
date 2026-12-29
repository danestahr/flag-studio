import './order.css';
import './icons.js';
import { COLORS, FLAGS } from './data.js';

// Print layouts are hidden sibling entries of a flag (`layoutOf`); only the base flags are pickable.
const LISTED_FLAGS = FLAGS.filter(f => !f.layoutOf);
import { createProject, saveOrderIntake, sendOrderStarted, loadOrderIntakeForResume, uploadLogo, uploadFlagPreview, sendOrderConfirmation, sendOrderNotification, syncEventInfo, getSession, getMyProfile } from './supabase.js';
import { loadAllFlags } from './svgLoader.js';
import { applyColors, showGsTagVariant, resolveColors } from './render.js';
import { isDisplayableImage, fileTypeLabel } from './media-utils.js';
import { extractDominantColors } from './color-extract.js';
import { scrollToFirstError } from './dom-utils.js';
import { calcApprovalDeadline, calcEffectiveDeadline, subtractBusinessDays, previousFriday, leadExtraFor, earliestDeliveryDate, renderDeliveryAssessment, deliveryAckText, assessAcks, renderRushAck, renderLateAck, attachAckListeners, RUSH_FEE, savedDeadlineFor } from './intake-shared.js';

const SKIP_VALIDATION = false;

// Border color has its own toggle (match secondary/primary vs. an independent
// color) built and working, but it's hidden from customers for now — flip
// back to true to bring it back. While off, the border always resolves to
// the secondary color (see renderZoneColorSection and loadDraft).
const SHOW_BORDER_COLOR_TOGGLE = false;

// ── US States ──────────────────────────────────────────────
const US_STATES = [
  {code:'AL',name:'Alabama'},{code:'AK',name:'Alaska'},{code:'AZ',name:'Arizona'},
  {code:'AR',name:'Arkansas'},{code:'CA',name:'California'},{code:'CO',name:'Colorado'},
  {code:'CT',name:'Connecticut'},{code:'DE',name:'Delaware'},{code:'FL',name:'Florida'},
  {code:'GA',name:'Georgia'},{code:'HI',name:'Hawaii'},{code:'ID',name:'Idaho'},
  {code:'IL',name:'Illinois'},{code:'IN',name:'Indiana'},{code:'IA',name:'Iowa'},
  {code:'KS',name:'Kansas'},{code:'KY',name:'Kentucky'},{code:'LA',name:'Louisiana'},
  {code:'ME',name:'Maine'},{code:'MD',name:'Maryland'},{code:'MA',name:'Massachusetts'},
  {code:'MI',name:'Michigan'},{code:'MN',name:'Minnesota'},{code:'MS',name:'Mississippi'},
  {code:'MO',name:'Missouri'},{code:'MT',name:'Montana'},{code:'NE',name:'Nebraska'},
  {code:'NV',name:'Nevada'},{code:'NH',name:'New Hampshire'},{code:'NJ',name:'New Jersey'},
  {code:'NM',name:'New Mexico'},{code:'NY',name:'New York'},{code:'NC',name:'North Carolina'},
  {code:'ND',name:'North Dakota'},{code:'OH',name:'Ohio'},{code:'OK',name:'Oklahoma'},
  {code:'OR',name:'Oregon'},{code:'PA',name:'Pennsylvania'},{code:'RI',name:'Rhode Island'},
  {code:'SC',name:'South Carolina'},{code:'SD',name:'South Dakota'},{code:'TN',name:'Tennessee'},
  {code:'TX',name:'Texas'},{code:'UT',name:'Utah'},{code:'VT',name:'Vermont'},
  {code:'VA',name:'Virginia'},{code:'WA',name:'Washington'},{code:'WV',name:'West Virginia'},
  {code:'WI',name:'Wisconsin'},{code:'WY',name:'Wyoming'},{code:'DC',name:'Washington, D.C.'},
];

const CA_PROVINCES = [
  {code:'AB',name:'Alberta'},{code:'BC',name:'British Columbia'},{code:'MB',name:'Manitoba'},
  {code:'NB',name:'New Brunswick'},{code:'NL',name:'Newfoundland and Labrador'},
  {code:'NS',name:'Nova Scotia'},{code:'NT',name:'Northwest Territories'},
  {code:'NU',name:'Nunavut'},{code:'ON',name:'Ontario'},{code:'PE',name:'Prince Edward Island'},
  {code:'QC',name:'Quebec'},{code:'SK',name:'Saskatchewan'},{code:'YT',name:'Yukon'},
];

// ── State ──────────────────────────────────────────────────
const O = {
  // Beta notice shown before everything else — see renderBetaScreen(). Cleared
  // once acknowledged; a restored draft skips it (see loadDraft).
  betaStep: true,
  ackBeta: false,
  betaError: '',
  // Sync-from-GolfStatus pre-step, shown before Step 1 — see renderSyncScreen().
  // Skipping (or a successful/failed sync) sets this false and never shows it again.
  syncStep: true,
  syncUrl: '', syncing: false, syncError: '',
  syncedDominantColors: [],    // up to 4 hex candidates extracted from the synced logo, most-frequent first
  syncedColorApplied: false,   // guards against re-applying once the customer has picked a style
  step: 1,
  resumeNotice: '',
  // True when this visit picked up a saved order (local draft or resume link) —
  // shows the "Start new order" bar (see startNewOrder).
  restored: false,
  restartError: '',
  // Step 1
  eventName: '',courseName: '', eventDate: '',
  // Step 2
  contactName: '', contactEmail: '',
  shipTo: null, // null = follow contactName; '' = explicitly cleared
  attn: null,   // null = default to contactName; '' = explicitly cleared
  country: 'US',
  addressLine1: '', addressLine2: '',
  city: '', stateProvince: '', postalCode: '',
  // 'course' = ship to the round 1 facility address from the event sync
  // (courseAddress); 'other' = customer-entered. Falls to 'other' when there
  // is no synced address. The address fields above always hold the effective
  // shipping address, so validation/submit don't care which mode is active.
  shipMode: 'other',
  courseAddress: null,
  // Step 3
  flagStyle: '',
  flagStyleOpen: false,
  colorPickerOpen: {},    // { [zoneId]: bool } — a zone with a color already
                          // picked collapses into a tile; this reopens it
  // { [zoneId]: { hex, name } | null } — same shape as the template design
  // page's zone color map. A zone key absent from this object (border)
  // means "match" mode. Defaults to White/Black before any sync; a synced
  // logo overwrites zone-secondary with its top extracted color (see
  // applySyncedInfo) — primary stays White either way.
  flagColors: {
    'zone-primary': { hex: '#FFFFFF', name: 'White' },
    'zone-secondary': { hex: '#111110', name: 'Black' },
  },
  gsTag: true,
  gsTagMode: 'auto',      // 'auto' | 'dark' | 'light' — same as the design page
  flagSetup: 'same',
  flagQty: 0,             // no default — customer must pick a quantity on purpose
  flagQtyCustom: false,
  // 'new' = describe a fresh design; 'repeat' = reuse a past event's design,
  // so the notes fields below hold only "what needs to change".
  designSource: 'new',
  repeatEventName: '',
  designNotes: '',
  // Only shown/required when flagSetup === 'different' — a single shared
  // designNotes can't describe two distinct designs (see renderStep3/validate).
  frontDesignNotes: '',
  backDesignNotes: '',
  // Step 4
  logoFiles: [],   // { file, previewUrl, logoRecord } — logoRecord is null until
                   // this specific file has been successfully uploaded via
                   // uploadLogo(); used to make retrying orderSubmit() idempotent.
  // Step 5
  ackDeadline: false,
  // Rush-fee and late / after-event acknowledgments (see assessAcks); each is only required when it applies.
  ackRush: false,
  ackLate: false,
  // The event's own date when the event sync supplied it (eventDate is the delivery date). Lets the
  // review step tell when the delivery date is late for, or after, the event.
  syncedEventDate: '',
  // Submit state
  submitting: false,
  submitted: false,
  // Set if sendOrderConfirmation fails after a successful submit — the order
  // itself is already saved at that point, so this only controls whether
  // renderConfirmation() shows a "didn't get the email" note; it must never
  // be swallowed silently (see the .catch() below).
  confirmationEmailFailed: false,
  projectId: null,
  // { event_date, country, approval_deadline } from a resumed order's intake row (see savedDeadlineFor).
  savedDeadline: null,
  // An edit not yet confirmed saved to the server. Kept in the draft so it survives a reload.
  unsavedEdits: false,
  returnToReview: false,
  errors: {},
};

// ── Draft persistence ────────────────────────────────────────
// This form is anonymous (the project is created when Step 2 is completed, see
// persistIntake) and can run long —
// autosave the plain-data fields to localStorage on every render so a refresh
// or accidental tab close doesn't lose progress. Deliberately excludes
// O.logoFiles (File objects aren't JSON-serializable and are too large for
// localStorage anyway) — those are persisted separately via IndexedDB, see
// "Logo file persistence" below. Also excludes transient/submission state
// (syncing, submitting, errors) so a resumed draft always starts
// from a clean Step render rather than replaying an in-flight sync or submit
// attempt.
const DRAFT_KEY = 'flagstudio.orderDraft.v1';
const DRAFT_FIELDS = [
  'step', 'syncUrl', 'eventName', 'courseName', 'eventDate',
  'contactName', 'contactEmail', 'shipTo', 'attn', 'country',
  'addressLine1', 'addressLine2', 'city', 'stateProvince', 'postalCode',
  'shipMode', 'courseAddress',
  'flagStyle', 'flagColors', 'gsTag', 'gsTagMode', 'flagSetup', 'flagQty', 'flagQtyCustom', 'designSource', 'repeatEventName', 'designNotes',
  'frontDesignNotes', 'backDesignNotes',
  'ackDeadline', 'ackRush', 'ackLate', 'syncedEventDate', 'ackBeta',
  // Persisted so a refresh after Step 2 keeps updating the same project
  // instead of creating a duplicate (and re-sending the "order started" email).
  'projectId', 'startedNotified',
  'savedDeadline', 'unsavedEdits',
  'syncedDominantColors', 'syncedColorApplied',
];

// A blank form's values, taken before any draft is loaded (see resumeOrder).
const BLANK_DRAFT = JSON.stringify(Object.fromEntries(DRAFT_FIELDS.map(k => [k, O[k]])));
const currentSavedDeadline = () => savedDeadlineFor(O.savedDeadline, O.eventDate, O.country);

// Set while the browser's saved order is being discarded, so nothing (the pagehide
// handler in particular) writes it back on the way out.
let discardingDraft = false;

function saveDraft() {
  if (discardingDraft) return;
  try {
    const data = {};
    DRAFT_FIELDS.forEach(k => { data[k] = O[k]; });
    localStorage.setItem(DRAFT_KEY, JSON.stringify(data));
  } catch (err) { console.warn('Could not save order draft', err); }
}

function loadDraft() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    DRAFT_FIELDS.forEach(k => { if (k in data) O[k] = data[k]; });
    // A restored draft has already been through (or skipped) the sync
    // pre-step — never show it again once there's progress to resume.
    O.syncStep = false;
    // Only skip the beta notice if this draft already acknowledged it (drafts
    // saved before the notice existed don't have the flag, so they see it once).
    O.betaStep = !O.ackBeta;
    // Border color toggle is hidden right now (see SHOW_BORDER_COLOR_TOGGLE)
    // — drop any independent border color a draft saved before it was
    // hidden, so border always resolves back to matching the secondary color.
    if (!SHOW_BORDER_COLOR_TOGGLE) delete O.flagColors['zone-border'];
  } catch (err) { console.warn('Could not load order draft', err); }
}

function clearDraft() {
  try { localStorage.removeItem(DRAFT_KEY); } catch { /* nothing to clean up */ }
}

// ── Logo file persistence (IndexedDB) ─────────────────────────
// File objects can't live in localStorage (not JSON-serializable, and even
// base64-encoded would blow the quota for anything but a tiny logo) —
// IndexedDB stores Blobs natively and has a far larger quota, so a refresh
// restores the actual uploaded files instead of just leaving the customer to
// re-add them. The whole O.logoFiles array is stored under one fixed key so
// it's always swapped in/out atomically, tagged with the project it belongs to
// so one order's logos never show up on another.
const LOGO_DB_NAME = 'flagstudio-order-drafts';
const LOGO_STORE = 'logoFiles';
const LOGO_DRAFT_KEY = 'draft';

function openLogoDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { reject(new Error('IndexedDB unavailable')); return; }
    const req = indexedDB.open(LOGO_DB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(LOGO_STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function saveLogoFilesToDb() {
  try {
    const db = await openLogoDb();
    const records = O.logoFiles.map(lf => ({ name: lf.file.name, type: lf.file.type, blob: lf.file }));
    const tx = db.transaction(LOGO_STORE, 'readwrite');
    tx.objectStore(LOGO_STORE).put({ projectId: O.projectId, files: records }, LOGO_DRAFT_KEY);
    await txDone(tx);
    db.close();
  } catch (err) { console.warn('Could not save logo files draft', err); }
}

// switchedProject: a resume link just replaced this browser's draft with a different order.
async function loadLogoFilesFromDb(switchedProject) {
  try {
    const db = await openLogoDb();
    const tx = db.transaction(LOGO_STORE, 'readonly');
    const getReq = tx.objectStore(LOGO_STORE).get(LOGO_DRAFT_KEY);
    const stored = await new Promise((resolve, reject) => {
      getReq.onsuccess = () => resolve(getReq.result);
      getReq.onerror = () => reject(getReq.error);
    });
    db.close();
    // Drafts saved before logos were tagged are a bare array, with no owner recorded.
    const owner = Array.isArray(stored) ? null : stored?.projectId;
    if (owner ? owner !== O.projectId : switchedProject) return;
    const records = Array.isArray(stored) ? stored : stored?.files;
    if (!records || !records.length) return;
    records.forEach(r => {
      const file = new File([r.blob], r.name, { type: r.type });
      const entry = { file, previewUrl: isDisplayableImage(file.name) ? URL.createObjectURL(file) : null, logoRecord: null };
      O.logoFiles.push(entry);
      if (!entry.previewUrl) resolvePdfPreview(entry);
    });
  } catch (err) { console.warn('Could not load logo files draft', err); }
}

async function clearLogoFilesDb() {
  try {
    const db = await openLogoDb();
    const tx = db.transaction(LOGO_STORE, 'readwrite');
    tx.objectStore(LOGO_STORE).delete(LOGO_DRAFT_KEY);
    await txDone(tx);
    db.close();
  } catch (err) { console.warn('Could not clear logo files draft', err); }
}

// ── Helpers ────────────────────────────────────────────────
function formatDate(isoDate) {
  if (!isoDate) return '';
  const [year, month, day] = isoDate.split('-').map(Number);
  const months = ['January','February','March','April','May','June',
    'July','August','September','October','November','December'];
  return months[month - 1] + ' ' + day + ', ' + year;
}

function req() {
  return '<span class="required-mark">*</span>';
}

function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Validation ─────────────────────────────────────────────
function validate(step) {
  if (SKIP_VALIDATION) return {};
  const errors = {};
  if (step === 1) {
    if (!O.eventName.trim()) errors.eventName = 'Event name is required.';
    if (!O.courseName.trim()) errors.courseName = 'Course name is required.';
  }
  if (step === 2) {
    if (!O.contactName.trim()) errors.contactName = 'Full name is required.';
    if (!O.contactEmail.trim()) errors.contactEmail = 'Email is required.';
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(O.contactEmail)) errors.contactEmail = 'Enter a valid email address.';
    if (!(O.shipTo !== null ? O.shipTo : O.contactName).trim()) errors.shipTo = 'Full name is required.';
    if (!O.addressLine1.trim()) errors.addressLine1 = 'Address is required.';
    if (!O.city.trim()) errors.city = 'City is required.';
    if (!O.stateProvince) errors.stateProvince = (O.country === 'CA' ? 'Province' : 'State') + ' is required.';
    if (!O.postalCode.trim()) errors.postalCode = (O.country === 'CA' ? 'Postal code' : 'ZIP code') + ' is required.';
    // The delivery date is stored as event_date: everything downstream treats it as the date the
    // flags are needed by. Its deadline depends on the shipping country, so it's validated here.
    if (!O.eventDate) errors.eventDate = 'Delivery date is required.';
    else {
      const dl = calcEffectiveDeadline(O.eventDate, new Date(), leadExtraFor(O.country), currentSavedDeadline());
      if (dl?.expired) errors.eventDate = `This delivery date can't be met. Artwork approval would have been due ${dl.display}, even as a rush. Please choose a later date or contact us to discuss options.`;
    }
  }
  if (step === 3) {
    const repeat = O.designSource === 'repeat';
    if (!repeat && !O.flagStyle) errors.flagStyle = 'Please select a flag style.';
    if (O.flagQtyCustom) {
      if (!O.flagQty || O.flagQty < 10) errors.flagQty = 'Custom quantity must be at least 10.';
    } else if (!O.flagQty) {
      errors.flagQty = 'Please select a quantity.';
    }
    if (repeat && !O.repeatEventName.trim()) errors.repeatEventName = 'Please tell us which event this design was used for.';
    if (!repeat && O.flagSetup === 'different') {
      if (!O.frontDesignNotes.trim()) errors.frontDesignNotes = 'Front design notes are required.';
      if (!O.backDesignNotes.trim()) errors.backDesignNotes = 'Back design notes are required.';
    } else if (!O.designNotes.trim()) {
      errors.designNotes = repeat ? 'Please describe the changes needed (or enter "No changes").' : 'Flag design is required.';
    }
  }
  if (step === 5) {
    if (!O.ackDeadline) errors.ackDeadline = 'Please acknowledge the deadline policy.';
    const acks = assessAcks(O, new Date());
    if (acks.rush && !O.ackRush) errors.ackRush = `Please accept the ${RUSH_FEE} rush fee to submit your order.`;
    if (acks.late && !O.ackLate) errors.ackLate = 'Please acknowledge the delivery date.';
  }
  return errors;
}

// ── Render ─────────────────────────────────────────────────
// Title/description for each numbered step's order-title/order-sub — rendered
// above the order-card (not inside it) so every step's header lines up the
// same way as the sync pre-step's.
const STEP_HEADERS = {
  1: { title: 'Event Details', sub: "We'll use this to name your project and schedule your proof." },
  2: { title: 'Contact & Shipping', sub: "We'll use this to know where to ship your flags and when you need them." },
  3: { title: 'Flag & Colors', sub: "We'll use this to understand your vision for the flags." },
  4: { title: 'Logo Upload', sub: "We'll use your logos to bring the design to life." },
  5: { title: 'Review & Submit', sub: "We'll use this to lock in your order — double-check everything below before you submit." },
};

function renderStepHeader(title, sub, actionHtml = '') {
  return `<div class="order-header-row">
    <div class="order-header-text">
      <div class="order-title">${esc(title)}</div>
      <div class="order-sub">${esc(sub)}</div>
    </div>
    ${actionHtml}
  </div>`;
}

// Lets the customer jump back to the sync pre-step from Step 1 to pull fresh
// event details (e.g. the course website changed after their first sync).
// O.syncUrl is left as-is from the last sync, so the URL field comes back
// pre-filled instead of empty.
function renderResyncButton() {
  return `<button type="button" class="btn icon" onclick="window.resyncEvent()" title="Re-sync from GolfStatus" aria-label="Re-sync from GolfStatus"><i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i></button>`;
}

function renderProgressDots() {
  const stepNums = [1, 2, 3, 4, 5];
  return stepNums.map((n) => {
    const label = STEP_HEADERS[n].title;
    const done = !O.betaStep && !O.syncStep && n < O.step;
    // The sync pre-step is part of step 1 (Event Details), so highlight it there.
    const active = !O.betaStep && n === (O.syncStep ? 1 : O.step);
    const cls = done ? 'op-step done' : active ? 'op-step active' : 'op-step';
    const lineCls = done ? 'op-line done' : 'op-line';
    const dot = done ? '<i class="fa-solid fa-check" aria-hidden="true"></i>' : String(n);
    const line = n < stepNums.length ? `<div class="${lineCls}"></div>` : '';
    const click = done ? ` onclick="window.editStep(${n})" style="cursor:pointer"` : '';
    return `<div class="${cls}"${click}><div class="op-dot">${dot}</div><div class="op-label">${label}</div></div>${line}`;
  }).join('');
}

// Sits under the stepper: which saved order this is, and any failure to leave it.
function renderRestoredNote() {
  const name = O.eventName.trim();
  const note = O.restored && name
    ? `<div class="order-project">${esc(name)}</div>`
    : '';
  const error = O.restartError ? `<div class="submit-error-banner">${esc(O.restartError)}</div>` : '';
  return note + error;
}

function render() {
  renderInner();
  // Shown above whichever screen is up when a ?resume= link didn't resolve
  // (see resumeOrder) — cleared once the customer is past Step 1.
  const app = document.getElementById('orderApp');
  if (app && O.resumeNotice && !O.submitted) {
    app.insertAdjacentHTML('afterbegin', `<div class="order-wrap"><div class="submit-error-banner">${esc(O.resumeNotice)}</div></div>`);
  }
  if (app && !O.submitted) app.querySelector('.order-progress')?.insertAdjacentHTML('afterend', renderRestoredNote());
  const newBtn = document.getElementById('newProjectBtn');
  if (newBtn) newBtn.disabled = O.submitting;
}

function renderInner() {
  const app = document.getElementById('orderApp');
  if (!app) return;

  if (O.betaStep) {
    app.innerHTML = `
      <div class="order-wrap">
        <div class="order-progress">${renderProgressDots()}</div>
        ${renderStepHeader("Let's Get Started", "A quick heads-up about the GolfStatus Design Studio.")}
        ${renderBetaScreen()}
      </div>`;
    return;
  }

  if (O.syncStep) {
    app.innerHTML = `
      <div class="order-wrap">
        <div class="order-progress">${renderProgressDots()}</div>
        ${!O.syncing ? renderStepHeader('Event Details', 'Jump start your designs by syncing your event website') : ''}
        ${renderSyncScreen()}
        ${!O.syncing ? `<p class="sync-skip-link"><a href="#" id="skipSyncLink">Fill Out Form Manually</a></p>` : ''}
      </div>`;
    attachSyncListeners();
    return;
  }

  if (O.submitted) {
    app.innerHTML = renderConfirmation();
    const resetBtn = document.getElementById('devResetBtn');
    if (resetBtn) resetBtn.style.display = 'none';
    return;
  }

  const progressDots = renderProgressDots();
  const header = { ...STEP_HEADERS[O.step] };
  if (O.step === 4 && O.designSource === 'repeat') header.sub = "Upload last year's flag design and any updated logos you'd like to use.";

  let stepHtml = '';
  if (O.step === 1) stepHtml = renderStep1();
  else if (O.step === 2) stepHtml = renderStep2();
  else if (O.step === 3) stepHtml = renderStep3();
  else if (O.step === 4) stepHtml = renderStep4();
  else if (O.step === 5) stepHtml = renderStep5();

  app.innerHTML = `
    <div class="order-wrap">
      <div class="order-progress">${progressDots}</div>
      ${renderStepHeader(header.title, header.sub, O.step === 1 ? renderResyncButton() : '')}
      <div class="order-card">
        ${stepHtml}
        ${renderNav()}
      </div>
    </div>`;

  attachListeners();
  saveDraft();
}

function renderNav() {
  let nextBtn;
  if (O.step === 5) {
    nextBtn = O.submitting
      ? `<button class="btn primary" disabled style="flex:1;justify-content:center">Submitting…</button>`
      : `<button class="btn primary" onclick="window.orderSubmit()" style="flex:1;justify-content:center">Submit Order</button>`;
  } else if (O.returnToReview) {
    nextBtn = `<button class="btn primary" onclick="window.orderNext()" style="flex:1;justify-content:center">Save</button>`;
  } else {
    nextBtn = `<button class="btn primary" onclick="window.orderNext()">Continue <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></button>`;
  }
  return `<div class="order-nav">
    ${O.step > 1 ? `<button class="btn" onclick="window.orderBack()"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i> Back</button>` : ''}
    ${nextBtn}
  </div>`;
}

// ── Beta notice ──────────────────────────────────────────────
// First screen of the flow. Uses the same .ack-item checkbox as Step 5; the
// acknowledgement is saved with the order draft, and the draft is cleared on
// submit, so every new order sees this screen once.
function renderBetaScreen() {
  const cls = 'ack-item' + (O.ackBeta ? ' checked' : '') + (O.betaError ? ' error' : '');
  const checkCls = 'ack-check' + (O.ackBeta ? ' checked' : '');
  return `
    <div class="order-card">
      <div class="beta-info">
        <p><strong>Design Studio is in beta.</strong> That means the tool is live and fully usable, but we're still actively building and improving it. While you use it, you may run into:</p>
        <ul>
          <li><strong>Bugs or visual glitches:</strong> something may not look or behave quite right, such as a preview that doesn't match what you picked.</li>
          <li><strong>Slowness:</strong> previews, uploads, and exports can lag, especially with many logos or large files.</li>
          <li><strong>Error messages:</strong> occasionally an action may fail. Refreshing the page and trying again usually fixes it.</li>
          <li><strong>Changes along the way:</strong> features and layouts may shift as we make updates.</li>
        </ul>
        <p>Our team reviews every design before it goes to print. If anything looks off, or you get stuck, email us at <a href="mailto:design@gsds.space">design@gsds.space</a> and we'll sort it out.</p>
      </div>
      <div class="${cls}" id="f-ackBeta" onclick="window.toggleAck('beta')">
        <div class="${checkCls}"></div>
        <div class="ack-text">I understand that Design Studio is a beta product. I may encounter bugs, slowness, or errors, and it is being updated on an ongoing basis.</div>
      </div>
      ${O.betaError ? `<div class="form-error">${esc(O.betaError)}</div>` : ''}
      <div class="order-nav">
        <button type="button" class="btn primary" onclick="window.betaContinue()" style="flex:1;justify-content:center">Continue</button>
      </div>
    </div>`;
}

window.betaContinue = function () {
  if (!O.ackBeta) { O.betaError = 'Please acknowledge to continue.'; render(); return; }
  O.betaError = '';
  O.betaStep = false;
  render();
  window.scrollTo(0, 0);
};

// ── Sync from GolfStatus ─────────────────────────────────────
// Shown once, before Step 1. Anonymous like the rest of this flow — no
// project exists yet, so nothing is persisted here. The synced logo is NOT
// staged into O.logoFiles — it's usually too low-res for print, and putting
// it in the same upload grid as a manual drop would make it look like an
// accepted, print-ready file. Only its dominant-color suggestion is applied
// to the color pickers right away (see applySyncedInfo) since Step 3 now
// shows colors before the flag style picker — there's no later "style
// picked" moment to hang it off of. The customer still has to drop in a
// real logo file at Step 4 (see addLogoFiles).
function renderSyncScreen() {
  if (O.syncing) {
    return `
      <div class="order-card" style="text-align:center">
        <div class="order-title">Sync Event</div>
        <div class="sync-spinner" aria-hidden="true"></div>
        <p class="sync-step-note" style="text-align:center">Pulling your event name, date, course, and logo from GolfStatus — this only takes a moment.</p>
      </div>`;
  }
  return `
    <div class="order-card">
      <div class="form-field">
        <label class="form-label" for="f-syncUrl">GolfStatus Event URL${req()}</label>
        <input class="form-input" id="f-syncUrl" type="url" value="${esc(O.syncUrl)}" placeholder="https://events.golfstatus.com/..." autocomplete="off">
        ${O.syncError ? `<div class="form-error">${esc(O.syncError)}</div>` : ''}
      </div>
      <button type="button" class="btn primary" id="syncBtn" style="width:100%;justify-content:center">Continue</button>
    </div>`;
}

function attachSyncListeners() {
  const input = document.getElementById('f-syncUrl');
  if (input) {
    input.addEventListener('input', e => { O.syncUrl = e.target.value; });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); handleSync(); } });
  }
  const syncBtn = document.getElementById('syncBtn');
  if (syncBtn) syncBtn.addEventListener('click', handleSync);
  const skipLink = document.getElementById('skipSyncLink');
  if (skipLink) skipLink.addEventListener('click', e => { e.preventDefault(); O.syncStep = false; render(); });
}

async function handleSync() {
  if (!O.syncUrl.trim()) { O.syncError = 'Paste your GolfStatus event URL first.'; render(); return; }
  O.syncError = '';
  O.syncing = true;
  render();
  try {
    const result = await syncEventInfo(O.syncUrl.trim());
    await applySyncedInfo(result);
    O.syncStep = false;
    // A successful sync already fills in Step 1 (event name/date), so skip
    // straight to Step 2 — unless the sync left a required field blank, in
    // which case stay on Step 1 so the customer can fill in the gap.
    const step1Errors = validate(1);
    if (Object.keys(step1Errors).length) {
      O.errors = step1Errors;
      O.step = 1;
    } else {
      O.step = 2;
    }
    render();
  } catch (err) {
    console.error('Event sync failed', err);
    O.syncing = false;
    O.syncError = err.message || "We couldn't sync that event. Check the URL and try again.";
    render();
  }
}

// Populates Step 1 fields from the sync result. The round 1 facility address
// is offered on Step 2 as the default "Ship to golf course" option; since the
// course address isn't always where flags should go, the customer can switch
// to "Ship to a different address" and enter one by hand.
async function applySyncedInfo(result) {
  O.eventName = result.eventName || '';
  O.courseName = result.courseName || '';
  // The synced date is the event itself; the delivery date defaults to two business days before it
  // (the same rule Prestige uses to set the in-hand date, which is then taken from this date again).
  // It is plugged in even if that date can't be fulfilled: the delivery group then offers new ones.
  O.eventDate = result.eventDate ? subtractBusinessDays(result.eventDate, 2) : '';
  O.syncedEventDate = result.eventDate || '';
  resetAcks();

  if (result.courseAddressLine1 && result.courseCity) {
    O.courseAddress = {
      addressLine1: result.courseAddressLine1,
      addressLine2: result.courseAddressLine2 || '',
      city: result.courseCity,
      stateProvince: result.courseState || '',
      postalCode: result.coursePostalCode || '',
      country: result.courseCountry === 'CA' ? 'CA' : 'US',
    };
    O.shipMode = 'course';
    applyCourseAddress();
  } else {
    O.courseAddress = null;
    O.shipMode = 'other';
  }

  // Never throws — a failed color step shouldn't block the rest of the
  // synced info the customer already got.
  //
  // Deliberately does NOT stage the synced logo into O.logoFiles (the Step 4
  // upload section): the event site's logo is typically far too low-res for
  // print, and dropping it into the same grid as a real upload would make it
  // look like an already-accepted, print-ready file. We still extract colors
  // from it for the picker suggestion below — that doesn't imply print use.
  if (result.logoBase64) {
    try {
      const contentType = result.logoContentType || 'image/png';
      const dataUrl = `data:${contentType};base64,${result.logoBase64}`;
      O.syncedDominantColors = await extractDominantColors(dataUrl, 4).catch(() => []);
      // Default primary/secondary to the same white + top-logo-color pair the
      // old flag-style-triggered version used, just applied immediately since
      // Step 3 shows colors before a style is picked now. Guarded the same
      // way — once, so it never stomps a color the customer changes by hand.
      if (O.syncedDominantColors.length && !O.syncedColorApplied) {
        O.flagColors['zone-primary'] = { hex: '#FFFFFF', name: 'White' };
        O.flagColors['zone-secondary'] = { hex: O.syncedDominantColors[0], name: 'Logo color' };
        O.syncedColorApplied = true;
      }
    } catch (err) {
      console.error('Failed to attach synced logo', err);
    }
  }
}

function applyCourseAddress() {
  const a = O.courseAddress;
  if (!a) return;
  O.country = a.country;
  O.addressLine1 = a.addressLine1;
  O.addressLine2 = a.addressLine2;
  O.city = a.city;
  O.stateProvince = a.stateProvince;
  O.postalCode = a.postalCode;
}

function renderStep1() {
  const e = O.errors;
  return `
    <div class="form-field">
      <label class="form-label" for="f-eventName">Event Name${req()}</label>
      <input class="form-input" id="f-eventName" type="text" value="${esc(O.eventName)}" placeholder="e.g. Augusta Club Championship 2026" autocomplete="off">
      ${e.eventName ? `<div class="form-error">${esc(e.eventName)}</div>` : ''}
    </div>
     <div class="form-field">
      <label class="form-label" for="f-courseName">Course Name${req()}</label>
      <input class="form-input" id="f-courseName" type="text" value="${esc(O.courseName)}" placeholder="e.g. Augusta National Golf Club" autocomplete="off">
      ${e.courseName ? `<div class="form-error">${esc(e.courseName)}</div>` : ''}
    </div>
    `;
}

function renderStep2() {
  const e = O.errors;
  const regions = O.country === 'CA' ? CA_PROVINCES : US_STATES;
  const stateLabel = O.country === 'CA' ? 'Province' : 'State';
  const postalLabel = O.country === 'CA' ? 'Postal Code' : 'ZIP Code';
  const postalPlaceholder = O.country === 'CA' ? 'A1A 1A1' : '12345';
  return `
    <div class="order-group">
    <div class="form-section-label">Contact</div>
    <div class="form-hint">This person will review and approve the flags.</div>
    <div class="order-section">
    <div class="form-field">
      <label class="form-label" for="f-contactName">Full Name${req()}</label>
      <input class="form-input" id="f-contactName" type="text" value="${esc(O.contactName)}" autocomplete="name">
      ${e.contactName ? `<div class="form-error">${esc(e.contactName)}</div>` : ''}
    </div>
    <div class="form-field">
      <label class="form-label" for="f-contactEmail">Email Address${req()}</label>
      <input class="form-input" id="f-contactEmail" type="email" value="${esc(O.contactEmail)}" autocomplete="email">
      ${e.contactEmail ? `<div class="form-error">${esc(e.contactEmail)}</div>` : ''}
    </div>
    </div>
    </div>
    <div class="order-group">
    <div class="form-section-label">Shipping</div>
    <div class="order-section">
    ${O.courseAddress ? `
    <div class="form-field">
      <div class="country-toggle">
        <button class="country-btn${O.shipMode === 'course' ? ' active' : ''}" onclick="window.selectShipMode('course')">Ship to golf course</button>
        <button class="country-btn${O.shipMode === 'other' ? ' active' : ''}" onclick="window.selectShipMode('other')">Ship to a different address</button>
      </div>
    </div>` : ''}
    <div class="form-field">
      <label class="form-label" for="f-shipTo">Full Name${req()}</label>
      <input class="form-input" id="f-shipTo" type="text" value="${esc(O.shipTo !== null ? O.shipTo : O.contactName)}" placeholder="Full Name" autocomplete="name">
      ${e.shipTo ? `<div class="form-error">${esc(e.shipTo)}</div>` : ''}
    </div>
    <div class="form-field">
      <label class="form-label" for="f-attn">ATTN <span style="font-weight:400;color:var(--gray-400)">(Optional)</span></label>
      <input class="form-input" id="f-attn" type="text" value="${esc(O.attn !== null ? O.attn : O.eventName)}" placeholder="Recipient name" autocomplete="off">
    </div>
    ${O.courseAddress && O.shipMode === 'course' ? `
    <div class="form-field">
      <label class="form-label">Shipping Address</label>
      <div style="line-height:1.5">
        ${esc(O.courseName)}<br>
        ${esc(O.addressLine1)}${O.addressLine2 ? '<br>' + esc(O.addressLine2) : ''}<br>
        ${esc([O.city, O.stateProvince, O.postalCode].filter(Boolean).join(', '))}
      </div>
    </div>
    ` : `
    <div class="form-field">
      <label class="form-label">Shipping Address</label>
      <div class="country-toggle">
        <button class="country-btn${O.country === 'US' ? ' active' : ''}" onclick="window.selectCountry('US')">🇺🇸 United States</button>
        <button class="country-btn${O.country === 'CA' ? ' active' : ''}" onclick="window.selectCountry('CA')">🇨🇦 Canada</button>
      </div>
    </div>
    <div class="form-field">
      <label class="form-label" for="f-addr1">Address Line 1${req()}</label>
      <input class="form-input" id="f-addr1" type="text" value="${esc(O.addressLine1)}" placeholder="Street address" autocomplete="address-line1">
      ${e.addressLine1 ? `<div class="form-error">${esc(e.addressLine1)}</div>` : ''}
    </div>
    <div class="form-field">
      <label class="form-label" for="f-addr2">Address Line 2 <span style="font-weight:400;color:var(--gray-400)">(Optional)</span></label>
      <input class="form-input" id="f-addr2" type="text" value="${esc(O.addressLine2)}" placeholder="Apt, suite, unit, etc." autocomplete="address-line2">
    </div>
    <div class="form-row">
      <div class="form-field">
        <label class="form-label" for="f-city">City${req()}</label>
        <input class="form-input" id="f-city" type="text" value="${esc(O.city)}" autocomplete="address-level2">
        ${e.city ? `<div class="form-error">${esc(e.city)}</div>` : ''}
      </div>
      <div class="form-field">
        <label class="form-label" for="f-state">${stateLabel}${req()}</label>
        <select class="form-input" id="f-state">
          <option value="">Select…</option>
          ${regions.map(r => `<option value="${r.code}"${O.stateProvince === r.code ? ' selected' : ''}>${esc(r.name)}</option>`).join('')}
        </select>
        ${e.stateProvince ? `<div class="form-error">${esc(e.stateProvince)}</div>` : ''}
      </div>
      <div class="form-field" style="max-width:80px;flex:0 0 80px">
        <label class="form-label" for="f-postal">${postalLabel}${req()}</label>
        <input class="form-input" id="f-postal" type="text" value="${esc(O.postalCode)}" placeholder="${postalPlaceholder}" autocomplete="postal-code">
        ${e.postalCode ? `<div class="form-error">${esc(e.postalCode)}</div>` : ''}
      </div>
    </div>
    `}
    </div>
    </div>
    <div class="order-group">
    <div class="form-section-label">Delivery</div>
    <div class="order-section">
    <div class="form-field">
      <label class="form-label" for="f-deliveryDate">Delivery Date${req()}</label>
      <input class="form-input" id="f-deliveryDate" type="date" value="${esc(O.eventDate)}" min="${esc(earliestDeliveryDate(new Date(), leadExtraFor(O.country)) || '')}">
      ${e.eventDate && !O.eventDate ? `<div class="form-error">${esc(e.eventDate)}</div>` : ''}
    </div>
    <div id="deliveryWeekendNote"></div>
    <div id="deliveryAssess">${renderDeliveryAssessment(O.eventDate, O.country, new Date(), null, true, !!(e.eventDate && O.eventDate), currentSavedDeadline())}</div>
    </div>
    </div>`;
}

function renderStep3() {
  const e = O.errors;
  const flag = FLAGS.find(f => f.id === O.flagStyle);
  const repeat = O.designSource === 'repeat';
  const repeatPlaceholder = 'Describe what needs to change from last time — dates, logos, sponsors, text, colors, etc.';
  const toggle = `
    <div class="form-field">
      <div class="setup-toggle">
        <button class="setup-btn${!repeat ? ' active' : ''}" onclick="window.selectDesignSource('new')">New Design</button>
        <button class="setup-btn${repeat ? ' active' : ''}" onclick="window.selectDesignSource('repeat')">Reuse Past Design</button>
      </div>
    </div>
  `;
  if (repeat) {
    // Reuse = deliberately light intake: no style, colors, or front/back
    // setup — the designer starts from the past design and adds colors.
    return `
${toggle}
    <div class="form-field">
      <label class="form-label" for="f-repeatEvent">Event Name${req()}</label>
      <input class="form-input" type="text" id="f-repeatEvent" value="${esc(O.repeatEventName)}" placeholder="e.g. 2025 Member-Guest Invitational">
      ${e.repeatEventName ? `<div class="form-error">${esc(e.repeatEventName)}</div>` : ''}
    </div>

    <div class="form-field">
      <label class="form-label">Quantity${req()}</label>
      <div class="qty-toggle">
        <div class="qty-num-group">
          ${[9, 18, 27, 36].map(n => `
            <button class="qty-btn${!O.flagQtyCustom && O.flagQty === n ? ' active' : ''}" onclick="window.selectQty(${n})">${n}</button>`).join('')}
        </div>
        <button class="qty-btn${O.flagQtyCustom ? ' active' : ''}" onclick="window.selectQtyCustom()">Custom</button>
      </div>
      ${O.flagQtyCustom ? `
        <div class="form-field qty-custom-field">
          <label class="form-label" for="f-qty">Custom Quantity${req()}</label>
          <input class="form-input" type="number" min="10" step="1" id="f-qty" value="${O.flagQty}" required
            placeholder="Minimum 10" oninput="window.setQtyValue(this.value)">
        </div>` : ''}
      ${e.flagQty ? `<div class="form-error">${esc(e.flagQty)}</div>` : ''}
    </div>

    <div class="form-field">
      <label class="form-label" for="f-notes">Changes needed${req()}</label>
      <textarea class="form-input" id="f-notes" placeholder="${esc(repeatPlaceholder)}">${esc(O.designNotes)}</textarea>
      ${e.designNotes ? `<div class="form-error">${esc(e.designNotes)}</div>` : ''}
    </div>`;
  }
  return `
${toggle}

    ${renderZoneColorSection(flag)}

    <div class="form-field">
      <label class="form-label">Flag${req()}</label>
      ${renderFlagStylePicker()}
      ${e.flagStyle ? `<div class="form-error">${esc(e.flagStyle)}</div>` : ''}
    </div>

    <div class="form-field">
      <label class="form-label">Quantity${req()}</label>
      <div class="qty-toggle">
        <div class="qty-num-group">
          ${[9, 18, 27, 36].map(n => `
            <button class="qty-btn${!O.flagQtyCustom && O.flagQty === n ? ' active' : ''}" onclick="window.selectQty(${n})">${n}</button>`).join('')}
        </div>
        <button class="qty-btn${O.flagQtyCustom ? ' active' : ''}" onclick="window.selectQtyCustom()">Custom</button>
      </div>
      ${O.flagQtyCustom ? `
        <div class="form-field qty-custom-field">
          <label class="form-label" for="f-qty">Custom Quantity${req()}</label>
          <input class="form-input" type="number" min="10" step="1" id="f-qty" value="${O.flagQty}" required
            placeholder="Minimum 10" oninput="window.setQtyValue(this.value)">
        </div>` : ''}
      ${e.flagQty ? `<div class="form-error">${esc(e.flagQty)}</div>` : ''}
    </div>

    <div class="form-field">
      <label class="form-label">Flag setup${req()}</label>
      <div class="setup-toggle">
        <button class="setup-btn${O.flagSetup === 'same' ? ' active' : ''}" onclick="window.selectSetup('same')">Same front &amp; back</button>
        <button class="setup-btn${O.flagSetup === 'different' ? ' active' : ''}" onclick="window.selectSetup('different')">Different front &amp; back</button>
      </div>
    </div>

    ${O.flagSetup === 'same' ? `
    <div class="form-field">
      <label class="form-label" for="f-notes">Flag Design${req()}</label>
      <textarea class="form-input" id="f-notes" placeholder="Describe the design of the flag, including any requests or references…">${esc(O.designNotes)}</textarea>
      ${e.designNotes ? `<div class="form-error">${esc(e.designNotes)}</div>` : ''}
    </div>` : `
    <div class="form-field">
      <label class="form-label" for="f-frontNotes">Flag Design - Front${req()}</label>
      <textarea class="form-input" id="f-frontNotes" placeholder="Describe the design of the front of the flag, including any requests or references…">${esc(O.frontDesignNotes)}</textarea>
      ${e.frontDesignNotes ? `<div class="form-error">${esc(e.frontDesignNotes)}</div>` : ''}
    </div>
    <div class="form-field">
      <label class="form-label" for="f-backNotes">Flag Design - Back${req()}</label>
      <textarea class="form-input" id="f-backNotes" placeholder="Describe the design of the back of the flag, including any requests or references…">${esc(O.backDesignNotes)}</textarea>
      ${e.backDesignNotes ? `<div class="form-error">${esc(e.backDesignNotes)}</div>` : ''}
    </div>`}`;
}

function renderStep4() {
  const e = O.errors;
  const previews = O.logoFiles.map((lf, i) => `
    <div class="logo-preview-item">
      ${lf.previewUrl
        ? `<img src="${lf.previewUrl}" alt="Logo ${i + 1}">`
        : `<div class="file-type-badge">${fileTypeLabel(lf.file.name)}</div>`}
      <button class="logo-preview-remove" onclick="window.removeLogoFile(${i})" title="Remove"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
    </div>`).join('');

  return `
    <div class="form-field">
      <label class="form-label">Logos</label>
      <div class="logo-dropzone" id="logoDropzone">
        <div class="logo-dropzone-icon"><i class="fa-solid fa-upload" aria-hidden="true"></i></div>
        <div class="logo-dropzone-text">Drop logos here or click to upload</div>
        <div class="logo-dropzone-sub">SVG, PNG, PDF, AI, EPS</div>
      </div>
      <input type="file" id="logoFileInput" accept=".svg,.png,.pdf,.ai,.eps,image/*" multiple style="display:none">
      ${e.logoFiles ? `<div class="form-error">${esc(e.logoFiles)}</div>` : ''}
      ${O.logoFiles.length ? `<div class="logo-preview-grid">${previews}</div>` : ''}
    </div>`;
}

function renderStep5() {
  const e = O.errors;
  const ack1Cls = 'ack-item' + (O.ackDeadline ? ' checked' : '') + (e.ackDeadline ? ' error' : '');
  const ack1CheckCls = 'ack-check' + (O.ackDeadline ? ' checked' : '');

  function colorChip(c) {
    if (!c) return '<span style="color:var(--gray-400)">—</span>';
    return `<span style="display:inline-flex;align-items:center;gap:5px"><span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:${c.hex};border:1px solid var(--gray-200);flex-shrink:0"></span>${esc(c.name)}</span>`;
  }

  const effectiveAttn = O.attn !== null ? O.attn : O.eventName;
  const effectiveShipTo = (O.shipTo !== null ? O.shipTo : O.contactName).trim();
  const addrParts = [
    effectiveShipTo || null,
    effectiveAttn ? 'ATTN: ' + effectiveAttn : null,
    O.addressLine1, O.addressLine2,
    [O.city, O.stateProvince, O.postalCode].filter(Boolean).join(', '),
    O.country === 'CA' ? 'Canada' : 'USA',
  ].filter(Boolean);

  const setupLabel = O.flagSetup === 'different' ? 'Different Front & Back' : 'Same Front & Back';
  const isRepeat = O.designSource === 'repeat';
  const selectedFlag = isRepeat ? undefined : FLAGS.find(f => f.id === O.flagStyle);
  const styleLabel = selectedFlag ? `${selectedFlag.name} - ${flagDimensions(selectedFlag)}` : (O.flagStyle || null);
  const flagPreviewHtml = selectedFlag ? buildFlagSvgHtml(selectedFlag) : '';
  // Border isn't user-configurable right now (SHOW_BORDER_COLOR_TOGGLE is off
  // on Step 3 - it always just matches secondary/primary), so it has nothing
  // to review here either.
  const colorZones = (selectedFlag?.colorZones || []).filter(z => z.id !== 'zone-border');

  return `
    ${e.submit ? `<div class="submit-error-banner">${esc(e.submit)}</div>` : ''}
    ${renderDeliveryAssessment(O.eventDate, O.country, new Date(), null, false, false, currentSavedDeadline())}
    <div class="review-ack-group">
    <div class="${ack1Cls}" id="f-ackDeadline" onclick="window.toggleAck('deadline')">
      <div class="${ack1CheckCls}"></div>
      <div class="ack-text">${esc(deliveryAckText(O.eventDate, O.country, new Date(), currentSavedDeadline()))}</div>
    </div>
    ${e.ackDeadline ? `<div class="form-error">${esc(e.ackDeadline)}</div>` : ''}
    ${renderRushAck(O, e)}
    ${renderLateAck(O, e)}
    </div>

    <div class="rs-divider"></div>

    <div class="rs-section">
      <div class="rs-section-header">
        <div class="rs-section-title">Event Details</div>
        <button class="rs-edit-btn" onclick="window.editStep(1)">Edit</button>
      </div>
      <div class="rs-rows">
        <div class="rs-row"><span class="rs-label">Event Name</span><span class="rs-value">${O.eventName ? esc(O.eventName) : '<span style="color:var(--gray-400)">—</span>'}</span></div>
        <div class="rs-row"><span class="rs-label">Course Name</span><span class="rs-value">${O.courseName ? esc(O.courseName) : '<span style="color:var(--gray-400)">—</span>'}</span></div>
        ${O.syncUrl.trim() ? `<div class="rs-row"><span class="rs-label">Event URL</span><span class="rs-value"><a href="${esc(O.syncUrl.trim())}" target="_blank" rel="noopener noreferrer">${esc(O.syncUrl.trim())}</a></span></div>` : ''}
      </div>
    </div>

    <div class="rs-section">
      <div class="rs-section-header">
        <div class="rs-section-title">Contact &amp; Shipping</div>
        <button class="rs-edit-btn" onclick="window.editStep(2)">Edit</button>
      </div>
      <div class="rs-rows">
        <div class="rs-row"><span class="rs-label">Full Name</span><span class="rs-value">${O.contactName ? esc(O.contactName) : '<span style="color:var(--gray-400)">—</span>'}</span></div>
        <div class="rs-row"><span class="rs-label">Email</span><span class="rs-value">${O.contactEmail ? esc(O.contactEmail) : '<span style="color:var(--gray-400)">—</span>'}</span></div>
        <div class="rs-row" style="align-items:flex-start"><span class="rs-label">Address</span><span class="rs-value">${addrParts.length ? addrParts.map(esc).join('<br>') : '<span style="color:var(--gray-400)">—</span>'}</span></div>
      </div>
    </div>

    <div class="rs-section">
      <div class="rs-section-header">
        <div class="rs-section-title">Delivery</div>
        <button class="rs-edit-btn" onclick="window.editStep(2)">Edit</button>
      </div>
      <div class="rs-rows">
        <div class="rs-row"><span class="rs-label">Delivery Date</span><span class="rs-value">${formatDate(O.eventDate) || '<span style="color:var(--gray-400)">—</span>'}</span></div>
        <div class="rs-row"><span class="rs-label">Artwork approval due</span><span class="rs-value">${esc(calcEffectiveDeadline(O.eventDate, new Date(), leadExtraFor(O.country), currentSavedDeadline())?.display || '')}</span></div>
      </div>
    </div>

    <div class="rs-section">
      <div class="rs-section-header">
        <div class="rs-section-title">Flag &amp; Colors</div>
        <button class="rs-edit-btn" onclick="window.editStep(3)">Edit</button>
      </div>
      ${flagPreviewHtml ? `<div class="rs-flag-preview">${flagPreviewHtml}</div>` : ''}
      <div class="rs-rows">
        ${colorZones.map(z =>
          `<div class="rs-row"><span class="rs-label">${esc(z.label || z.id)}</span><span class="rs-value">${colorChip(O.flagColors[z.id])}</span></div>`
        ).join('')}
        ${isRepeat ? '' : `<div class="rs-row"><span class="rs-label">Flag</span><span class="rs-value">${styleLabel ? esc(styleLabel) : '<span style="color:var(--gray-400)">—</span>'}</span></div>`}
        ${isRepeat ? '' : `<div class="rs-row"><span class="rs-label">Quantity</span><span class="rs-value">${O.flagQty} Flag${O.flagQty === 1 ? '' : 's'}</span></div>`}
        ${isRepeat ? '' : `<div class="rs-row"><span class="rs-label">Flag Setup</span><span class="rs-value">${setupLabel}</span></div>`}
        ${isRepeat ? `<div class="rs-row"><span class="rs-label">Design</span><span class="rs-value">Reuse Past Design</span></div>` : ''}
        ${isRepeat ? `<div class="rs-row"><span class="rs-label">Event Name</span><span class="rs-value">${esc(O.repeatEventName)}</span></div>` : ''}
        ${isRepeat ? `<div class="rs-row"><span class="rs-label">Quantity</span><span class="rs-value">${O.flagQty} Flag${O.flagQty === 1 ? '' : 's'}</span></div>` : ''}
        ${O.designNotes ? `<div class="rs-row"><span class="rs-label">${isRepeat ? 'Changes needed' : 'Flag Design'}</span><span class="rs-value">${esc(O.designNotes)}</span></div>` : ''}
        ${!isRepeat && O.flagSetup === 'different' ? `<div class="rs-row"><span class="rs-label">Flag Design - Front</span><span class="rs-value">${O.frontDesignNotes ? esc(O.frontDesignNotes) : '<span style="color:var(--gray-400)">—</span>'}</span></div>
        <div class="rs-row"><span class="rs-label">Flag Design - Back</span><span class="rs-value">${O.backDesignNotes ? esc(O.backDesignNotes) : '<span style="color:var(--gray-400)">—</span>'}</span></div>` : ''}
      </div>
    </div>

    <div class="rs-section">
      <div class="rs-section-header">
        <div class="rs-section-title">Logo Upload</div>
        <button class="rs-edit-btn" onclick="window.editStep(4)">Edit</button>
      </div>
      <div class="rs-rows">
        ${O.logoFiles.length
          ? O.logoFiles.map(lf => `<div class="rs-row"><span class="rs-label">File</span><span class="rs-value">${esc(lf.file.name)}</span></div>`).join('')
          // Logos are optional — a customer can submit without one and add
          // it later via the upload link in their confirmation email.
          : `<div class="rs-row" style="flex-direction:column;align-items:flex-start;gap:10px">
              <span class="rs-value" style="color:var(--gray-400)">No logos added — you can upload them any time after submitting, or add one now.</span>
              <button type="button" class="btn sm" onclick="window.editStep(4)"><i class="fa-solid fa-upload" aria-hidden="true"></i> Add Logos</button>
            </div>`}
      </div>
    </div>`;
}

function renderConfirmation() {
  return `
    <div class="order-wrap">
      <div class="order-card" style="text-align:center;padding:2.5rem 2rem">
        <div class="confirm-icon"></div>
        <div class="confirm-title">We'll take it from here!</div>
        <div class="confirm-sub">You'll receive an email with a link to review the flag, once the design is complete.</div>
        <div class="confirm-detail">
          <div><strong>${esc(O.eventName)}</strong></div>
          <div>Delivery by ${esc(formatDate(O.eventDate))}</div>
        </div>
        ${O.confirmationEmailFailed ? `<div class="confirm-email-warning">Your order was received, but we couldn't send a confirmation email${O.contactEmail ? ' to ' + esc(O.contactEmail) : ''} just now. If you don't hear from us soon, please reach out so we can confirm it went through.</div>` : ''}
      </div>
    </div>`;
}

// ── SVG rendering — reuses the same applyColors/showGsTagVariant pipeline as
// the template design page so previews here match exactly ──────────────────
function colorsForRender() {
  const out = {};
  Object.entries(O.flagColors).forEach(([zid, v]) => { out[zid] = v?.hex || null; });
  // Defensive fallback only — applySyncedInfo already fills O.flagColors as
  // soon as a sync produces logo colors, so this normally never fires. Kept
  // in case O.flagColors is ever empty with synced colors present (e.g. the
  // customer clears both zones by hand) so template previews still get some
  // color instead of rendering uncolored.
  if (!Object.keys(out).length && O.syncedDominantColors.length) {
    out['zone-primary'] = '#FFFFFF';
    out['zone-secondary'] = O.syncedDominantColors[0];
  }
  return out;
}

// Reuse orders skip the style/color pickers: they start on the Plain template
// in white and the designer rebuilds from the past design (see renderStep3).
const REPEAT_FLAG_STYLE = 'plain';
const REPEAT_COLOR_ENTRIES = [
  { zone: 'zone-primary', label: 'Primary Color', hex: '#FFFFFF', name: 'White' },
  { zone: 'zone-border', label: 'Border', hex: '#FFFFFF', name: 'White' },
];

// Resolves each zone to its chosen color — including the border zone's
// "match" mode, which has no entry of its own in O.flagColors — for
// submission (order_intakes.flag_colors) and the confirmation email.
function buildFlagColorEntries(flag) {
  const zones = flag?.colorZones || [
    { id: 'zone-primary', label: 'Primary Color' },
    { id: 'zone-secondary', label: 'Secondary Color' },
  ];
  return zones.map(z => {
    let c = O.flagColors[z.id];
    if (z.id === 'zone-border' && !('zone-border' in O.flagColors)) {
      c = zones.some(zz => zz.id === 'zone-secondary') ? O.flagColors['zone-secondary'] : O.flagColors['zone-primary'];
    }
    if (!c) return null;
    return { zone: z.id, label: z.label, hex: c.hex, name: c.name };
  }).filter(Boolean);
}

// Builds the colored <svg> element shared by the live preview (buildFlagSvgHtml)
// and the email rasterizer (rasterizeFlagPreviewPng) — width/height are left
// unset since the two callers need different values (see each below).
function buildFlagSvgElement(flag) {
  if (!flag?.svgContent) return null;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  // createElementNS's own outerHTML never includes this — harmless when
  // inserted live via innerHTML (the HTML parser auto-namespaces it), but
  // rasterizeFlagPreviewPng serializes this element standalone for a
  // standalone Image()/blob load, which needs the explicit declaration to
  // parse as image/svg+xml at all (same reasoning as makeSvg() in render.js).
  svg.setAttribute('xmlns', ns);
  svg.setAttribute('viewBox', flag.viewBox || '0 0 7519 4669');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  svg.innerHTML = flag.svgContent;
  const colors = colorsForRender();
  applyColors(svg, colors, flag.noColors, flag);
  if (O.gsTag && !flag.noGsTag) {
    const keyZone = flag.tagKeyZone || 'zone-primary';
    showGsTagVariant(svg, 'front', O.gsTagMode, resolveColors(colors, flag)[keyZone]);
  }
  return svg;
}

function buildFlagSvgHtml(flag) {
  const svg = buildFlagSvgElement(flag);
  if (!svg) return '';
  // Percentage sizing is fine here — this markup is inserted live into a
  // sized parent (.rs-flag-preview / .flag-tmpl-thumb etc.), which resolves it.
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  return svg.outerHTML;
}

// Rasterizes the same preview buildFlagSvgHtml renders (template + chosen
// colors, no logo/text layers — those don't apply to the order intake flow)
// to a PNG blob, so the confirmation email can embed it as a plain <img> —
// SendGrid/most mail clients don't render inline SVG reliably.
async function rasterizeFlagPreviewPng(flag) {
  const svg = buildFlagSvgElement(flag);
  if (!svg) return null;
  const [, , vbW, vbH] = (flag.viewBox || '0 0 7519 4669').split(' ').map(Number);
  // Unlike buildFlagSvgHtml's live-DOM usage, this gets serialized and loaded
  // via a standalone Image() with no parent to resolve a percentage against
  // — needs concrete pixel dimensions instead (same reasoning as makeSvg() in
  // render.js, used by the print-export rasterizer in src/flags/gallery.js).
  svg.setAttribute('width', vbW);
  svg.setAttribute('height', vbH);
  let str = svg.outerHTML;
  if (!str.startsWith('<?xml')) str = '<?xml version="1.0" encoding="UTF-8"?>\n' + str;
  const blobUrl = URL.createObjectURL(new Blob([str], { type: 'image/svg+xml' }));
  const w = 900, h = Math.round(900 * vbH / vbW);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(blobUrl);
      c.toBlob(blob => blob ? resolve(blob) : reject(new Error('canvas.toBlob failed')), 'image/png');
    };
    img.onerror = () => { URL.revokeObjectURL(blobUrl); reject(new Error('SVG render failed')); };
    img.src = blobUrl;
  });
}

// ── Flag style picker ────────────────────────────────────────
const flagDimensions = flag => (flag.id === 'putting-green-flag' ? '6" x 4"' : '20" x 13.5"');

function renderFlagStylePicker() {
  if (O.flagStyle && !O.flagStyleOpen) {
    const flag = FLAGS.find(f => f.id === O.flagStyle);
    const label = flag ? flag.name : O.flagStyle;
    const svgHtml = flag ? buildFlagSvgHtml(flag) : '';
    return `<div class="flag-selected-preview">
      <div class="flag-selected-thumb" onclick="window.openPicker('flagStyle')" style="cursor:pointer">${svgHtml}</div>
      <div class="flag-selected-footer">
        <span class="picker-collapsed-name">${esc(label)}${flag ? ` · ${flagDimensions(flag)}` : ''}</span>
        <span style="flex:1"></span>
        <button class="picker-change-btn" onclick="window.openPicker('flagStyle')">Change</button>
      </div>
    </div>`;
  }

  const cards = LISTED_FLAGS.map(flag => {
    const isActive = O.flagStyle === flag.id;
    const svgHtml = buildFlagSvgHtml(flag);
    return `<div class="flag-tmpl-card${isActive ? ' active' : ''}" onclick="window.selectFlagStyle('${flag.id}')">
      <div class="flag-tmpl-thumb">${svgHtml}</div>
      <div class="flag-tmpl-name">${esc(flag.name)}</div>
      <div class="flag-tmpl-dims">${flagDimensions(flag)}</div>
    </div>`;
  }).join('');
  return `<div class="flag-tmpl-grid">${cards}</div>`;
}

// ── Color zone pickers — mirrors the template design page's per-zone color
// controls (including the border "match" toggle) instead of a fixed
// primary/secondary pair, so any flag style's full zone set is editable.
// Colors are now chosen before a flag style is picked (see renderStep3), so
// all zones render here until a style is picked; once it is, a zone the
// style doesn't define (e.g. Plain has no secondary zone) is dropped
// entirely rather than shown as a disabled placeholder ────────────────────
function renderZoneColorSection(flag) {
  if (flag?.noColors) {
    return `<div class="color-none-label" style="font-style:italic">Colors are fixed for this template</div>`;
  }
  const ZONES = [
    { id: 'zone-primary', label: 'Primary Color' },
    { id: 'zone-secondary', label: 'Secondary Color' },
    { id: 'zone-border', label: 'Border Color' },
  ];
  const usesZone = id => !flag || flag.colorZones?.some(z => z.id === id);
  const mainZones = ZONES.filter(z => z.id !== 'zone-border' && usesZone(z.id));

  const stackHtml = mainZones.map(z => `
    <div class="color-picker-col">
      <div class="form-label">${esc(z.label)}${req()}</div>
      ${renderZoneColorPicker(z.id)}
    </div>`).join('');

  // Border color toggle is hidden for now (will come back later) — border
  // always assumes the secondary color in the meantime, so never render an
  // independent "zone-border" entry into O.flagColors while this is off.
  if (!SHOW_BORDER_COLOR_TOGGLE) return stackHtml;

  const borderMatchLabel = usesZone('zone-secondary') ? 'Secondary Color' : 'Primary Color';
  return `${stackHtml}${renderBorderSection(usesZone('zone-border'), borderMatchLabel)}`;
}

function renderBorderSection(isUsed, matchLabel) {
  if (!isUsed) {
    return `<div class="form-label">Border Color</div>
      <div class="color-none-label" style="font-style:italic">Not used on this flag style</div>`;
  }
  const matches = !('zone-border' in O.flagColors);
  const body = matches ? '' : renderZoneColorPicker('zone-border');
  return `<div class="form-label">Border Color</div>
    <label class="gs-tag-label">
      <input type="checkbox" class="gs-toggle-input" ${matches ? 'checked' : ''} onchange="window.toggleBorderMatch(this.checked)">
      <span class="gs-toggle-switch"></span>
      <span class="gs-toggle-text">Use ${esc(matchLabel)}</span>
    </label>
    ${body}`;
}

// Once a zone has a color, it collapses into a compact tile (click it, or
// "Change", to reopen); an unset zone (or one being actively edited) shows
// the full circle+hex row — which mirrors the template design page's
// s2ZonePickerHtml component (src/flags/design.js), minus that component's
// "+" custom swatch since the circle+hex row already covers custom entry.
function renderZoneColorPicker(zoneId) {
  const selected = O.flagColors[zoneId];
  const isOpen = !!O.colorPickerOpen[zoneId];

  if (selected && !isOpen) {
    const isWhite = selected.hex === '#FFFFFF';
    const tileName = selected.name === 'Custom' ? selected.hex.toUpperCase() : selected.name;
    return `<div class="color-tile" onclick="window.openColorPicker('${zoneId}')">
      <span class="color-tile-swatch" style="background:${selected.hex};${isWhite ? 'border:1px solid var(--gray-200)' : ''}"></span>
      <span class="color-tile-name">${esc(tileName)}</span>
      <span style="flex:1"></span>
      <button class="picker-change-btn" onclick="event.stopPropagation();window.openColorPicker('${zoneId}')">Change</button>
    </div>`;
  }

  const hex = selected?.hex || '';
  const colorInputId = 'zc-' + zoneId;
  const hexInputId = 'zch-' + zoneId;

  // Quick-pick colors sampled straight from the synced logo — shown inline
  // with the circle+hex selector (separated by a divider) on every zone
  // picker (primary, secondary, border) so the customer can pull any zone's
  // color from their own logo instead of hunting through the preset palette.
  const logoColors = O.syncedDominantColors;
  const logoSwatchesHtml = logoColors.length ? `
    <span class="color-row-divider"></span>
    <div class="color-swatch-grid">
      ${logoColors.map((c, i) => {
        const label = `Logo Color ${i + 1}`;
        const isSel = hex.toLowerCase() === c.toLowerCase();
        return `<div class="color-swatch${isSel ? ' selected' : ''}"
          style="background:${c}" title="${esc(label)}"
          onclick="window.selectZoneColor('${zoneId}','${esc(c)}','${esc(label)}')"></div>`;
      }).join('')}
    </div>` : '';

  const swatches = COLORS.map(c => {
    const isSel = hex.toLowerCase() === c.hex.toLowerCase();
    const isWhite = c.hex === '#FFFFFF';
    return `<div class="color-swatch${isSel ? ' selected' : ''}${isWhite ? ' white-swatch' : ''}"
      style="background:${c.hex}" title="${esc(c.name)}"
      onclick="window.selectZoneColor('${zoneId}','${esc(c.hex)}','${esc(c.name)}')"></div>`;
  }).join('');

  return `<div class="color-select-row">
      <div class="color-wheel-wrap">
        <input type="color" id="${colorInputId}" value="${hex || '#2d7a4a'}"
          oninput="window.zoneColorSync('${zoneId}', this.value)" onchange="window.zoneColorApply('${zoneId}', this.value)">
        <i class="fa-solid fa-pen color-wheel-pen" aria-hidden="true"></i>
      </div>
      <input type="text" class="hexin" id="${hexInputId}" value="${esc(hex)}" maxlength="7" placeholder="#000000"
        oninput="window.zoneHexSync('${zoneId}', this.value)" onkeydown="if(event.key==='Enter')window.zoneHexApply('${zoneId}')">
      ${logoSwatchesHtml}
    </div>
    <div class="color-swatch-grid">${swatches}</div>`;
}

// ── Attach listeners ───────────────────────────────────────
function attachListeners() {
  // Review step: the rush and late acknowledgments are data-ack items (the deadline one has its own onclick).
  if (O.step === 5) attachAckListeners(document.getElementById('orderApp'), O, () => render());
  // Step 1 inputs
  const courseName = document.getElementById('f-courseName');
  if (courseName) courseName.addEventListener('input', e => { O.courseName = e.target.value; });

  const evName = document.getElementById('f-eventName');
  if (evName) evName.addEventListener('input', e => { O.eventName = e.target.value; });

  const deliveryDate = document.getElementById('f-deliveryDate');
  if (deliveryDate) deliveryDate.addEventListener('change', e => {
    // The picker already greys out earlier dates, but a typed one still arrives here. A date
    // that can't be fulfilled is never accepted by hand: keep the previous value (which may
    // be one the event sync filled in) and say why. Typed dates are the only way in, hence the check.
    // No weekend delivery: a Saturday or Sunday pick moves to the preceding Friday, and says so
    // under the field. (The Friday is then checked like any other pick.)
    const weekendNote = document.getElementById('deliveryWeekendNote');
    let picked = e.target.value;
    if (picked && previousFriday(picked) !== picked) {
      picked = previousFriday(picked);
      e.target.value = picked;
      if (weekendNote) weekendNote.textContent = `Delivery isn't available on weekends, so your delivery date has been moved to the preceding Friday, ${formatDate(picked)}.`;
    } else if (weekendNote) weekendNote.textContent = '';
    const earliest = earliestDeliveryDate(new Date(), leadExtraFor(O.country));
    if (picked && earliest && picked < earliest) {
      const typed = picked;
      e.target.value = O.eventDate;
      const box = document.getElementById('deliveryAssess');
      if (box) box.innerHTML = renderDeliveryAssessment(O.eventDate, O.country, new Date(), typed, true, false, currentSavedDeadline());
      return;
    }
    O.eventDate = picked;
    // The deadline (and whether it's a rush) depends on the date, so a prior
    // acknowledgment no longer covers what the customer will see on review.
    resetAcks();
    delete O.errors.eventDate;
    const box = document.getElementById('deliveryAssess');
    if (box) box.innerHTML = renderDeliveryAssessment(O.eventDate, O.country, new Date(), null, true, false, currentSavedDeadline());
  });

  // "Fastest delivery" / "Avoid rush fees" buttons (the tile is re-rendered, so listen on its container).
  const assessBox = document.getElementById('deliveryAssess');
  if (assessBox) assessBox.addEventListener('click', e => {
    const btn = e.target.closest('[data-use-date]');
    if (!btn) return;
    O.eventDate = btn.dataset.useDate;
    resetAcks();
    delete O.errors.eventDate;
    const input = document.getElementById('f-deliveryDate');
    if (input) input.value = O.eventDate;
    assessBox.innerHTML = renderDeliveryAssessment(O.eventDate, O.country, new Date(), null, true, false, currentSavedDeadline());
  });

  // Step 2 inputs
  const cName = document.getElementById('f-contactName');
  if (cName) cName.addEventListener('input', e => {
    O.contactName = e.target.value;
    // Ship To follows Your Name until the customer edits it themselves
    const shipTo = document.getElementById('f-shipTo');
    if (shipTo && O.shipTo === null) shipTo.value = O.contactName;
  });

  const cEmail = document.getElementById('f-contactEmail');
  if (cEmail) cEmail.addEventListener('input', e => { O.contactEmail = e.target.value; });

  const shipToInput = document.getElementById('f-shipTo');
  if (shipToInput) shipToInput.addEventListener('input', e => { O.shipTo = e.target.value; });

  const attnInput = document.getElementById('f-attn');
  if (attnInput) attnInput.addEventListener('input', e => { O.attn = e.target.value; });

  const addr1 = document.getElementById('f-addr1');
  if (addr1) addr1.addEventListener('input', e => { O.addressLine1 = e.target.value; });

  const addr2 = document.getElementById('f-addr2');
  if (addr2) addr2.addEventListener('input', e => { O.addressLine2 = e.target.value; });

  const city = document.getElementById('f-city');
  if (city) city.addEventListener('input', e => { O.city = e.target.value; });

  const state = document.getElementById('f-state');
  if (state) state.addEventListener('change', e => { O.stateProvince = e.target.value; });

  const postal = document.getElementById('f-postal');
  if (postal) postal.addEventListener('input', e => { O.postalCode = e.target.value; });

  // Step 3 notes
  const notes = document.getElementById('f-notes');
  if (notes) notes.addEventListener('input', e => { O.designNotes = e.target.value; });

  const repeatEvent = document.getElementById('f-repeatEvent');
  if (repeatEvent) repeatEvent.addEventListener('input', e => { O.repeatEventName = e.target.value; });

  const frontNotes = document.getElementById('f-frontNotes');
  if (frontNotes) frontNotes.addEventListener('input', e => { O.frontDesignNotes = e.target.value; });

  const backNotes = document.getElementById('f-backNotes');
  if (backNotes) backNotes.addEventListener('input', e => { O.backDesignNotes = e.target.value; });


  // Step 4 dropzone
  const dropzone = document.getElementById('logoDropzone');
  const fileInput = document.getElementById('logoFileInput');

  if (dropzone && fileInput) {
    dropzone.addEventListener('click', () => fileInput.click());

    dropzone.addEventListener('dragover', e => {
      e.preventDefault();
      dropzone.classList.add('drag-over');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('drag-over');
    });
    dropzone.addEventListener('drop', e => {
      e.preventDefault();
      dropzone.classList.remove('drag-over');
      const files = Array.from(e.dataTransfer.files);
      addLogoFiles(files);
    });

    fileInput.addEventListener('change', e => {
      const files = Array.from(e.target.files);
      e.target.value = '';
      addLogoFiles(files);
    });
  }
}

function addLogoFiles(files) {
  files.forEach(file => {
    const entry = { file, previewUrl: isDisplayableImage(file.name) ? URL.createObjectURL(file) : null, logoRecord: null };
    O.logoFiles.push(entry);
    if (!entry.previewUrl) resolvePdfPreview(entry);
  });
  O.errors = {};
  render();
  saveLogoFilesToDb();
}

// PDF/AI previews render async (pdf.js parses the file); the entry starts
// with no previewUrl (falls back to the file-type badge) and upgrades to a
// thumbnail if rendering succeeds. Real EPS files, or .ai files saved
// without PDF compatibility, fail here and just keep the badge.
async function resolvePdfPreview(entry) {
  if (!/\.(pdf|ai)$/i.test(entry.file.name)) return;
  try {
    const { renderPdfPreviewUrl } = await import('./pdf-raster.js');
    entry.previewUrl = await renderPdfPreviewUrl(entry.file);
    if (O.step === 4) render();
  } catch {
    // Leave previewUrl null — badge fallback.
  }
}

// ── Window-level event handlers ────────────────────────────
// ── Incremental save ───────────────────────────────────────
function buildIntakePayload() {
  return {
    course_name: O.courseName || null,
    event_source_url: O.syncUrl.trim() || null,
    event_name: O.eventName,
    event_date: O.eventDate,
    contact_name: O.contactName,
    contact_email: O.contactEmail,
    ship_to: (O.shipTo !== null ? O.shipTo : O.contactName).trim() || null,
    attn: O.attn !== null ? O.attn : O.eventName,
    address_line1: O.addressLine1,
    address_line2: O.addressLine2 || null,
    city: O.city,
    state_province: O.stateProvince,
    postal_code: O.postalCode,
    country: O.country,
    flag_style: O.designSource === 'repeat' ? REPEAT_FLAG_STYLE : (O.flagStyle || null),
    // { zones: [{zone,label,hex,name}], gsTag, gsTagMode } — zone-tagged so
    // the design page can map colors back to the right zone (not just
    // positional primary/secondary), and carries the GS tag choice through.
    flag_colors: { zones: O.designSource === 'repeat' ? REPEAT_COLOR_ENTRIES : buildFlagColorEntries(FLAGS.find(f => f.id === O.flagStyle)), gsTag: O.gsTag, gsTagMode: O.gsTagMode },
    flag_setup: O.designSource === 'repeat' ? 'same' : O.flagSetup,
    flag_qty: O.flagQty || null,
    design_source: O.designSource,
    repeat_event_name: O.designSource === 'repeat' ? (O.repeatEventName.trim() || null) : null,
    design_notes: O.designNotes || null,
    front_design_notes: O.designSource !== 'repeat' && O.flagSetup === 'different' ? (O.frontDesignNotes || null) : null,
    back_design_notes: O.designSource !== 'repeat' && O.flagSetup === 'different' ? (O.backDesignNotes || null) : null,
    ack_deadline: O.ackDeadline,
    // Only recorded when that scenario applied to the delivery date actually submitted.
    ack_late: !!(O.ackLate && assessAcks(O).late),
    ack_rush: !!(O.ackRush && assessAcks(O).rush),
  };
}

function buildShipping() {
  return {
    shipTo: (O.shipTo !== null ? O.shipTo : O.contactName).trim(),
    attn: O.attn !== null ? O.attn : O.eventName,
    addressLine1: O.addressLine1,
    addressLine2: O.addressLine2 || '',
    city: O.city,
    stateProvince: O.stateProvince,
    postalCode: O.postalCode,
    country: O.country,
  };
}

// Creates the project on first call, then upserts the intake row on every
// call. finalize=true (real submit only) stamps submitted_at. If a persisted
// projectId no longer exists (staff deleted it), starts over with a new one.
async function persistIntake({ finalize = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    if (!O.projectId) {
      O.projectId = await createProject(O.eventName);
      O.startedNotified = false;
      if (O.logoFiles.length) saveLogoFilesToDb(); // re-tag with the new project
    }
    try {
      const payload = buildIntakePayload();
      await saveOrderIntake(O.projectId, payload, finalize);
      // The server recalculates its deadline when either of these changes, so ours no longer applies.
      if (O.savedDeadline && !savedDeadlineFor(O.savedDeadline, payload.event_date, payload.country)) {
        O.savedDeadline = null;
        saveDraft();
      }
      return O.projectId;
    } catch (err) {
      if (err?.code === 'P0002' && attempt === 0) { O.projectId = null; continue; }
      throw err;
    }
  }
}

// Debounced autosave of the intake to the server while the customer edits. Without it, step 3 picks
// only reach the database on Continue/Back, so leaving mid-step (or opening the email link on another
// device) loses them. Only ever scheduled from a real user edit — never from page load — so merely
// opening a resume link can't overwrite saved data with a stale local draft. Best-effort, serialized.
let serverSaveTimer = null, serverSaving = false, serverSavePending = false;
// delay: discrete picks (clicks) save almost at once; typing waits briefly for a pause between keystrokes.
function scheduleServerSave(delay = 500) {
  if (discardingDraft || !O.projectId || O.submitted || O.submitting || O.betaStep || O.syncStep) return;
  O.unsavedEdits = true;
  saveDraft();
  clearTimeout(serverSaveTimer);
  serverSaveTimer = setTimeout(runServerSave, delay);
}
async function runServerSave() {
  serverSaveTimer = null;
  if (serverSaving) { serverSavePending = true; return; }
  if (!O.projectId || O.submitted || O.submitting) return;
  // The row needs valid contact/shipping/date fields (an empty date is rejected), so skip a partial edit of those.
  if (Object.keys(validate(1)).length || Object.keys(validate(2)).length) return;
  serverSaving = true;
  try {
    await persistIntake();
    if (!serverSaveTimer && !serverSavePending) { O.unsavedEdits = false; saveDraft(); }
  }
  catch (err) { console.warn('Autosave to server failed', err); }
  finally {
    serverSaving = false;
    if (serverSavePending) { serverSavePending = false; scheduleServerSave(); }
  }
}

// Best-effort: a failure here must never block the customer from moving on —
// the final submit creates/updates the project regardless.
async function saveStartedOrder() {
  try {
    const projectId = await persistIntake();
    if (!O.startedNotified) {
      O.startedNotified = true;
      sendOrderNotification({
        stage: 'started',
        contactName: O.contactName,
        contactEmail: O.contactEmail,
        courseName: O.courseName || '',
        eventName: O.eventName,
        eventDate: O.eventDate,
        eventUrl: O.syncUrl.trim() || '',
        shipping: buildShipping(),
        projectId,
        projectUrl: `${window.location.origin}/project?project=${projectId}`,
      approvalDeadline: currentSavedDeadline() || calcApprovalDeadline(O.eventDate, leadExtraFor(O.country))?.iso || '',
      }).catch(err => console.warn('Order started notification failed', err));
      // Customer-facing copy with the "continue your order" link.
      sendOrderStarted(projectId).catch(err => console.warn('Order started email failed', err));
    }
  } catch (err) {
    console.warn('Could not save started order', err);
  }
}

// "Start New Order" in the header. Forgets this browser's saved order and opens a blank form. The order already on
// the server is left as it is; the new one gets its own project after Step 2.
window.startNewOrder = async function () {
  if (discardingDraft || O.submitting) return;
  // A blank or already submitted form has nothing to lose, so don't ask.
  const inProgress = !O.submitted && !!(O.projectId || O.eventName.trim() || O.logoFiles.length);
  const lines = ['Start a new order?', ''];
  lines.push(O.projectId && O.startedNotified
    ? 'Your current order stays saved. You can return to it with the link in your order email.'
    : 'Your current order has not been saved yet and will be discarded.');
  const canSave = !Object.keys(validate(1)).length && !Object.keys(validate(2)).length;
  if (O.projectId && O.unsavedEdits && !canSave) lines.push('', 'Your latest changes can’t be saved because some required details are missing or invalid. They will be lost.');
  if (O.logoFiles.length) lines.push('', 'Logos you added here are not uploaded yet and will need to be added again.');
  if (inProgress && !window.confirm(lines.join('\n'))) return;

  discardingDraft = true;
  clearTimeout(serverSaveTimer);
  serverSaveTimer = null;
  serverSavePending = false;
  // Push unsaved edits first. Only when there are some: re-sending an untouched
  // draft could overwrite newer details saved from another device.
  if (O.projectId && O.unsavedEdits && canSave) {
    try {
      // Not persistIntake: that would re-create a project staff had deleted.
      await saveOrderIntake(O.projectId, buildIntakePayload(), false);
    } catch (err) {
      // P0002 = project deleted, 42501 = already submitted / locked: nothing left to save.
      if (err?.code !== 'P0002' && err?.code !== '42501') {
        console.warn('Could not save order before starting a new one', err);
        discardingDraft = false;
        O.restartError = 'We couldn’t save your latest changes, so your current order is still open. Check your connection and try again.';
        render();
        window.scrollTo(0, 0);
        return;
      }
    }
  }
  clearDraft();
  await clearLogoFilesDb();
  // Drops any ?resume= so the old order isn't loaded straight back.
  window.location.replace(window.location.pathname);
};

window.orderNext = async function () {
  const errors = validate(O.step);
  if (Object.keys(errors).length) {
    O.errors = errors;
    render();
    scrollToFirstError();
    // An unmeetable delivery date has no .form-error; its tile carries the alert instead.
    requestAnimationFrame(() => document.querySelector('.deadline-callout-alert')?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
    return;
  }
  O.errors = {};
  // Completing Step 2 creates the project so staff sees the order right away. After that, every
  // step save pushes the flag style/colors/qty/notes to the server too — otherwise the "continue
  // your order" email link (and the design studio) only ever sees what was entered by Step 2.
  // saveStartedOrder is best-effort, and re-creates the project if the Step 2 save had failed.
  if (O.step >= 2 || (O.step === 1 && O.projectId)) await saveStartedOrder();
  if (O.returnToReview) {
    O.returnToReview = false;
    O.step = 5;
  } else {
    O.step += 1;
  }
  render();
  window.scrollTo(0, 0);
};

window.orderBack = function () {
  if (O.step === 1) {
    window.history.back();
    return;
  }
  O.errors = {};
  // Don't lose what was entered on the step being left (fire-and-forget; never blocks navigation).
  if (O.projectId) saveStartedOrder();
  O.step -= 1;
  render();
  window.scrollTo(0, 0);
};

window.resyncEvent = function () {
  O.syncStep = true;
  O.syncError = '';
  render();
  window.scrollTo(0, 0);
};

window.orderSubmit = async function () {
  // Re-validate every step, not just the review step: a restored draft, a resume link or a
  // review-step "Edit" shortcut can land on Step 5 without Steps 1-3 ever having been checked.
  // Send the customer back to the first step with a problem; returnToReview brings them back here.
  for (const step of [1, 2, 3]) {
    const stepErrors = validate(step);
    if (Object.keys(stepErrors).length) {
      O.errors = stepErrors;
      O.returnToReview = true;
      O.step = step;
      render();
      scrollToFirstError();
      return;
    }
  }
  const errors = validate(5);
  if (Object.keys(errors).length) {
    O.errors = errors;
    render();
    scrollToFirstError();
    return;
  }
  O.errors = {};
  O.submitting = true;
  clearTimeout(serverSaveTimer);
  render();

  try {
    // Reuses the project created after Step 2 (or by a previous attempt)
    // instead of creating a duplicate `projects` row.
    const projectId = await persistIntake();

    // Only upload logos that haven't already succeeded in a previous attempt.
    for (const lf of O.logoFiles) {
      if (lf.logoRecord) continue;
      lf.logoRecord = await uploadLogo(projectId, lf.file);
    }

    const selectedFlagForEmail = O.designSource === 'repeat' ? undefined : FLAGS.find(f => f.id === O.flagStyle);
    const flagColorEntries = O.designSource === 'repeat' ? REPEAT_COLOR_ENTRIES : buildFlagColorEntries(selectedFlagForEmail);

    // Best-effort — a failed render/upload here shouldn't block the order
    // itself; the email just goes out without the preview image (same
    // reasoning as sendOrderConfirmation's own .catch() below).
    let flagPreviewUrl = '';
    try {
      if (selectedFlagForEmail) {
        const pngBlob = await rasterizeFlagPreviewPng(selectedFlagForEmail);
        if (pngBlob) flagPreviewUrl = await uploadFlagPreview(projectId, pngBlob);
      }
    } catch (err) {
      console.warn('Flag preview image generation failed', err);
    }

    // Final write: stamps submitted_at, which also locks the row against
    // further anonymous edits (see save_order_intake).
    await persistIntake({ finalize: true });

    sendOrderConfirmation({
      approvalDeadline: currentSavedDeadline() || '',
      contactName: O.contactName,
      contactEmail: O.contactEmail,
      courseName: O.courseName || '',
      eventName: O.eventName,
      eventDate: O.eventDate,
      eventUrl: O.syncUrl.trim() || '',
      shipping: buildShipping(),
      flagStyle: O.designSource === 'repeat' ? REPEAT_FLAG_STYLE : O.flagStyle,
      flagStyleName: selectedFlagForEmail ? `${selectedFlagForEmail.name} - ${flagDimensions(selectedFlagForEmail)}` : (O.designSource === 'repeat' ? 'Plain (reuse order)' : O.flagStyle),
      flagPreviewUrl,
      flagColors: flagColorEntries,
      flagSetup: O.designSource === 'repeat' ? 'same' : O.flagSetup,
      flagQty: O.flagQty,
      designNotes: emailDesignNotes(O.designNotes),
      frontDesignNotes: O.designSource !== 'repeat' && O.flagSetup === 'different' ? (O.frontDesignNotes || '') : '',
      backDesignNotes: O.designSource !== 'repeat' && O.flagSetup === 'different' ? (O.backDesignNotes || '') : '',
      logoFileNames: O.logoFiles.map(lf => lf.file?.name).filter(Boolean),
      projectId,
      uploadLogosUrl: `${window.location.origin}/upload-logos?project=${projectId}`,
    }).catch(err => {
      // The order itself already succeeded by this point (intake row is
      // inserted) — this only means the confirmation email didn't go out.
      // Never let that fail silently: surface it on the confirmation screen
      // so the customer isn't left wondering why no email arrived.
      console.warn('Order confirmation email failed', err);
      O.confirmationEmailFailed = true;
      if (O.submitted) render();
    });

    // Internal notification (design@gsds.space) - best-effort like the
    // customer confirmation above; never blocks the order itself.
    sendOrderNotification({
      contactName: O.contactName,
      contactEmail: O.contactEmail,
      courseName: O.courseName || '',
      eventName: O.eventName,
      eventDate: O.eventDate,
      eventUrl: O.syncUrl.trim() || '',
      shipping: buildShipping(),
      flagStyle: O.designSource === 'repeat' ? REPEAT_FLAG_STYLE : O.flagStyle,
      flagStyleName: selectedFlagForEmail ? `${selectedFlagForEmail.name} - ${flagDimensions(selectedFlagForEmail)}` : (O.designSource === 'repeat' ? 'Plain (reuse order)' : O.flagStyle),
      flagPreviewUrl,
      flagColors: flagColorEntries,
      flagSetup: O.designSource === 'repeat' ? 'same' : O.flagSetup,
      flagQty: O.flagQty,
      designNotes: emailDesignNotes(O.designNotes),
      frontDesignNotes: O.designSource !== 'repeat' && O.flagSetup === 'different' ? (O.frontDesignNotes || '') : '',
      backDesignNotes: O.designSource !== 'repeat' && O.flagSetup === 'different' ? (O.backDesignNotes || '') : '',
      logoFileNames: O.logoFiles.map(lf => lf.file?.name).filter(Boolean),
      projectId,
      projectUrl: `${window.location.origin}/project?project=${projectId}`,
    }).catch(err => console.warn('Order notification email failed', err));

    clearDraft();
    clearLogoFilesDb();
    O.submitting = false;
    O.submitted = true;
    render();
    window.scrollTo(0, 0);
  } catch (err) {
    console.error('Order submission failed', err);
    O.submitting = false;
    O.errors = { submit: 'We couldn’t finish submitting your order. Please try again — if this keeps happening, contact us directly so we can follow up.' };
    render();
    window.scrollTo(0, 0);
  }
};

// The acknowledgments depend on the delivery date and country: when either changes, none of
// them still covers what the customer will see on the review step.
function resetAcks() {
  O.ackDeadline = false;
  O.ackRush = false;
  O.ackLate = false;
}

window.toggleAck = function (which) {
  if (which === 'deadline') O.ackDeadline = !O.ackDeadline;
  if (which === 'beta') { O.ackBeta = !O.ackBeta; O.betaError = ''; }
  O.errors = {};
  render();
};

window.selectZoneColor = function (zoneId, hex, name) {
  // Re-clicking the selected swatch keeps it (just closes the picker) — it used to clear the zone,
  // which then silently fell back to the studio's default color.
  O.flagColors[zoneId] = { hex, name };
  O.colorPickerOpen[zoneId] = false;
  render();
};

window.openColorPicker = function (zoneId) {
  O.colorPickerOpen[zoneId] = true;
  render();
};

// Native color-wheel input: live-sync the paired hex field while dragging
// (no render — the wheel would otherwise repaint mid-drag), commit on change.
window.zoneColorSync = function (zoneId, hex) {
  const inp = document.getElementById('zch-' + zoneId);
  if (inp) inp.value = hex;
};

window.zoneColorApply = function (zoneId, hex) {
  O.flagColors[zoneId] = { hex, name: 'Custom' };
  O.colorPickerOpen[zoneId] = false;
  render();
};

// Hex text field: live-sync the paired color wheel as the customer types,
// commit (Enter) only once the value is a valid 6-digit hex.
window.zoneHexSync = function (zoneId, raw) {
  const hex = raw.startsWith('#') ? raw : '#' + raw;
  if (/^#[0-9A-Fa-f]{6}$/.test(hex)) {
    const inp = document.getElementById('zc-' + zoneId);
    if (inp) inp.value = hex;
  }
};

window.zoneHexApply = function (zoneId) {
  const inp = document.getElementById('zch-' + zoneId);
  if (!inp) return;
  const raw = inp.value;
  const hex = raw.startsWith('#') ? raw : '#' + raw;
  if (!/^#[0-9A-Fa-f]{6}$/.test(hex)) return;
  O.flagColors[zoneId] = { hex, name: 'Custom' };
  O.colorPickerOpen[zoneId] = false;
  render();
};

window.toggleBorderMatch = function (checked) {
  if (checked) delete O.flagColors['zone-border'];
  else O.flagColors['zone-border'] = null; // independent, unset — show the picker
  O.colorPickerOpen['zone-border'] = false;
  render();
};

window.openPicker = function (which) {
  if (which === 'flagStyle') O.flagStyleOpen = true;
  render();
};

window.editStep = function (n) {
  O.errors = {};
  if (O.step === 5) O.returnToReview = true;
  O.step = n;
  render();
  window.scrollTo(0, 0);
};

window.selectFlagStyle = function (style) {
  O.flagStyle = style;
  O.flagStyleOpen = false;
  O.errors = {};
  // Colors are picked before a style now (see renderStep3/applySyncedInfo) —
  // nothing to apply here anymore, this just records the chosen style.
  render();
};

window.selectQty = function (n) {
  O.flagQty = n;
  O.flagQtyCustom = false;
  O.errors = {};
  render();
};

window.selectQtyCustom = function () {
  O.flagQtyCustom = true;
  O.flagQty = 10;
  O.errors = {};
  render();
  // Focus the custom field for immediate entry
  requestAnimationFrame(() => document.getElementById('f-qty')?.focus());
};

window.setQtyValue = function (val) {
  const n = parseInt(val, 10);
  O.flagQty = isNaN(n) ? 0 : n;
};

window.selectDesignSource = function (src) {
  O.designSource = src;
  O.errors = {};
  render();
};

// Emails only carry designNotes, so a repeat order's "changes" text gets the
// source event prepended to stay meaningful on its own.
function emailDesignNotes(text) {
  if (O.designSource !== 'repeat') return text || '';
  const head = `Repeat of ${O.repeatEventName.trim() || 'a past design'}`;
  return text ? `${head} — changes: ${text}` : head;
}

window.selectSetup = function (setup) {
  O.flagSetup = setup;
  render();
};

window.selectShipMode = function (mode) {
  if (mode === O.shipMode) return;
  O.shipMode = mode;
  O.errors = {};
  if (mode === 'course') {
    applyCourseAddress();
  } else {
    O.addressLine1 = ''; O.addressLine2 = '';
    O.city = ''; O.stateProvince = ''; O.postalCode = '';
  }
  render();
};

window.selectCountry = function (country) {
  O.country = country;
  resetAcks(); // Canada's deadline is a week earlier, so prior acknowledgments no longer apply
  O.stateProvince = '';
  O.errors = {};
  render();
};

window.removeLogoFile = function (index) {
  const lf = O.logoFiles[index];
  if (lf?.previewUrl) URL.revokeObjectURL(lf.previewUrl);
  O.logoFiles.splice(index, 1);
  render();
  saveLogoFilesToDb();
};

// If a signed-in customer lands on this normally-anonymous form (e.g. typing
// the URL directly), seed the contact fields from their account instead of
// leaving them blank — same convention as gallery-side-panel.js's contact
// prefill. Never overwrites a value the customer has already typed.
async function prefillContactFromSession() {
  try {
    const session = await getSession();
    if (!session) return;
    if (!O.contactEmail) O.contactEmail = session.user.email || '';
    if (!O.contactName) {
      const profile = await getMyProfile(session.user.id);
      O.contactName = [profile?.first_name, profile?.last_name].filter(Boolean).join(' ');
    }
  } catch { /* contact prefill is a nicety, not required */ }
  if (O.step === 2 && !O.syncStep) render();
}

// Opens an in-progress order from the link in the "order started" email
// (?resume=<project id>). A draft already in this browser for the same project
// wins — it's newer and may hold logo files the server never saw. Otherwise the
// form is rebuilt from the saved intake and dropped on Step 3. Logos are only
// uploaded at final submit, so they have to be re-added on a different device.
// Fills only what this browser's draft left blank from the saved intake. The draft can be the
// older copy (e.g. step 3 was completed in another window/device, or never rendered before the tab
// closed), so it must not silently shadow the server — but anything the customer has entered
// locally is kept. Skipped when the draft is for a different kind of order (new vs. reuse).
function fillBlanksFromRow(row) {
  if (O.designSource !== (row.design_source === 'repeat' ? 'repeat' : 'new')) return;
  const blank = v => v === '' || v == null;
  const fillText = (key, val) => { if (blank(O[key]) && !blank(val)) O[key] = val; };
  fillText('flagStyle', row.flag_style);
  fillText('designNotes', row.design_notes);
  fillText('frontDesignNotes', row.front_design_notes);
  fillText('backDesignNotes', row.back_design_notes);
  fillText('repeatEventName', row.repeat_event_name);
  fillText('eventName', row.event_name);
  fillText('courseName', row.course_name);
  if (!O.flagQty && row.flag_qty) {
    O.flagQty = row.flag_qty;
    O.flagQtyCustom = ![9, 18, 27, 36].includes(row.flag_qty);
  }
  // Colors: only replace the untouched White/Black defaults a fresh form starts with.
  const c = O.flagColors || {};
  const untouched = c['zone-primary']?.hex === '#FFFFFF' && c['zone-secondary']?.hex === '#111110' && Object.keys(c).length === 2;
  const zones = (row.flag_colors?.zones || []).filter(z => z.zone && z.zone !== 'zone-border');
  if (untouched && zones.length) {
    const colors = {};
    zones.forEach(z => { colors[z.zone] = { hex: z.hex, name: z.name }; });
    O.flagColors = colors;
  }
}

const savedDeadlineFromRow = row => ({ event_date: row.event_date, country: row.country, approval_deadline: row.approval_deadline });

// A draft reopened without its resume link may predate O.savedDeadline, so read it from the server.
async function loadSavedDeadline(projectId) {
  try {
    const row = await loadOrderIntakeForResume(projectId);
    if (row) O.savedDeadline = savedDeadlineFromRow(row);
  } catch (err) { console.warn('Could not load the saved approval deadline', err); }
}

async function resumeOrder(projectId) {
  const sameDraft = O.projectId === projectId;
  let row = null;
  try { row = await loadOrderIntakeForResume(projectId); }
  catch (err) { console.warn('Could not load order to resume', err); }
  if (sameDraft) {
    // This browser already has a draft for the project: keep it, but backfill blanks from the server.
    if (row) {
      O.savedDeadline = savedDeadlineFromRow(row);
      fillBlanksFromRow(row);
    }
    return;
  }
  if (!row) {
    O.resumeNotice = 'We couldn’t find an order in progress for that link. It may have already been submitted. Start a new order below, or email design@gsds.space and we’ll help.';
    return;
  }
  // Start from a blank form so nothing from another order's draft carries over.
  Object.assign(O, JSON.parse(BLANK_DRAFT));
  O.savedDeadline = savedDeadlineFromRow(row);
  O.projectId = projectId;
  O.startedNotified = true;   // already got both "started" emails
  O.eventName = row.event_name || '';
  O.courseName = row.course_name || '';
  O.eventDate = row.event_date || '';
  O.syncUrl = row.event_source_url || '';
  O.contactName = row.contact_name || '';
  O.contactEmail = row.contact_email || '';
  O.shipTo = row.ship_to ?? null;
  O.attn = row.attn ?? null;
  O.country = row.country || 'US';
  O.addressLine1 = row.address_line1 || '';
  O.addressLine2 = row.address_line2 || '';
  O.city = row.city || '';
  O.stateProvince = row.state_province || '';
  O.postalCode = row.postal_code || '';
  O.flagStyle = row.flag_style || '';
  const fc = row.flag_colors || {};
  const colors = {};
  (fc.zones || []).forEach(z => { if (z.zone && z.zone !== 'zone-border') colors[z.zone] = { hex: z.hex, name: z.name }; });
  if (Object.keys(colors).length) O.flagColors = colors;
  if (typeof fc.gsTag === 'boolean') O.gsTag = fc.gsTag;
  if (fc.gsTagMode) O.gsTagMode = fc.gsTagMode;
  O.flagSetup = row.flag_setup || 'same';
  O.designSource = row.design_source === 'repeat' ? 'repeat' : 'new';
  O.repeatEventName = row.repeat_event_name || '';
  if (row.flag_qty) {
    O.flagQty = row.flag_qty;
    O.flagQtyCustom = ![9, 18, 27, 36].includes(row.flag_qty);
  }
  O.designNotes = row.design_notes || '';
  O.frontDesignNotes = row.front_design_notes || '';
  O.backDesignNotes = row.back_design_notes || '';
  O.ackDeadline = !!row.ack_deadline;
  O.ackLate = !!row.ack_late;
  O.ackRush = !!row.ack_rush;
  O.syncedColorApplied = true;   // colors are the customer's own now
  O.syncStep = false;
  O.betaStep = false;
  O.ackBeta = true;
  // ?step=2 (emails for projects created from Pipedrive) reopens at shipping + delivery date so the
  // customer confirms them; everything else resumes at Step 3 as before.
  O.step = new URLSearchParams(window.location.search).get('step') === '2' ? 2 : 3;
}

// ── Init ───────────────────────────────────────────────────
async function init() {
  loadDraft();
  // Inputs update O in their own listeners (target phase) before the event bubbles here, so this
  // captures typed text / custom quantity immediately instead of only at the next render().
  const app = document.getElementById('orderApp');
  if (app) {
    app.addEventListener('input', () => { if (!O.submitted) { saveDraft(); scheduleServerSave(); } });
    app.addEventListener('change', () => { if (!O.submitted) { saveDraft(); scheduleServerSave(); } });
    // Picks (style, color, quantity, setup) are button clicks with inline handlers that mutate O first.
    app.addEventListener('click', () => scheduleServerSave(100));
  }
  window.addEventListener('pagehide', () => { if (!O.submitted) saveDraft(); });
  // Switching tabs / minimizing / app-switching on a phone: flush any pending edit to the server now,
  // since that is often the last chance before the tab is closed.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden' || !serverSaveTimer) return;
    clearTimeout(serverSaveTimer);
    serverSaveTimer = null;
    runServerSave();
  });
  // The reset button wipes the whole draft — only for developers (?dev=1), never customers.
  if (new URLSearchParams(window.location.search).has('dev')) document.getElementById('devResetBtn')?.removeAttribute('hidden');
  const draftProjectId = O.projectId;
  const resumeId = new URLSearchParams(window.location.search).get('resume');
  if (resumeId && /^[0-9a-f-]{36}$/i.test(resumeId)) await resumeOrder(resumeId);
  else if (O.projectId) await loadSavedDeadline(O.projectId);
  await loadLogoFilesFromDb(O.projectId !== draftProjectId);
  O.restored = !!(O.projectId || O.eventName.trim());
  render();
  prefillContactFromSession();

  // Re-render steps 3 and 5 (review) once the flag SVGs are loaded so thumbnails appear
  loadAllFlags(FLAGS).then(() => {
    if (O.step === 3 || O.step === 5) render();
  }).catch(err => console.error('Flag SVG load failed', err));
}

window.addEventListener('DOMContentLoaded', init);

// TEMP: dev-only reset button in order.html; remove both together before shipping.
window.debugResetOrderForm = async function () {
  discardingDraft = true;
  clearDraft();
  await clearLogoFilesDb();
  window.location.reload();
};
