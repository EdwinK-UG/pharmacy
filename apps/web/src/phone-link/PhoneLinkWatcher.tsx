import { useContext, useEffect } from 'react';
import { AuthContext } from '../auth/context.js';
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
  // A locked till takes nothing from the phone (see PhoneHub.setLocked).
  const auth = useContext(AuthContext);
  const locked = auth !== null && auth.user === null;
  useEffect(() => {
    phoneHub.setLocked(locked);
  }, [locked]);
  useEffect(() => {
    getPcLink().resume();
  }, []);
  // Scans that waited while the PC slept or was offline are not typed in (review R4-S3).
  useEffect(
    () =>
      getPcLink().onStaleBarcodes((n) => {
        toast(
          n === 1
            ? 'An old barcode from the phone was not used. Scan it again if you need it.'
            : `${String(n)} old barcodes from the phone were not used. Scan again if you need them.`,
        );
      }),
    [toast],
  );
  useEffect(
    () =>
      phoneHub.subscribe((item, result) => {
        if (result === 'locked') {
          toast('Unlock the PC first: the phone sent something');
          return;
        }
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
