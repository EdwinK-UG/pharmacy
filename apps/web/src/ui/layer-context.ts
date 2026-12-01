import { createContext } from 'react';

/**
 * Where dialogs are drawn. The app shell provides a host element inside the app's own subtree, so
 * that (a) the lock screen's `inert` wrapper covers an open dialog, and (b) the dialog is not a
 * descendant of the glass header (a `backdrop-filter` ancestor would become the containing block of
 * a fixed overlay). Without a provider (the gallery) a dialog renders in place.
 */
export const LayerContext = createContext<HTMLElement | null>(null);
