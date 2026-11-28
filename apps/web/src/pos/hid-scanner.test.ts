import { describe, expect, it } from 'vitest';
import { GS1_FNC1, isGroupSeparatorKey, mapGroupSeparatorSubstitute } from './hid-scanner.js';

describe('GS1 group separator mapping for HID scanners', () => {
  it('recognises Ctrl+], keyCode 29 and the raw GS character', () => {
    expect(isGroupSeparatorKey({ key: ']', ctrlKey: true })).toBe(true);
    expect(isGroupSeparatorKey({ key: 'Unidentified', ctrlKey: true, code: 'BracketRight' })).toBe(
      true,
    );
    expect(isGroupSeparatorKey({ key: 'x', ctrlKey: false, keyCode: 29 })).toBe(true);
    expect(isGroupSeparatorKey({ key: GS1_FNC1, ctrlKey: false })).toBe(true);
  });

  it('does not treat ordinary keys or a plain ] as FNC1', () => {
    expect(isGroupSeparatorKey({ key: ']', ctrlKey: false })).toBe(false);
    expect(isGroupSeparatorKey({ key: 'a', ctrlKey: true })).toBe(false);
    expect(isGroupSeparatorKey({ key: '|', ctrlKey: false })).toBe(false);
  });

  it('maps a configured substitute character only when configured', () => {
    expect(isGroupSeparatorKey({ key: '|', ctrlKey: false }, '|')).toBe(true);
    expect(isGroupSeparatorKey({ key: '~', ctrlKey: false }, '|')).toBe(false);
    expect(mapGroupSeparatorSubstitute('10AB|17270100', '|')).toBe(`10AB${GS1_FNC1}17270100`);
    expect(mapGroupSeparatorSubstitute('10AB|17270100', null)).toBe('10AB|17270100');
  });
});
