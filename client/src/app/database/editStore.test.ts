import { describe, it, expect, vi } from 'vitest';
import { addRow, NO_EDITS, pendingCount } from './editModel.js';
import { EditStore } from './editStore.js';

describe('EditStore', () => {
  it('starts empty: no edits, not submitting, no failure', () => {
    expect(new EditStore().getSnapshot()).toEqual({ pending: NO_EDITS, submitting: false, failure: null });
  });

  it('update applies the change, notifies and clears the failure', () => {
    const s = new EditStore();
    s.setFailure({ change: 0, message: 'Duplicate entry' });
    const fn = vi.fn();
    s.subscribe(fn);
    s.update((p) => addRow(p, 'n1'));
    expect(pendingCount(s.getSnapshot().pending)).toBe(1);
    expect(s.getSnapshot().failure).toBeNull();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('an update that changes nothing keeps the snapshot and does not notify', () => {
    const s = new EditStore();
    const before = s.getSnapshot();
    const fn = vi.fn();
    s.subscribe(fn);
    s.update((p) => p);
    expect(s.getSnapshot()).toBe(before);
    expect(fn).not.toHaveBeenCalled();
  });

  it('setSubmitting and setFailure notify; unsubscribe stops it', () => {
    const s = new EditStore();
    const fn = vi.fn();
    const off = s.subscribe(fn);
    s.setSubmitting(true);
    expect(s.getSnapshot().submitting).toBe(true);
    s.setFailure({ change: null, message: 'Lock wait timeout' });
    expect(s.getSnapshot().failure).toEqual({ change: null, message: 'Lock wait timeout' });
    expect(fn).toHaveBeenCalledTimes(2);
    off();
    s.setSubmitting(false);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('reset: no edits, not submitting, no failure', () => {
    const s = new EditStore();
    s.update((p) => addRow(p, 'n1'));
    s.setSubmitting(true);
    s.setFailure({ change: 0, message: 'x' });
    s.reset();
    expect(s.getSnapshot()).toEqual({ pending: NO_EDITS, submitting: false, failure: null });
  });

  it('saved resets and reports the write', () => {
    const onSaved = vi.fn();
    const s = new EditStore(onSaved);
    s.update((p) => addRow(p, 'n1'));
    s.saved();
    expect(pendingCount(s.getSnapshot().pending)).toBe(0);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('refuses edits while submitting', () => {
    const s = new EditStore();
    s.update((p) => addRow(p, 'n1'));
    const before = s.getSnapshot().pending;
    s.setSubmitting(true);
    s.update((p) => addRow(p, 'n2'));
    expect(s.getSnapshot().pending).toBe(before);
    s.setSubmitting(false);
    s.update((p) => addRow(p, 'n2'));
    expect(s.getSnapshot().pending.added).toHaveLength(2);
  });

  it('saved after dispose still reports the write (a Submit applied after its tab closed)', () => {
    const onSaved = vi.fn();
    const s = new EditStore(onSaved);
    s.update((p) => addRow(p, 'n1'));
    s.dispose();
    expect(s.isDisposed()).toBe(true);
    s.saved();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(s.getSnapshot()).toEqual({ pending: NO_EDITS, submitting: false, failure: null });
  });

  it('a disposed store is empty and ignores every later change', () => {
    const s = new EditStore();
    s.update((p) => addRow(p, 'n1'));
    const fn = vi.fn();
    s.subscribe(fn);
    s.dispose();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(pendingCount(s.getSnapshot().pending)).toBe(0);
    s.update((p) => addRow(p, 'n2'));
    s.setSubmitting(true);
    s.setFailure({ change: 0, message: 'x' });
    expect(s.getSnapshot()).toEqual({ pending: NO_EDITS, submitting: false, failure: null });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
