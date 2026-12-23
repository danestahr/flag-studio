import './icons.js';
import { prestigeSchedule, setPrestigeScheduleTracking, prestigeSummaryUrl } from './supabase.js';
import { esc, trackingLinkHtml } from './dom-utils.js';

// Public line-up for Prestige: only orders sent to print, plus (toggle) the ones they've
// shipped. Access is the ?key= token (see the prestige-schedule edge function). Prestige can
// enter / edit / remove a tracking number inline; Shipped <-> Ordered happens server-side.

// Show-shipped switch (a real toggle, not a bare checkbox).
const style = document.createElement('style');
style.textContent = `
.sched-switch { display:inline-flex; align-items:center; gap:.55rem; font-size:13px; cursor:pointer; user-select:none; }
.sched-switch input { position:absolute; opacity:0; width:0; height:0; }
.sched-switch-track { position:relative; width:36px; height:20px; border-radius:999px; background:var(--gray-200); transition:background .2s ease; flex-shrink:0; }
.sched-switch-track::after { content:''; position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%; background:#fff; box-shadow:0 1px 3px rgba(0,0,0,.25); transition:transform .2s ease; }
.sched-switch input:checked + .sched-switch-track { background:var(--accent); }
.sched-switch input:checked + .sched-switch-track::after { transform:translateX(16px); }
.sched-switch input:focus-visible + .sched-switch-track { outline:2px solid var(--accent); outline-offset:2px; }
`;
document.head.appendChild(style);

const app = document.getElementById('schedApp');
const key = new URLSearchParams(window.location.search).get('key');

// 'sent_to_print' reads as Ordered from Prestige's side.
const STATUS_TEXT = { sent_to_print: 'Ordered', shipped: 'Shipped' };

