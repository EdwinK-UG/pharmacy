import { useCallback, useRef, useState } from 'react';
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
  const read = useCallback(async (file: Blob) => {
    setState({ reading: null, products: [], busy: true, error: null });
    try {
      const reading = await readPackPhoto(file);
      const d = depsRef.current;
      const products = d ? await suggestProducts(reading.lines, d).catch(() => []) : [];
      setState({ reading, products, busy: false, error: null });
    } catch (err) {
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
  const clear = useCallback(
    () => setState({ reading: null, products: [], busy: false, error: null }),
    [],
  );
  return { ...state, read, clear };
}
