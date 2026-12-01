import { createContext, useContext } from 'react';
import type { Area } from './components.js';

export const ToastContext = createContext<(text: string, area?: Area) => void>(() => undefined);

/** Shows a short message in the corner of the screen (see ToastProvider). */
export function useToast(): (text: string, area?: Area) => void {
  return useContext(ToastContext);
}
