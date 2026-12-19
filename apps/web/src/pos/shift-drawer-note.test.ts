import { expect, it } from 'vitest';
import { NO_SHIFT_PAYMENT_MESSAGE, SHIFT_DRAWER_NOTE } from './shift-drawer-note.js';

it('explains the per-device shift on opening and when a sale needs a shift', () => {
  expect(SHIFT_DRAWER_NOTE).toBe('Each device has its own shift and cash drawer.');
  expect(NO_SHIFT_PAYMENT_MESSAGE).toContain('Open a shift before taking payment');
  expect(NO_SHIFT_PAYMENT_MESSAGE).toContain(SHIFT_DRAWER_NOTE);
});
