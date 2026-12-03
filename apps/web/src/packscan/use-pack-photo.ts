import { useCallback, useRef, useState } from 'react';
import { createLatestGuard } from './latest-guard.js';
import { readPackPhoto, type PackReading } from './pack-ocr.js';
import { suggestProducts, type ProductSearchDeps, type ProductSuggestion } from './pack-product.js';

export interface PackPhotoState {
  reading: PackReading | null;
  products: ProductSuggestion[];
  busy: boolean;
  error: string | null;
}

export function usePackPhoto(deps?: ProductSearchDeps) {
  const [state, setState] = useState<PackPhotoState>({
    reading: null,
    products: [],
    busy: false,
    error: null,
  });
  const depsRef = useRef(deps);
  depsRef.current = deps;
  // A reading that finishes after a newer one started, or after clear(), is thrown away: it belongs
  // to a pack the clerk has already moved on from.
  const guard = useRef(createLatestGuard());
  const read = useCallback(async (file: Blob) => {
    const mine = guard.current.next();
    setState({ reading: null, products: [], busy: true, error: null });
    try {
      const reading = await readPackPhoto(file);
      const d = depsRef.current;
      const products = d ? await suggestProducts(reading.lines, d).catch(() => []) : [];
      if (!guard.current.isCurrent(mine)) return;
      setState({ reading, products, busy: false, error: null });
    } catch (err) {
      if (!guard.current.isCurrent(mine)) return;
      setState({
        reading: null,
        products: [],
        busy: false,
        error:
          err instanceof Error && err.message
            ? `The photo could not be read (${err.message}). Type the batch and expiry from the pack.`
            : 'The photo could not be read. Type the batch and expiry from the pack.',
      });
    }
  }, []);
  const clear = useCallback(() => {
    guard.current.invalidate();
    setState({ reading: null, products: [], busy: false, error: null });
  }, []);
  return { ...state, read, clear };
}
