// Snapshot-based undo/redo. Generic: knows nothing about flags — the caller
// supplies capture() (returns a JSON-serializable snapshot of the design
// state) and restore(snapshot) (writes it back in place and re-renders).
//
// Persistence: the stack is mirrored to sessionStorage so it survives a page
// refresh, but it is only *resumed* when the page load was a reload — a normal
// navigation (e.g. flags.html → flags-variations.html) starts fresh. See
// isReloadNavigation().

export function isReloadNavigation() {
  try {
    const nav = performance.getEntriesByType('navigation')[0];
    return nav?.type === 'reload';
  } catch { return false; }
}

export function createHistory({
  capture,
  restore,
  storageKey = null,   // sessionStorage key; null = in-memory only
  limit = 50,
  coalesceMs = 600,    // same-key commits within this window merge into one step
  onChange = () => {},
  now = () => Date.now(),
}) {
  let past = [];       // older snapshots (JSON strings), oldest first
  let future = [];     // snapshots undone, most recently undone last
  let present = null;  // JSON string of the current state
  let lastKey = null;
  let lastAt = 0;
  let applying = false; // true while restore() runs, so its mutations aren't recorded

  const snap = () => JSON.stringify(capture());

  function persist() {
    if (!storageKey) return;
    try {
      let p = past;
      // Quota: drop oldest entries until it fits.
      for (;;) {
        try {
          sessionStorage.setItem(storageKey, JSON.stringify({ past: p, present, future }));
          return;
        } catch (e) {
          if (!p.length) { sessionStorage.removeItem(storageKey); return; }
          p = p.slice(Math.ceil(p.length / 2));
        }
      }
    } catch { /* storage unavailable — in-memory only */ }
  }

  function notify() { persist(); onChange(api); }

  const api = {
    // Call once the design has finished loading. `resume` should be
    // isReloadNavigation() in production.
    init({ resume = false } = {}) {
      past = []; future = []; lastKey = null;
      present = snap();
      if (storageKey) {
        if (resume) {
          try {
            const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
            if (saved && Array.isArray(saved.past) && Array.isArray(saved.future) && typeof saved.present === 'string') {
              past = saved.past; future = saved.future;
              // The reloaded design (from the server) may differ from where the
              // stack left off (an edit that hadn't autosaved yet). Treat that
              // as one more step so undo returns to the saved stack.
              if (saved.present !== present) { past.push(saved.present); future = []; }
            }
          } catch { /* corrupt entry — start fresh */ }
        } else {
          try { sessionStorage.removeItem(storageKey); } catch {}
        }
      }
      notify();
    },

    // Record the current state as a new undo step. With a `key`, repeated
    // commits with the same key inside coalesceMs fold into one step (drags,
    // typing, color scrubbing). No-op if nothing actually changed.
    commit(key = null) {
      if (applying || present === null) return false;
      const next = snap();
      if (next === present) return false;
      const t = now();
      const merge = key && key === lastKey && t - lastAt < coalesceMs && past.length > 0;
      if (!merge) {
        past.push(present);
        if (past.length > limit) past.shift();
      }
      present = next;
      future = [];
      lastKey = key; lastAt = t;
      notify();
      return true;
    },

    undo() {
      if (!past.length) return false;
      future.push(present);
      present = past.pop();
      lastKey = null;
      applyPresent();
      return true;
    },

    redo() {
      if (!future.length) return false;
      past.push(present);
      present = future.pop();
      lastKey = null;
      applyPresent();
      return true;
    },

    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    isApplying: () => applying,
    clear() { past = []; future = []; lastKey = null; present = snap(); notify(); },
  };

  function applyPresent() {
    applying = true;
    try { restore(JSON.parse(present)); }
    finally { applying = false; }
    notify();
  }

  return api;
}
