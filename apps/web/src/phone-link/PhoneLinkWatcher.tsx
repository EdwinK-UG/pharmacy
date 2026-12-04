import { useEffect } from 'react';
import { useToast } from '../ui/toast-context.js';
import { phoneHub } from './hub.js';
import { getPcLink } from './pc.js';

/**
 * Mounted once in the app: carries on with this tab's phone link after a reload, and says so when a
 * photo arrives ("Photo from phone received"). Barcodes are silent: they just appear where a USB
 * scanner would put them.
 */
export function PhoneLinkWatcher() {
  const toast = useToast();
  useEffect(() => {
    getPcLink().resume();
  }, []);
  useEffect(
    () =>
      phoneHub.subscribe((item, result) => {
        if (item.kind === 'barcode') {
          if (result === 'dropped') {
            toast('Barcode from phone: open Sell or Receive to use it');
          }
          return;
        }
        toast(
          result === 'waiting'
            ? 'Photo from phone received: open the screen it is for'
            : 'Photo from phone received',
        );
      }),
    [toast],
  );
  return null;
}
