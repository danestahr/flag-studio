import './icons.js';
import { prestigeDownload, logPrestigeDownloadEvent, prestigeSummaryUrl, setPrestigeTracking } from './supabase.js';
import { STATUS_LABEL } from './status-labels.js';
import { trackingLinkHtml } from './dom-utils.js';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const formatSize = bytes => `${(bytes / 1048576).toFixed(1)} MB`;

// Same labels as the project overview (status-labels.js + its 'Submitted'
// override); sent_to_print reads as Approved since Prestige is the one receiving it.
const statusKey = st => (st === 'sent_to_print' ? 'approved' : st);
// 'shipped' keeps its own colour/label (Prestige's tracking number was saved).
const statusLabel = st => (st === 'submitted' ? 'Submitted' : st === 'sent_to_print' ? 'Ordered' : STATUS_LABEL[statusKey(st)] || st);

// in_hand_date is a plain date (no time) - parse as local so it doesn't shift a day.
const formatDate = ymd => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

const formatStamp = iso => new Date(iso).toLocaleString('en-US', {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
});

const qs = new URLSearchParams(window.location.search);
// ?id=<order id> (emailed link) or ?project=<project id> (from the line-up page; may have no order yet).
const id = qs.get('id');
const projectParam = qs.get('project');
const ref = id ? id : { projectId: projectParam };
const app = document.getElementById('dlApp');
const wrap = inner => `<div class="landing-main" style="max-width:520px">${inner}</div>`;

// The version currently on screen, and whether a download is in flight (a
// refresh must never wipe the tile mid-download).
let current = null;
let busy = false;

