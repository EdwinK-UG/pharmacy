import { describe, expect, it } from 'vitest';
import { approverMustClear, usableCarriedApprover } from './approver.js';

describe('a carried approver never survives a user switch (M10 review carry-over)', () => {
  it('clears when the signed-in user changes, on lock, and on unlock as someone else', () => {
    expect(approverMustClear(undefined, 'usr-cash-1')).toBe(false); // first render
    expect(approverMustClear('usr-cash-1', 'usr-cash-1')).toBe(false);
    expect(approverMustClear('usr-cash-1', 'usr-cash-2')).toBe(true); // PIN switch
    expect(approverMustClear('usr-cash-1', null)).toBe(true); // lock / switch picker
    expect(approverMustClear(null, 'usr-cash-2')).toBe(true); // unlock as someone else
  });

  it('never uses the acting person as their own approver', () => {
    expect(usableCarriedApprover('usr-mgr', 'usr-cash-1')).toBe('usr-mgr');
    expect(usableCarriedApprover('usr-mgr', 'usr-mgr')).toBeNull();
    expect(usableCarriedApprover('usr-mgr', null)).toBeNull();
    expect(usableCarriedApprover(null, 'usr-cash-1')).toBeNull();
  });
});
