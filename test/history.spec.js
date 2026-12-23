import { test, expect } from '@playwright/test';
import { createHistory } from '../src/history.js';

// Pure-logic tests (no browser) for the undo/redo stack.
function make(opts = {}) {
  const state = { n: 0, list: [] };
  let t = 0;
  const h = createHistory({
    capture: () => ({ n: state.n, list: state.list }),
    restore: (s) => { state.n = s.n; state.list = s.list; },
    now: () => t,
    ...opts,
  });
  h.init();
  return { state, h, tick: (ms) => { t += ms; } };
}

test('undo/redo walk the stack', () => {
  const { state, h } = make();
  state.n = 1; h.commit();
  state.n = 2; h.commit();
  expect(h.undo()).toBe(true); expect(state.n).toBe(1);
  expect(h.undo()).toBe(true); expect(state.n).toBe(0);
  expect(h.undo()).toBe(false);
  expect(h.redo()).toBe(true); expect(state.n).toBe(1);
  expect(h.redo()).toBe(true); expect(state.n).toBe(2);
  expect(h.canRedo()).toBe(false);
});

test('a new commit clears redo', () => {
  const { state, h } = make();
  state.n = 1; h.commit();
  h.undo();
  state.n = 5; h.commit();
  expect(h.canRedo()).toBe(false);
});

test('no-op commit records nothing', () => {
  const { h } = make();
  expect(h.commit()).toBe(false);
  expect(h.canUndo()).toBe(false);
});

test('same-key commits inside the window coalesce; outside or different key do not', () => {
  const { state, h, tick } = make();
  state.n = 1; h.commit('drag'); tick(100);
  state.n = 2; h.commit('drag'); tick(100);
  state.n = 3; h.commit('drag');
  h.undo(); expect(state.n).toBe(0); // one step for the whole drag
  h.redo();
  tick(5000); state.n = 4; h.commit('drag');
  h.undo(); expect(state.n).toBe(3);
  state.n = 5; h.commit('a'); state.n = 6; h.commit('b');
  h.undo(); expect(state.n).toBe(5);
});

test('snapshots are isolated from later mutation of nested state', () => {
  const { state, h } = make();
  state.list = [1]; h.commit();
  state.list.push(2); h.commit();
  h.undo(); expect(state.list).toEqual([1]);
  h.undo(); expect(state.list).toEqual([]);
});

test('limit drops the oldest step', () => {
  const { state, h } = make({ limit: 3 });
  for (let i = 1; i <= 6; i++) { state.n = i; h.commit(); }
  let steps = 0; while (h.undo()) steps++;
  expect(steps).toBe(3);
  expect(state.n).toBe(3);
});

test('commits made while restoring are ignored', () => {
  const state = { n: 0 };
  const h = createHistory({
    capture: () => ({ n: state.n }),
    restore: (s) => { state.n = s.n; h.commit(); }, // a re-render that calls markDirty
  });
  h.init();
  state.n = 1; h.commit();
  h.undo();
  expect(h.canRedo()).toBe(true);
  expect(h.canUndo()).toBe(false);
});