async function init(preloaded) {
  let o = preloaded;
  try {
    o ??= await prestigeDownload(ref);
  } catch {
    app.innerHTML = wrap(`<div class="project-name-input">Link not valid</div>
      <p style="margin-top:1rem">This download link isn't valid. Email <a href="mailto:design@gsds.space">design@gsds.space</a> and we'll sort it out.</p>`);
    return;
  }
  current = o.versionId;
  const approvedStamp = o.approvedAt && formatStamp(o.approvedAt);
  const approver = o.approvedByName || o.approvedByEmail
    ? `Approved by ${esc(o.approvedByName || '')}${o.approvedByEmail ? ` (${esc(o.approvedByEmail)})` : ''}`
    : '';
  app.innerHTML = wrap(`
    <div id="dlBanner" style="display:none;align-items:center;justify-content:space-between;gap:1rem;margin-bottom:1rem;padding:.7rem 1rem;border-radius:var(--r);background:var(--accent-tint);color:var(--accent);font-size:13px;font-weight:500">
      <span>A newer version of this order is available.</span>
      <button type="button" class="btn sm primary" id="dlRefresh"><i class="fa-solid fa-arrow-rotate-right" aria-hidden="true"></i> Refresh</button>
    </div>
    <div class="project-name-row">
      <div class="project-name-input">Prestige Flag Print Files</div>
    </div>
    <div class="tool-card" style="margin-top:1.5rem">
      <div>
        <div class="tool-card-name" style="margin-bottom:2px">${esc(o.project)}</div>
        ${o.creator ? `<div style="font-size:12px;color:var(--gray-400)">Created by ${esc(o.creator)}</div>` : ''}
      </div>
      <div>
        ${o.flagCount != null ? `<div class="tool-card-stats">${o.flagCount} ${o.flagCount === 1 ? 'Flag' : 'Flags'}</div>` : ''}
        ${o.inHandDate ? `<div class="tool-card-stats" style="margin-top:2px">In-Hand Date: ${esc(formatDate(o.inHandDate))}</div>` : ''}
      </div>
      <div class="status-block status-${esc(statusKey(o.status || 'draft'))}" id="dlStatusBlock"${o.status ? '' : ' style="display:none"'}>
        <div class="status-block-label">Status</div>
        <div class="status-block-value" id="dlStatusValue">${esc(o.status ? statusLabel(o.status) : '')}</div>
      </div>
      ${approver ? `<div style="font-size:12px;color:var(--gray-400)">${approver}${approvedStamp ? `<br>${esc(approvedStamp)}` : ''}</div>` : ''}
      <hr class="tool-card-divider">
      ${!o.orderId ? `<div style="font-size:13px;color:var(--gray-500)">The print files aren't ready yet. They'll be emailed to you when this order is sent.</div>` : `<div class="status-block-label" style="margin:0 0 -.6rem">Art Files</div>
      <div style="display:flex;flex-direction:column;gap:.85rem;padding:1rem 1.1rem;border-radius:var(--r);border:1.5px solid var(--gray-100);background:var(--gray-100)">
        <div style="display:flex;align-items:center;gap:1rem">
          <div id="dlIcon" style="font-size:30px;line-height:1;color:var(--accent)"><i class="fa-solid fa-file-zipper" aria-hidden="true"></i></div>
          <div style="min-width:0;flex:1">
            <div style="font-size:14px;font-weight:600;overflow-wrap:anywhere">${esc(o.filename)}</div>
            <div style="font-size:12px;color:var(--gray-500);margin-top:2px">${formatSize(o.sizeBytes)} · ZIP archive</div>
            ${o.generatedAt ? `<div style="font-size:12px;color:var(--gray-500);margin-top:2px">Files generated: ${esc(formatStamp(o.generatedAt))}</div>` : ''}
            <div id="dlDone" hidden style="font-size:12px;font-weight:600;color:var(--gray-500);margin-top:4px">
              <span id="dlDoneLabel"></span><span id="dlAgainWrap"> <span aria-hidden="true" style="color:var(--gray-300);margin:0 .35rem">|</span>
              <button type="button" id="dlAgain" style="background:none;border:none;padding:0;font:inherit;color:var(--accent);cursor:pointer;text-decoration:underline">Download again</button></span>
            </div>
          </div>
        </div>
        <button class="btn primary block" id="dlBtn"><i class="fa-solid fa-circle-arrow-down" aria-hidden="true"></i> Download</button>
        ${o.hasSummary ? `<button class="btn block" id="dlSummaryBtn"><i class="fa-solid fa-file-pdf" aria-hidden="true"></i> Download Order Summary (PDF)</button>` : ''}
      </div>
      <div id="dlStatus" hidden style="font-size:12px;color:var(--gray-400)"></div>
      <hr class="tool-card-divider">
      <div class="status-block-label" style="margin:0 0 -.6rem">Tracking Number</div>
      <div id="trkBox" style="display:flex;flex-direction:column;gap:.6rem"></div>`}
    </div>`);
  document.getElementById('dlRefresh').addEventListener('click', () => { if (!busy) init(pending); });
  if (!o.orderId) return; // nothing to download or track until an order is sent
  const btn = document.getElementById('dlBtn');
  const status = document.getElementById('dlStatus');
  const icon = document.getElementById('dlIcon');
  const done = document.getElementById('dlDone');
  const doneLabel = document.getElementById('dlDoneLabel');
  const againWrap = document.getElementById('dlAgainWrap');
  const iconHtml = icon.innerHTML;
  const startDownload = async () => {
    // Chrome/Edge: open the native Save dialog first (must happen inside the
    // click), then stream the file straight into the chosen location. Other
    // browsers fall back to a normal hidden-link download.
    let handle = null;
    if (window.showSaveFilePicker) {
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: o.filename,
          types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }],
        });
      } catch (err) {
        if (err.name === 'AbortError') return; // user cancelled the dialog
        handle = null;
      }
    }
    // Progress shows in the tile (spinner where the file icon is), not on the button.
    status.textContent = ''; status.hidden = true;
    btn.style.display = 'none'; // .btn's display beats [hidden], so hide via style
    icon.innerHTML = '<div class="spinner-sm dl-spinner" role="status" aria-label="Downloading"></div>';
    icon.style.color = 'var(--accent)';
    doneLabel.textContent = 'Downloading…';
    againWrap.hidden = true;
    done.hidden = false;
    // A download only counts (prestige_downloads) once the whole file has been
    // fetched; any failure is reported with the stage it died in.
    let stage = 'sign';
    let servedId = o.orderId; // the order the signed URL is actually for
    busy = true;
    try {
      const r = await prestigeDownload(ref, true);
      servedId = r.orderId;
      stage = 'fetch';
      const res = await fetch(r.url);
      if (!res.ok) throw new Error(`Download failed (${res.status}). Please try again.`);
      if (handle) {
        // Chrome/Edge: stream straight to the chosen file.
        if (!res.body) throw new Error('Download failed. Please try again.');
        stage = 'write';
        await res.body.pipeTo(await handle.createWritable());
      } else {
        // Other browsers: pull the whole file into memory first so we know it
        // actually arrived, then hand it to the browser as a normal save.
        const blob = await res.blob();
        stage = 'write';
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = o.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(href), 60000);
      }
      await logPrestigeDownloadEvent(servedId, 'complete');
      icon.innerHTML = '<i class="fa-solid fa-file-circle-check" aria-hidden="true"></i>';
      icon.style.color = '#86E99A';
      doneLabel.textContent = 'Download complete';
      againWrap.hidden = false; // "Download again" lives in the status line, not a button
      status.hidden = false;
      status.textContent = 'We’ve let GolfStatus know you have the print files.';
    } catch (err) {
      logPrestigeDownloadEvent(servedId, 'error', { stage, message: `${err.name}: ${err.message}` });
      // pipeTo can fail mid-stream (network drop) after the save dialog; a failed
      // sign/log call surfaces the function's own message.
      status.hidden = false;
      status.textContent = err.name === 'TypeError'
        ? 'The download was interrupted. Please try again.'
        : `${err.message || 'Download failed.'} If it keeps happening, email design@gsds.space.`;
      icon.innerHTML = iconHtml;
      done.hidden = true;
      btn.style.display = '';
    } finally {
      busy = false;
      checkForNewVersion(); // surface a version that landed mid-download
    }
  };
  wireSummary();
  renderTracking(o.trackingNumber);
  btn.addEventListener('click', startDownload);
  document.getElementById('dlAgain').addEventListener('click', startDownload);
}

