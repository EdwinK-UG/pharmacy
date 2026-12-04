import { useCallback, useRef, useState } from 'react';
import { createLatestGuard } from './latest-guard.js';
import type { ReadingFlow } from '../reading/useReadingFlow.js';
import { readPackWithFlow } from './cloud-pack.js';
import { readPackPhoto, type PackReading } from './pack-ocr.js';
import { suggestProducts, type ProductSearchDeps, type ProductSuggestion } from './pack-product.js';

export interface PackPhotoState {
  reading: PackReading | null;
  products: ProductSuggestion[];
  busy: boolean;
  error: string | null;
}

/**
 * `flow` (ADR-022) turns on cloud reading with its prompts and fall back. Without it the photo is
 * read on this computer exactly as before.
 */
export function usePackPhoto(deps?: ProductSearchDeps, flow?: Pick<ReadingFlow, 'read' | 'mode'>) {
  const [state, setState] = useState<PackPhotoState>({
    reading: null,
    products: [],
    busy: false,
    error: null,
  });
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const flowRef = useRef(flow);
  flowRef.current = flow;
  // A reading that finishes after a newer one started, or after clear(), is thrown away: it belongs
  // to a pack the clerk has already moved on from.
  const guard = useRef(createLatestGuard());
  const read = useCallback(async (file: Blob) => {
    const mine = guard.current.next();
    setState({ reading: null, products: [], busy: true, error: null });
    try {
      const f = flowRef.current;
      const reading = f
        ? await readPackWithFlow(file, f, { wantProducts: depsRef.current !== undefined })
        : await readPackPhoto(file);
      if (reading === null) {
        // The clerk cancelled at a prompt: back to idle, nothing read, nothing shown.
        if (guard.current.isCurrent(mine)) {
          setState({ reading: null, products: [], busy: false, error: null });
        }
        return;
      }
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
