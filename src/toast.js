// Reusable toast notifications, bottom-center.
//
//   import { toast } from './toast.js';
//   toast.success('Updated with the latest design.');
//   toast.success('Proof sent', { message: 'Emailed to the customer.', duration: 5000 });
//   toast.error('Could not refresh');
//   toast.show({ type: 'info', title: '…', icon: 'fa-solid fa-bell' });
//
// Options: type ('success'|'error'|'info'), title, message, duration (ms;
// 0 = stay until dismissed), icon (Font Awesome classes), dismissible.
// Hovering pauses the auto-hide timer and the progress bar. To add a new
// type, add an entry to TYPES and a `.toast-<type>` accent rule in toast.css.
import './toast.css';

const TYPES = {
  success: { icon: 'fa-solid fa-circle-check', role: 'status' },
  error:   { icon: 'fa-solid fa-circle-exclamation', role: 'alert' },
  info:    { icon: 'fa-solid fa-circle-info', role: 'status' },
};
const DEFAULTS = { type: 'success', duration: 3000, dismissible: true };
const MAX_VISIBLE = 3;

let region = null;
function getRegion() {
  if (region && document.body.contains(region)) return region;
  region = document.createElement('div');
  region.className = 'toast-region';
  region.setAttribute('aria-live', 'polite');
  document.body.appendChild(region);
  return region;
}

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = text; // textContent: callers may pass untrusted strings
  return n;
}

function dismiss(node) {
  if (!node || node.dataset.closing) return;
  node.dataset.closing = '1';
  clearTimeout(node._timer);
  node.classList.remove('toast-in');
  node.classList.add('toast-out');
  setTimeout(() => node.remove(), 220);
}

function show(opts = {}) {
  const o = { ...DEFAULTS, ...(typeof opts === 'string' ? { title: opts } : opts) };
  const type = TYPES[o.type] ? o.type : 'success';
  const root = getRegion();

  const node = el('div', `toast toast-${type}`);
  node.setAttribute('role', TYPES[type].role);
  node.style.setProperty('--toast-duration', `${o.duration}ms`);

  const icon = el('i', `toast-icon ${o.icon || TYPES[type].icon}`);
  icon.setAttribute('aria-hidden', 'true');
  const body = el('div', 'toast-body');
  if (o.title) body.appendChild(el('div', 'toast-title', o.title));
  if (o.message) body.appendChild(el('div', 'toast-message', o.message));
  node.append(icon, body);

  if (o.dismissible) {
    const close = el('button', 'toast-close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss');
    close.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
    close.addEventListener('click', () => dismiss(node));
    node.appendChild(close);
  }

  if (o.duration > 0) {
    node.appendChild(el('div', 'toast-progress'));
    // Hide when the progress bar finishes; hover pauses both bar and timer
    // because they're the same animation.
    node.querySelector('.toast-progress').addEventListener('animationend', () => dismiss(node));
  }

  root.appendChild(node);
  // Cap the stack: drop the oldest.
  const live = [...root.querySelectorAll('.toast:not([data-closing])')];
  live.slice(0, Math.max(0, live.length - MAX_VISIBLE)).forEach(dismiss);

  requestAnimationFrame(() => node.classList.add('toast-in'));
  return { dismiss: () => dismiss(node) };
}

export const toast = {
  show,
  success: (title, opts = {}) => show({ ...opts, type: 'success', title }),
  error:   (title, opts = {}) => show({ duration: 5000, ...opts, type: 'error', title }),
  info:    (title, opts = {}) => show({ ...opts, type: 'info', title }),
};
