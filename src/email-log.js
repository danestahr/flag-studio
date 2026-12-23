import './landing.css';
import './icons.js';
import { requireAuth, isStaffOrAdmin } from './auth.js';
import { loadEmailLog } from './supabase.js';
import { esc } from './dom-utils.js';

const session = await requireAuth();
// UI-convenience gate only - email_log's RLS is what keeps non-staff out.
if (!(await isStaffOrAdmin(session))) window.location.href = '/';

const KIND_LABEL = {
  'order-started': 'Order started (customer)',
  'order-started-notification': 'Order started (team)',
  'order-confirmation': 'Order confirmation (customer)',
  'order-notification': 'New order (team)',
  'logo-upload-notification': 'Logos uploaded (team)',
  'proof-ready': 'Proof ready (customer)',
  'review-decision': 'Proof decision (team)',
  'approval-confirmation': 'Approval confirmation',
  'print-sheet-ready': 'Print sheet link',
  'draft-removal-warning': 'Draft removal warning',
  'prestige-order': 'Prestige order',
  'prestige-downloaded': 'Prestige downloaded (team)',
  'prestige-download-error': 'Prestige download error (team)',
  'prestige-delivery-alert': 'Prestige delivery alert (team)',
};
function kindLabel(kind) {
  if (KIND_LABEL[kind]) return KIND_LABEL[kind];
  const reminder = kind.match(/^approval-reminder-(\d+)$/);
  if (reminder) return `Approval reminder, ${reminder[1]} days (customer)`;
  const report = kind.match(/^prestige-order-(\w+)$/);
  if (report) return `Prestige order: ${report[1]} report`;
  return kind;
}

const DELIVERY = {
  delivered: ['Delivered', 'elog-ok'],
  deferred: ['Delayed, retrying', 'elog-bad'],
  bounced: ['Bounced', 'elog-bad'],
  dropped: ['Dropped', 'elog-bad'],
  blocked: ['Blocked', 'elog-bad'],
};
function statusCell(row) {
  if (row.status === 'failed') return ['Failed to send', 'elog-bad', row.error];
  const [label, cls] = DELIVERY[row.delivery_status] ?? ['Sent', ''];
  return [label, cls, row.delivery_detail];
}

const searchEl = document.getElementById('elogSearch');
const kindEl = document.getElementById('elogKind');
const refreshBtn = document.getElementById('elogRefresh');
const rowsEl = document.getElementById('elogRows');
const countEl = document.getElementById('elogCount');
const errEl = document.getElementById('elogError');

let rows = [];
let limit = 0;

function render() {
  const q = searchEl.value.trim().toLowerCase();
  const visible = rows.filter(r =>
    (!kindEl.value || r.kind === kindEl.value)
    && (!q || `${r.recipient} ${r.projectName}`.toLowerCase().includes(q)));
  rowsEl.innerHTML = visible.map(r => {
    const [label, cls, detail] = statusCell(r);
    const project = r.projectName
      ? `<a href="/project?project=${encodeURIComponent(r.project_id)}">${esc(r.projectName)}</a>`
      : '—';
    return `<tr>
      <td style="white-space:nowrap">${esc(new Date(r.created_at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }))}</td>
      <td>${esc(kindLabel(r.kind))}</td>
      <td>${project}</td>
      <td>${esc(r.recipient)}</td>
      <td><span class="${cls}">${label}</span>${detail ? `<div class="elog-detail">${esc(detail.slice(0, 300))}</div>` : ''}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="5">No emails match.</td></tr>';
  countEl.textContent = `Showing ${visible.length} of ${rows.length === limit ? `the latest ${rows.length}` : rows.length} emails`;
}

async function refresh() {
  refreshBtn.disabled = true;
  refreshBtn.textContent = 'Refreshing…';
  errEl.style.display = 'none';
  try {
    ({ rows, limit } = await loadEmailLog());
    const selected = kindEl.value;
    const kinds = [...new Set(rows.map(r => r.kind))].sort((a, b) => kindLabel(a).localeCompare(kindLabel(b)));
    kindEl.innerHTML = '<option value="">All email types</option>'
      + kinds.map(k => `<option value="${esc(k)}">${esc(kindLabel(k))}</option>`).join('');
    kindEl.value = kinds.includes(selected) ? selected : '';
    render();
  } catch (err) {
    console.error('Failed to load email log', err);
    errEl.textContent = 'Could not load the email log. Please try again.';
    errEl.style.display = '';
  } finally {
    refreshBtn.disabled = false;
    refreshBtn.textContent = 'Refresh';
  }
}

searchEl.addEventListener('input', render);
kindEl.addEventListener('change', render);
refreshBtn.addEventListener('click', refresh);
refresh();
