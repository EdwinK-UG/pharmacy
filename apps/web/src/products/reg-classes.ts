import type { RegulatoryClass } from '@dawa/core';

/** The medicine classes a person can pick, in the words the forms show. */
export const REG_CLASS_OPTIONS: ReadonlyArray<{ value: RegulatoryClass; label: string }> = [
  { value: 'OTC', label: 'OTC (General Sale)' },
  { value: 'ClassC', label: 'Class C (Pharmacy Only)' },
  { value: 'ClassB', label: 'Class B (Prescription)' },
  { value: 'ClassA', label: 'Class A (Restricted)' },
  { value: 'Controlled', label: 'Controlled Drug' },
];
