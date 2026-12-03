import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NotInYourProducts } from './NotInYourProducts.js';

const render = (props: { canAdd: boolean; noHits: boolean }) =>
  renderToStaticMarkup(
    <NotInYourProducts query="panadol extra" onAdd={() => undefined} {...props} />,
  );

describe('NotInYourProducts', () => {
  it('a cashier is told to ask the owner only when the catalogue found nothing', () => {
    expect(render({ canAdd: false, noHits: true })).toContain('Ask the owner');
    expect(render({ canAdd: false, noHits: false })).toBe('');
  });

  it('a user who may add products sees no "ask the owner" line (the register rows come from the dictionary)', () => {
    expect(render({ canAdd: true, noHits: true })).not.toContain('Ask the owner');
    expect(render({ canAdd: true, noHits: false })).not.toContain('Ask the owner');
  });
});
