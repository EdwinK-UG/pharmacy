/**
 * Edit product's medicine class: a choice while the class is not set yet, and for an owner or a
 * pharmacist once it is set. Made-up data.
 */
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

  it('shows a class that is already set, with no way to change it, to other staff', () => {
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
    expect(html).toContain('Only an owner or a pharmacist can change it.');
  });

  it('lets an owner or a pharmacist change a class that is already set', () => {
    const html = renderToStaticMarkup(
      <MedicineClassField
        current="ClassB"
        picked="ClassB"
        changeable
        disabled={false}
        onPick={noop}
        onSave={noop}
      />,
    );
    expect(html).toContain('data-testid="edit-product-class-select"');
    expect(html).toContain('Class C');
    // A set class cannot go back to "Not set yet", and saving the same class does nothing.
    expect(html).not.toContain('Not set yet');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save class/);
    const changed = renderToStaticMarkup(
      <MedicineClassField
        current="ClassB"
        picked="ClassA"
        changeable
        disabled={false}
        onPick={noop}
        onSave={noop}
      />,
    );
    expect(changed).not.toMatch(/<button[^>]*disabled=""[^>]*>Save class/);
    expect(changed).toContain('Save class');
  });
});