// Plain dates (no time) - parse as local so they don't shift a day.
const formatDate = ymd => {
  if (!ymd) return '—';
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

const wrap = inner => `<div class="landing-main" style="max-width:1200px">${inner}</div>`;
const invalid = `<div class="project-name-input">Link not valid</div>
  <p style="margin-top:1rem">This link isn't valid. Email <a href="mailto:design@gsds.space">design@gsds.space</a> and we'll sort it out.</p>`;

const SORTS = {
  inHand: { label: 'In-hand date (soonest)', value: p => p.inHandDate || '' },
  approval: { label: 'Artwork approval (soonest)', value: p => p.approvalDate || '' },
  event: { label: 'Event name (A–Z)', value: p => (p.eventName || p.name || '').toLowerCase() },
};

let projects = [];
let showShipped = false;
let query = '';
let sortBy = 'inHand';
// Per-project tracking UI state: { mode: 'edit', error?, busy? }
const trk = new Map();

const isVisible = p => {
  const q = query.trim().toLowerCase();
  return (showShipped || p.status !== 'shipped')
    && (!q || `${p.eventName || ''} ${p.name || ''} ${p.trackingNumber || ''}`.toLowerCase().includes(q));
};

function visibleProjects() {
  const val = SORTS[sortBy].value;
  // Undated rows always sink to the bottom.
  return projects.filter(isVisible).sort((a, b) => {
    const av = val(a), bv = val(b);
    if ((av === '') !== (bv === '')) return av === '' ? 1 : -1;
    return (av < bv ? -1 : av > bv ? 1 : 0)
      || (a.eventName || a.name || '').localeCompare(b.eventName || b.name || '');
  });
}

const iconBtn = (act, id, icon, title) =>
  `<button type="button" class="draft-card-delete" style="flex-shrink:0" data-act="${act}" data-id="${esc(id)}" title="${title}" aria-label="${title}"><i class="fa-solid ${icon}" aria-hidden="true"></i></button>`;

// The Save button only appears once the input holds something different from what's saved
// (Enter saves too).
function trackingBlock(p) {
  const id = p.projectId;
  const st = trk.get(id) || {};
  const err = st.error ? `<div style="font-size:11px;color:#c0392b;margin-top:3px">${esc(st.error)}</div>` : '';
  const dis = st.busy ? ' disabled' : '';
  if (!p.trackingNumber && st.mode !== 'edit') {
    return `<button type="button" class="btn sm" data-act="add" data-id="${esc(id)}"><i class="fa-solid fa-plus" aria-hidden="true"></i> Add tracking number</button>${err}`;
  }
  if (p.trackingNumber && st.mode !== 'edit') {
    return `<div style="display:flex;align-items:center;gap:.5rem;font-size:12px">
        <span style="color:var(--gray-400)">Tracking #</span>
        <span style="font-weight:600;overflow-wrap:anywhere">${trackingLinkHtml(p.trackingNumber)}</span>
        ${iconBtn('edit', id, 'fa-pen', 'Edit tracking number')}
        ${iconBtn('remove', id, 'fa-trash', 'Remove tracking number')}
      </div>${err}`;
  }
  return `<div style="display:flex;gap:.4rem;align-items:center">
      <input type="text" class="project-search" style="flex:1;min-width:0;max-width:240px" maxlength="100" autocomplete="off" placeholder="Tracking number"
        data-input="${esc(id)}" data-saved="${esc(p.trackingNumber || '')}" value="${esc(p.trackingNumber || '')}"${dis}>
      <button class="btn sm primary" style="display:none" data-act="save" data-id="${esc(id)}"${dis}>Save</button>
    </div>${err}`;
}

function cardHtml(p) {
  // Opens the landing page: by order when there is one, else by project (status only).
  const href = p.orderId ? `/prestige-download?id=${esc(p.orderId)}` : `/prestige-download?project=${esc(p.projectId)}`;
  return `<div class="draft-card sched-card" style="align-items:center;margin-bottom:.6rem;padding:24px" data-href="${href}" data-card="${esc(p.projectId)}">
    <div class="draft-card-main">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px">
        <span class="status-pill status-${esc(p.status)}">${esc(STATUS_TEXT[p.status] || p.status)}</span>
        ${p.rush ? '<span class="rush-badge">RUSH</span>' : ''}
      </div>
      <div class="draft-card-name" style="white-space:normal">${esc(p.eventName || p.name || 'Untitled')}</div>
      <div class="draft-card-meta">In-hand date: ${esc(formatDate(p.inHandDate))}</div>
      <div style="margin-top:6px"><span data-stop data-tracking style="display:inline-block">${trackingBlock(p)}</span></div>
    </div>
    <div class="draft-card-tools" style="flex-direction:column;align-items:flex-end;gap:.6rem;align-self:center">
      ${p.orderId && p.hasSummary
        ? `<span data-stop><button type="button" class="btn sm" data-act="summary" data-order="${esc(p.orderId)}"><i class="fa-solid fa-circle-arrow-down" aria-hidden="true"></i> Download PDF Summary</button></span>` : ''}
    </div>
  </div>`;
}

function render() {
  const shown = visibleProjects();
  document.getElementById('schedList').innerHTML = shown.length
    ? shown.map(cardHtml).join('')
    : `<div style="padding:2.5rem 1rem;text-align:center;color:var(--gray-400);font-size:14px">${
        projects.some(p => p.status === 'shipped') && !showShipped ? 'No open orders. Turn on “Show shipped” to see shipped ones.' : 'No orders to show.'}</div>`;
  document.getElementById('schedCount').textContent = `${shown.length} ${shown.length === 1 ? 'order' : 'orders'}`;
}

// A tile that stops matching the filters (e.g. just shipped while "Show shipped" is off) first
// confirms what happened in place, then fades out and collapses so the list closes up smoothly.
function exitCard(id, message) {
  const el = document.querySelector(`[data-card="${CSS.escape(id)}"]`);
  if (!el) { render(); return; }
  el.querySelector('[data-tracking]').innerHTML =
    `<span style="font-size:12px;font-weight:600;color:#2d9d5c"><i class="fa-solid fa-circle-check" aria-hidden="true"></i> ${esc(message)}</span>`;
  el.style.pointerEvents = 'none';
  setTimeout(() => {
    el.style.maxHeight = `${el.offsetHeight}px`;
    el.style.overflow = 'hidden';
    el.style.transition = 'opacity .4s ease, max-height .45s ease .15s, margin .45s ease .15s, padding .45s ease .15s, border-width .45s ease .15s';
    void el.offsetHeight; // commit the starting height before animating
    Object.assign(el.style, { opacity: '0', maxHeight: '0', marginBottom: '0', paddingTop: '0', paddingBottom: '0', borderWidth: '0' });
    let done = false;
    const finish = () => { if (!done) { done = true; render(); } };
    el.addEventListener('transitionend', e => { if (e.propertyName === 'max-height') finish(); });
    setTimeout(finish, 800); // fallback if transitionend never fires (e.g. reduced motion)
  }, 1300);
}

async function saveTracking(id, value) {
  const p = projects.find(x => x.projectId === id);
  const prev = trk.get(id) || {};
  if (!value && !p.trackingNumber) { trk.set(id, { mode: 'edit', error: 'Enter a tracking number first.' }); render(); return; }
  trk.set(id, { ...prev, busy: true, error: '' });
  render();
  try {
    const r = await setPrestigeScheduleTracking(key, id, value);
    p.trackingNumber = r.trackingNumber;
    p.status = r.status;
    trk.delete(id);
    if (isVisible(p)) render();
    else exitCard(id, 'Tracking saved · moved to Shipped');
  } catch (err) {
    trk.set(id, { mode: value ? 'edit' : undefined, error: err.message || 'Could not save. Please try again.' });
    render();
  }
}

// Blanking a saved number removes it (no confirmation).
const submitValue = (id, v) => saveTracking(id, v);

function onListClick(e) {
  const b = e.target.closest('[data-act]');
  if (!b) {
    // Tile click opens the landing page, except inside the tracking / PDF controls.
    const card = e.target.closest('[data-href]');
    if (card && !e.target.closest('[data-stop]')) window.location.href = card.dataset.href;
    return;
  }
  const id = b.dataset.id;
  const inputEl = () => document.querySelector(`[data-input="${CSS.escape(id)}"]`);
  switch (b.dataset.act) {
    case 'summary': {
      const label = b.innerHTML;
      b.disabled = true;
      prestigeSummaryUrl(b.dataset.order).then(r => {
        const a = document.createElement('a');
        a.href = r.url; a.download = '';
        document.body.appendChild(a); a.click(); a.remove();
        b.disabled = false;
      }).catch(err => {
        b.textContent = err.message || 'Could not download';
        setTimeout(() => { b.innerHTML = label; b.disabled = false; }, 2500);
      });
      break;
    }
    case 'add':
    case 'edit': trk.set(id, { mode: 'edit' }); render(); inputEl()?.focus(); break;
    case 'remove': saveTracking(id, ''); break;
    case 'save': submitValue(id, inputEl()?.value.trim() ?? ''); break;
  }
}

async function init() {
  if (!key) { app.innerHTML = wrap(invalid); return; }
  try {
    projects = await prestigeSchedule(key);
  } catch {
    app.innerHTML = wrap(invalid);
    return;
  }
  app.innerHTML = wrap(`
    <div class="project-name-row"><div class="project-name-input">Prestige Flag Order Line-up</div></div>
    <div style="display:flex;align-items:center;gap:.9rem;flex-wrap:wrap;margin:1.25rem 0 1rem">
      <input type="search" id="schedSearch" class="project-search" style="flex:1;min-width:180px;max-width:320px" placeholder="Search event or tracking #…">
      <select id="schedSort" class="project-search" style="width:220px" aria-label="Sort by">
        ${Object.entries(SORTS).map(([k, v]) => `<option value="${k}">Sort: ${esc(v.label)}</option>`).join('')}
      </select>
      <label class="sched-switch"><input type="checkbox" id="schedShipped" role="switch"><span class="sched-switch-track" aria-hidden="true"></span> Show shipped</label>
      <span id="schedCount" style="margin-left:auto;font-size:12px;color:var(--gray-400)"></span>
    </div>
    <div id="schedList"></div>`);
  document.getElementById('schedSort').addEventListener('change', e => { sortBy = e.target.value; render(); });
  document.getElementById('schedShipped').addEventListener('change', e => { showShipped = e.target.checked; render(); });
  document.getElementById('schedSearch').addEventListener('input', e => { query = e.target.value; render(); });
  const list = document.getElementById('schedList');
  list.addEventListener('click', onListClick);
  // Reveal Save only once the value differs from what's saved.
  list.addEventListener('input', e => {
    const input = e.target.closest('[data-input]');
    const save = input?.parentElement.querySelector('[data-act="save"]');
    if (save) save.style.display = input.value.trim() !== input.dataset.saved ? '' : 'none';
  });
  // Clicking away (or Escape) without changing anything closes the input back to the button / saved number.
  const closeIfUnchanged = input => {
    if (!input || input.disabled || input.value.trim() !== input.dataset.saved) return;
    trk.delete(input.dataset.input);
    render();
  };
  list.addEventListener('focusout', e => {
    const input = e.target.closest?.('[data-input]');
    if (input && input.isConnected) closeIfUnchanged(input);
  });
  list.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeIfUnchanged(e.target.closest?.('[data-input]'));
    const id = e.target.dataset?.input;
    if (e.key === 'Enter' && id && e.target.value.trim() !== e.target.dataset.saved) submitValue(id, e.target.value.trim());
  });
  render();
}

init();
