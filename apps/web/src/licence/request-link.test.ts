import { describe, expect, it } from 'vitest';
import { activationRequestUrl } from './request-link.js';

describe('activationRequestUrl', () => {
  it('puts the code in the fragment of the site page, never in the query', () => {
    const url = activationRequestUrl('DAWA-REQ-abc_DEF-123');
    expect(url).toBe('https://dawatill.app/activate/#code=DAWA-REQ-abc_DEF-123');
    expect(new URL(url).search).toBe('');
  });
  it('drops whitespace the textarea may have added', () => {
    expect(activationRequestUrl(' DAWA-REQ-ab\n cd ')).toBe(
      'https://dawatill.app/activate/#code=DAWA-REQ-abcd',
    );
  });
});
