import { CountWifi } from './CountWifi.js';
import { buildCountPack, generateUlid } from '@dawa/core';
import { useEffect, useMemo, useState } from 'react';
import { renderSVG } from 'uqr';
import { describeSaved, saveFile } from '../files/save-file.js';
import { isTauriRuntime } from '../pwa.js';
import { getPosCatalogue } from '../pos/catalogue-app.js';
import { phoneCountUrl } from '../phone-count/mode.js';
import { canShareFiles, jsonFile } from '../phone-count/share.js';
import { packProductsFromCatalogue } from './phone-count-pack.js';
import { Banner, Button, GlassPanel } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';

/**
 * "Count with phones" (P1d): the computer makes a COUNT PACK (names, barcodes and pack units: no
 * prices, no sales, no customers, no stock) for the staff's phones, and shows the address and a QR
 * code that open the counting page.
 */

export function PhoneCountExport({ onClose }: { onClose: () => void }) {
  const url = useMemo(() => phoneCountUrl(window.location.origin, isTauriRuntime()), []);
  const qr = useMemo(() => renderSVG(url, { ecc: 'M', border: 2 }), [url]);
  const [file, setFile] = useState<{ file: File; products: number } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const catalogue = getPosCatalogue();
        await catalogue.ensureLoaded();
        const products = packProductsFromCatalogue(catalogue.snapshot().productsById.values());
        const now = new Date();
        const pack = await buildCountPack({
          packId: generateUlid(),
          createdAt: now.toISOString(),
          products,
        });
        if (alive) {
          setFile({
            file: jsonFile(
              JSON.stringify(pack),
              `count-pack-${now.toISOString().slice(0, 10)}.dawapack.json`,
            ),
            products: products.length,
          });
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  async function save() {
    if (!file) return;
    try {
      const saved = await saveFile(file.file.name, await file.file.text(), 'application/json');
      setMessage(`Saved ${describeSaved(saved)}. Send it to each phone.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function share() {
    if (!file) return;
    try {
      await navigator.share({ files: [file.file], title: 'DawaTill count pack' });
      setMessage('Shared. Phones that received it can open it in the counting page.');
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) {
        setError('This computer could not share the file. Save it and send it another way.');
      }
    }
  }

  return (
    <GlassPanel area="stock" className="space-y-4 p-4" data-testid="pc-export">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-bold">Count with phones</h3>
          <p className="text-sm text-fg-3">
            Staff count with their own Android phones, with no internet and no licence on the phone.
            Each phone counts one shelf and sends you a file; you review it under{' '}
            <strong>Import a phone count</strong>.
          </p>
        </div>
        <Button variant="ghost" onClick={onClose} data-testid="pc-export-close">
          Close
        </Button>
      </div>
      {error && (
        <Banner tone="expired" role="alert">
          {error}
        </Banner>
      )}
      {message && (
        <Banner tone="ok" data-testid="pc-export-message">
          {message}
        </Banner>
      )}
      <ol className="list-decimal space-y-3 pl-5 text-sm">
        <li>
          <strong>Send the count pack to each phone.</strong> It holds{' '}
          {file ? String(file.products) : '…'} product names, barcodes and pack sizes. It has no
          prices, no sales and no customers.
          {file && <CountWifi pack={file.file} />}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              variant="primary"
              disabled={!file}
              data-testid="pc-export-save"
              onClick={() => void save()}
            >
              <Icon name="doc" size={16} />
              Save count pack
            </Button>
            {file && canShareFiles(file.file) && (
              <Button data-testid="pc-export-share" onClick={() => void share()}>
                Share to a nearby phone…
              </Button>
            )}
          </div>
          <p className="mt-1 text-xs text-fg-3">
            Send the saved file by WhatsApp, Bluetooth or a USB cable. On a Windows PC, “Share to a
            nearby phone” appears when Windows offers it.
          </p>
        </li>
        <li>
          <strong>On each phone, open Chrome and go to this address.</strong>{' '}
          <span data-testid="pc-export-once">
            Open it once with internet; after that it works with none.
          </span>
          <div className="mt-2 flex flex-wrap items-center gap-4">
            <div
              className="h-36 w-36 shrink-0 rounded bg-white p-1"
              data-testid="pc-export-qr"
              role="img"
              aria-label="QR code for the counting page"
              dangerouslySetInnerHTML={{ __html: qr }}
            />
            <div className="min-w-0">
              <code className="break-all rounded bg-glass-1 px-2 py-1" data-testid="pc-export-url">
                {url}
              </code>
              <p className="mt-1 text-xs text-fg-3">
                Scan the QR code with the phone camera, or type the address. Then “Add to Home
                screen”.
              </p>
            </div>
          </div>
        </li>
        <li>
          <strong>On the phone:</strong> open the count pack file, type your name and shelf, and
          scan. When the shelf is done press <em>Send count</em> and send the file back to this
          computer.
        </li>
      </ol>
    </GlassPanel>
  );
}
