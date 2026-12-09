// Undo/redo wiring for the flag editor pages (flags.html and
// flags-variations.html). Each page calls setupFlagUndo() once, after S is
// hydrated, and routes its markDirty() through recordFlagChange().
//
// History is per page: the pages are separate documents, so navigating
// between them starts fresh, while a refresh resumes (see history.js).

import { S, normalizeLocks } from '../state.js';
import { createHistory, isReloadNavigation } from '../history.js';

// The design state saveFlagConfig persists. Excludes S.library (logos are
// uploaded/deleted outside design history), selection, zoom, status and
// feedback.
const FIELDS = [
  'flagId', 'colors', 'customColors', 'baseAssignment', 'variations',
  'logoLayout', 'gsTag', 'gsTagMode', 'gsTagColor', 'printSpec',
  'textLayers', 'imageLayers',
  'separateBack', 'backLogos', 'backTextLayers', 'backImageLayers',
  'frontLocked', 'backLocked',
];

let hist = null;
let commitTimer = null;
let saveTimer = null;

function capture() {
  const out = {};
  for (const k of FIELDS) out[k] = S[k];
  return out;
}

function syncButtons() {
  document.querySelectorAll('[data-flag-undo]').forEach(b => { b.disabled = !hist?.canUndo(); });
  document.querySelectorAll('[data-flag-redo]').forEach(b => { b.disabled = !hist?.canRedo(); });
}

// onRestore: the page's own re-render (rebuild whatever shows S).
// persist: the page's saveDraft, so an undo is saved like any other edit.
// canEdit: return false to disable undo/redo (e.g. a locked design).
export function setupFlagUndo({ onRestore, persist, canEdit = () => true }) {
  hist = createHistory({
    capture,
    // Keyed by page only (not project): a new project gets its id mid-session,
    // and history is only ever resumed on a reload of this same tab.
    storageKey: `flag-undo:${location.pathname}`,
    restore(snapshot) {
      for (const k of FIELDS) S[k] = snapshot[k];
      normalizeLocks();
      if (!S.variations.some(v => v.id === S.activeVarId)) S.activeVarId = S.variations[0]?.id || null;
      onRestore();
    },
    onChange: syncButtons,
  });
  hist.init({ resume: isReloadNavigation() });

  const run = (fn) => {
    if (!canEdit()) return;
    clearTimeout(commitTimer); // flush any not-yet-recorded edit first
    hist.commit('edit');
    if (fn()) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => persist?.().catch?.(() => {}), 400);
    }
  };
  window.flagUndo = () => run(() => hist.undo());
  window.flagRedo = () => run(() => hist.redo());

  document.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== 'z') return;
    // Leave native text undo alone while typing in a field.
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) {
      if (!(t.tagName === 'INPUT' && /^(color|range|checkbox|radio|button)$/.test(t.type))) return;
    }
    e.preventDefault();
    if (e.shiftKey) window.flagRedo(); else window.flagUndo();
  });

  syncButtons();
}

// Call wherever the page's markDirty() is called. Deferred one tick so a
// mutation that follows the markDirty() call in the same handler is included.
export function recordFlagChange() {
  if (!hist || hist.isApplying()) return;
  clearTimeout(commitTimer);
  commitTimer = setTimeout(() => hist.commit('edit'), 0);
}

// HTML for the buttons, placed beside the zoom readout by canvas-panel.js.
export const UNDO_REDO_HTML = `
  <span class="canvas-undo-redo">
    <button class="canvas-undo-btn" type="button" data-flag-undo onclick="flagUndo()" title="Undo (⌘Z)" aria-label="Undo" disabled><i class="fa-solid fa-rotate-left" aria-hidden="true"></i></button>
    <button class="canvas-undo-btn" type="button" data-flag-redo onclick="flagRedo()" title="Redo (⌘⇧Z)" aria-label="Redo" disabled><i class="fa-solid fa-rotate-right" aria-hidden="true"></i></button>
  </span>`;