// Order Summary PDF: fetch a fresh short-lived signed URL per click and let the browser save it.
function wireSummary() {
  const sBtn = document.getElementById('dlSummaryBtn');
  if (!sBtn) return;
  sBtn.addEventListener('click', async () => {
    const label = sBtn.innerHTML;
    sBtn.disabled = true;
    try {
      const r = await prestigeSummaryUrl(ref);
      const a = document.createElement('a');
      a.href = r.url;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      const st = document.getElementById('dlStatus');
      st.hidden = false;
      st.textContent = `${err.message || 'Could not download the summary.'} If it keeps happening, email design@gsds.space.`;
    } finally {
      sBtn.disabled = false;
      sBtn.innerHTML = label;
    }
  });
}

// Tracking number box. Saving (or editing) one marks the order Shipped; removing it puts the
// order back to Ordered. All of that, and the Pipedrive update, happens server-side.
const TRK_INPUT = 'class="project-search" style="flex:1;min-width:0" maxlength="100" autocomplete="off"';
function renderTracking(saved, { editing = false, error = '' } = {}) {
  const box = document.getElementById('trkBox');
  if (!box) return;
  const errHtml = error ? `<div style="font-size:12px;color:#c0392b">${esc(error)}</div>` : '';
  if (saved && !editing) {
    box.innerHTML = `<div style="display:flex;align-items:center;gap:.6rem;flex-wrap:wrap">
           <span style="color:#2d9d5c;font-size:13px;font-weight:600"><i class="fa-solid fa-circle-check" aria-hidden="true"></i> Saved</span>
           <span style="font-size:14px;font-weight:600;overflow-wrap:anywhere">${trackingLinkHtml(saved)}</span>
           <button type="button" class="draft-card-delete" id="trkEdit" title="Edit tracking number" aria-label="Edit tracking number"><i class="fa-solid fa-pen" aria-hidden="true"></i></button>
           <button type="button" class="draft-card-delete" id="trkRemove" title="Remove tracking number" aria-label="Remove tracking number"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>
         </div>${errHtml}`;
    box.querySelector('#trkEdit')?.addEventListener('click', () => renderTracking(saved, { editing: true }));
    box.querySelector('#trkRemove')?.addEventListener('click', () => submitTracking('', saved)); // removes right away, no confirmation
    return;
  }
  box.innerHTML = `<div style="display:flex;gap:.5rem">
      <input type="text" id="trkInput" ${TRK_INPUT} placeholder="Enter tracking number" value="${esc(saved || '')}">
      <button class="btn primary" id="trkSave">Save</button>
      ${saved ? '<button class="btn" id="trkCancel">Cancel</button>' : ''}
    </div>${errHtml}`;
  const input = box.querySelector('#trkInput');
  input.focus();
  const save = () => submitTracking(input.value.trim(), saved);
  box.querySelector('#trkSave').addEventListener('click', save);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') save(); });
  box.querySelector('#trkCancel')?.addEventListener('click', () => renderTracking(saved));
}

async function submitTracking(value, previous) {
  const box = document.getElementById('trkBox');
  // Blank on a fresh entry is nothing to save; blank over a saved number is a removal.
  if (!value && !previous) { renderTracking(previous, { error: 'Enter a tracking number first.' }); return; }
  box.querySelectorAll('button, input').forEach(el => { el.disabled = true; });
  try {
    const m = await setPrestigeTracking(ref, value);
    const block = document.getElementById('dlStatusBlock');
    const val = document.getElementById('dlStatusValue');
    if (block && val && m.status) {
      block.className = `status-block status-${statusKey(m.status)}`;
      block.style.display = '';
      val.textContent = statusLabel(m.status);
    }
    renderTracking(m.trackingNumber);
  } catch (err) {
    renderTracking(previous, { editing: !!value, error: err.message || 'Could not save. Please try again.' });
  }
}

// Cheap metadata poll: if the link now resolves to a different order than the
// one on screen, offer a refresh (re-render in place; the link itself never changes).
let pending = null;
async function checkForNewVersion() {
  if (!current) return;
  try {
    const m = await prestigeDownload(ref);
    if (m.versionId === current) return;
    pending = m;
    const banner = document.getElementById('dlBanner');
    if (banner) banner.style.display = 'flex'; // inline display:flex above would beat [hidden]
  } catch { /* transient - try again next tick */ }
}

if (!id && !projectParam) {
  app.innerHTML = wrap('<div class="project-name-input">Link not valid</div>');
} else {
  init().then(() => {
    setInterval(checkForNewVersion, 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForNewVersion(); });
  });
}
