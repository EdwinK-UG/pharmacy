/** Edit product's medicine class: a choice only while the class is not set yet. Made-up data. */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MedicineClassField } from './EditProductModal.js';

const noop = () => undefined;

describe('Edit product: medicine class field', () => {
  it('offers the classes while the class is "Not set yet"', () => {
    const html = renderToStaticMarkup(
      <MedicineClassField
        current="Unclassified"
        picked="Unclassified"
        disabled={false}
        onPick={noop}
        onSave={noop}
      />,
    );
    expect(html).toContain('data-testid="edit-product-class-select"');
    expect(html).toContain('Not set yet');
    expect(html).toContain('Class B (Prescription)');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save class/);
  });

  it('shows a class that is already set, with no way to change it', () => {
    const html = renderToStaticMarkup(
      <MedicineClassField
        current="ClassB"
        picked="ClassB"
        disabled={false}
        onPick={noop}
        onSave={noop}
      />,
    );
    expect(html).toContain('Class B (Prescription)');
    expect(html).not.toContain('<select');
    expect(html).not.toContain('Save class');
    expect(html).not.toContain('Not set yet');
  });
});
