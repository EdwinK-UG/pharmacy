import { useState } from 'react';
import type { QuickAddPrefill } from '../components/QuickAddProductModal.js';
import type { QuickAddSaved } from '../receiving/quick-add-prefill.js';
import { Button } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { PhoneCountExport } from './PhoneCountExport.js';
import { PhoneCountImport } from './PhoneCountImport.js';

/** The two entry points of the phone count on the count screen: send a pack out, bring a count in. */
export function PhoneCountLauncher({
  catalogVersion,
  storeVersion,
  onNewProduct,
  onCatalogMutated,
}: {
  catalogVersion: number;
  storeVersion: number;
  onNewProduct: (prefill?: QuickAddPrefill, onSaved?: (saved: QuickAddSaved) => void) => void;
  onCatalogMutated: () => void;
}) {
  const [panel, setPanel] = useState<'export' | 'import' | null>(null);
  return (
    <div className="space-y-3" data-testid="pc-launcher">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-testid="pc-open-export"
          onClick={() => setPanel(panel === 'export' ? null : 'export')}
        >
          <Icon name="scan" size={16} />
          Count with phones
        </Button>
        <Button
          data-testid="pc-open-import"
          onClick={() => setPanel(panel === 'import' ? null : 'import')}
        >
          Import a phone count
        </Button>
      </div>
      {panel === 'export' && <PhoneCountExport onClose={() => setPanel(null)} />}
      {panel === 'import' && (
        <PhoneCountImport
          catalogVersion={catalogVersion}
          storeVersion={storeVersion}
          onNewProduct={onNewProduct}
          onCatalogMutated={onCatalogMutated}
          onClose={() => setPanel(null)}
        />
      )}
    </div>
  );
}
