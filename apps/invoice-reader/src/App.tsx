import type { ReadingMode } from '@dawa/core';
import { verifyLicence } from '@dawa/licensing';
import type { ReadPrompts } from '@dawa/reader-kit';
import { useEffect, useState } from 'react';
import { usesBaseUnitColumns } from './export/writer.js';
import {
  buildClientProductsWithReport,
  makeAliasId,
  normalizeSupplierKey,
  pruneOrphanedAliases,
  type InvalidPackSizeEntry,
  type ParsedTablePreview,
} from './matching/product-list.js';
import type {
  ExportProfile,
  LearnedAlias,
  ProductListColumnMapping,
  ReaderInvoice,
  SaveExportFile,
} from './model/types.js';
import {
  fetchFreeCloudStatus,
  loadCloudProviderChoice,
  pickCloudProvider,
  saveCloudProviderChoice,
  type FreeCloudProviderId,
  type FreeCloudStatus,
} from './reading/free-cloud.js';
import { readInvoicePhotosForApp, readInvoicePhotosInFreeCloud } from './reading/read-invoice.js';
import { CheckScreen } from './screens/CheckScreen.js';
import { PhotosScreen, type ActivePrompt } from './screens/PhotosScreen.js';
import { SaveScreen } from './screens/SaveScreen.js';
import { StartScreen } from './screens/StartScreen.js';
import {
  allProfiles,
  bumpMonthlyUsage,
  clearAllLocalData,
  findDuplicateExport,
  loadAppState,
  recordExportHistory,
  saveAliases,
  saveColumnMappings,
  saveLicence,
  saveProductsAndAliases,
  saveProfiles,
  saveReadingMode,
  type ReaderAppState,
} from './storage/idb.js';

type Screen = 'start' | 'photos' | 'check' | 'save';

export interface AppProps {
  /**
   * The free reader inside DawaTill before activation: reads only on this device (no licence, no
   * cloud reading, no reading-mode choice). Default false: the standalone app.
   */
  deviceOnly?: boolean;
  /** How an exported file is saved. Default: a browser download. */
  saveExportFile?: SaveExportFile;
  /** Shown as a "Back" button on the start screen when set. */
  onClose?: () => void;
}

export function App({ deviceOnly = false, saveExportFile, onClose }: AppProps = {}) {
  const [state, setState] = useState<ReaderAppState | null>(null);
  const [screen, setScreen] = useState<Screen>('start');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [readNotice, setReadNotice] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<ActivePrompt | null>(null);
  const [invoice, setInvoice] = useState<ReaderInvoice | null>(null);
  const [openMapperOnSave, setOpenMapperOnSave] = useState(false);
  const [freeCloud, setFreeCloud] = useState<FreeCloudStatus | null>(null);
  const [savedCloudProvider, setSavedCloudProvider] = useState<FreeCloudProviderId | null>(
    loadCloudProviderChoice,
  );

  useEffect(() => {
    void loadAppState().then(setState);
  }, []);

  // The site's free cloud reader, when it is turned on. Never inside DawaTill before activation.
  useEffect(() => {
    if (deviceOnly) return;
    let live = true;
    void fetchFreeCloudStatus().then((s) => {
      if (live) setFreeCloud(s);
    });
    return () => {
      live = false;
    };
  }, [deviceOnly]);

  if (!state) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-slate-600">
        Loading...
      </div>
    );
  }

  const profiles = allProfiles(state.customProfiles);
  const activeProfile = profiles.find((p) => p.id === state.activeProfileId) ?? profiles[0];

  async function handleActivateLicence(rawJson: string): Promise<{ ok: boolean; error?: string }> {
    if (deviceOnly) return { ok: false, error: 'This reader reads on this computer only.' };
    const pubkeys = typeof __DAWA_LICENCE_PUBKEYS__ !== 'undefined' ? __DAWA_LICENCE_PUBKEYS__ : [];
    const allowTest = typeof __DAWA_TEST_MODE__ !== 'undefined' ? __DAWA_TEST_MODE__ : false;
    const verified = verifyLicence(rawJson, pubkeys, { allowTestLicence: allowTest });
    if (!verified.ok) {
      return { ok: false, error: verified.detail };
    }
    const stored = {
      rawJson,
      licenceId: verified.licence.licenceId,
      tradingName: verified.licence.tenant.tradingName,
      activatedAt: new Date().toISOString(),
    };
    await saveLicence(stored);
    setState((prev) => (prev ? { ...prev, licence: stored } : prev));
    return { ok: true };
  }

  async function handleImportProducts(
    preview: ParsedTablePreview,
    mapping: ProductListColumnMapping,
  ): Promise<{
    count: number;
    droppedAliases: number;
    invalidPackSizes: InvalidPackSizeEntry[];
  }> {
    if (!state) return { count: 0, droppedAliases: 0, invalidPackSizes: [] };
    const { products, invalidPackSizes } = buildClientProductsWithReport(preview.rows, mapping);
    const { kept, droppedCount } = pruneOrphanedAliases(state.aliases, products);
    const nextMappings = { ...state.columnMappings, [preview.headerFingerprint]: mapping };
    await Promise.all([saveProductsAndAliases(products, kept), saveColumnMappings(nextMappings)]);
    setState((prev) =>
      prev ? { ...prev, products, aliases: kept, columnMappings: nextMappings } : prev,
    );
    return { count: products.length, droppedAliases: droppedCount, invalidPackSizes };
  }

  async function handleSelectProfile(profileId: string) {
    if (!state) return;
    await saveProfiles(state.customProfiles, profileId);
    setState((prev) => (prev ? { ...prev, activeProfileId: profileId } : prev));
  }

  async function handleSaveCustomProfile(profile: ExportProfile) {
    if (!state) return;
    const exists = state.customProfiles.some((p) => p.id === profile.id);
    const nextCustom = exists
      ? state.customProfiles.map((p) => (p.id === profile.id ? profile : p))
      : [...state.customProfiles, profile];
    await saveProfiles(nextCustom, profile.id);
    setState((prev) =>
      prev ? { ...prev, customProfiles: nextCustom, activeProfileId: profile.id } : prev,
    );
  }

  async function handleChangeReadingMode(mode: ReadingMode) {
    await saveReadingMode(mode);
    setState((prev) => (prev ? { ...prev, readingMode: mode } : prev));
  }

  async function handleClearAllData() {
    await clearAllLocalData({ readerOnly: deviceOnly });
    const fresh = await loadAppState();
    setState(fresh);
    setInvoice(null);
    setFiles([]);
    setScreen('start');
  }

  function askPrompt(
    kind: ActivePrompt['kind'],
    detail?: string,
  ): Promise<'continue' | 'offline' | 'cancel'> {
    return new Promise((resolve) => {
      setPrompt({
        kind,
        detail,
        resolve: (choice) => {
          setPrompt(null);
          resolve(choice);
        },
      });
    });
  }

  async function handleReadInvoice() {
    if (!state || files.length === 0) return;
    setBusy(true);
    setReadError(null);
    setReadNotice(null);
    setProgress('Preparing photos...');

    const prompts: ReadPrompts = {
      firstUse: () => askPrompt('firstUse'),
      offline: async () => {
        const c = await askPrompt('offline');
        return c === 'offline' ? 'offline' : 'cancel';
      },
      upgrade: async (info) => {
        const detail =
          info.reason === 'allowance_exhausted' && info.allowance?.resetsOn
            ? `This month's free cloud reads are used up (resets ${info.allowance.resetsOn}). You can still read this invoice on this computer.`
            : undefined;
        const c = await askPrompt('upgrade', detail);
        return c === 'offline' ? 'offline' : 'cancel';
      },
    };

    try {
      const identity =
        !deviceOnly && state.licence && state.deviceKeys
          ? {
              licenceJson: state.licence.rawJson,
              licenceId: state.licence.licenceId,
              deviceId: state.deviceKeys.publicKeyHex,
              deviceSecretKeyHex: state.deviceKeys.secretKeyHex,
            }
          : null;

      const result = await readInvoicePhotosForApp({
        files,
        identity,
        readingMode: state.readingMode,
        products: state.products,
        aliases: state.aliases,
        prompts,
        onProgress: setProgress,
        cloudAllowed: !deviceOnly,
      });

      if (result.status === 'cancelled') {
        setProgress(null);
        return;
      }

      const usageField = result.invoice.readWith === 'cloud' ? 'cloudReads' : 'offlineReads';
      const nextUsage = await bumpMonthlyUsage(state.usageByMonth, usageField);
      setState((prev) => (prev ? { ...prev, usageByMonth: nextUsage } : prev));
      setInvoice(result.invoice);
      setReadNotice(result.notice);
      setProgress(null);
      setScreen('check');
    } catch (err) {
      setReadError(err instanceof Error ? err.message : 'Could not read the invoice photos.');
      setProgress(null);
    } finally {
      setBusy(false);
    }
  }

  const cloudProvider = freeCloud ? pickCloudProvider(freeCloud, savedCloudProvider) : undefined;

  function handleCloudProviderChange(id: FreeCloudProviderId) {
    setSavedCloudProvider(id);
    saveCloudProviderChoice(id);
  }

  async function handleReadInFreeCloud() {
    if (!state || files.length === 0 || deviceOnly || !freeCloud) return;
    setBusy(true);
    setReadError(null);
    setReadNotice(null);
    try {
      const result = await readInvoicePhotosInFreeCloud(
        {
          files,
          products: state.products,
          aliases: state.aliases,
          onProgress: setProgress,
        },
        { provider: cloudProvider },
      );
      if (result.status === 'cancelled') return;
      const nextUsage = await bumpMonthlyUsage(state.usageByMonth, 'cloudReads');
      setState((prev) => (prev ? { ...prev, usageByMonth: nextUsage } : prev));
      setInvoice(result.invoice);
      setReadNotice(result.notice);
      setScreen('check');
    } catch (err) {
      setReadError(err instanceof Error ? err.message : 'Could not read the invoice photos.');
    } finally {
      setProgress(null);
      setBusy(false);
    }
  }

  async function handleLearnAlias(supplierName: string, description: string, productCode: string) {
    if (!state) return;
    const id = makeAliasId(supplierName, description);
    const alias: LearnedAlias = {
      id,
      supplierKey: normalizeSupplierKey(supplierName),
      normalizedDescription: id.split('::')[1] ?? '',
      productCode,
      updatedAt: new Date().toISOString(),
    };
    const nextAliases = [...state.aliases.filter((a) => a.id !== id), alias];
    await saveAliases(nextAliases);
    setState((prev) => (prev ? { ...prev, aliases: nextAliases } : prev));
  }

  async function handleExportRecorded(filename: string, profileName: string) {
    if (!state || !invoice) return;
    const [nextHistory, nextUsage] = await Promise.all([
      recordExportHistory(state.exportHistory, {
        supplierName: invoice.supplierName,
        invoiceNo: invoice.invoiceNo,
        invoiceDate: invoice.invoiceDate,
        profileName,
        filename,
        lineCount: invoice.lines.length,
      }),
      bumpMonthlyUsage(state.usageByMonth, 'exports'),
    ]);
    setState((prev) =>
      prev ? { ...prev, exportHistory: nextHistory, usageByMonth: nextUsage } : prev,
    );
  }

  if (screen === 'photos') {
    return (
      <PhotosScreen
        files={files}
        busy={busy}
        progress={progress}
        error={readError}
        prompt={prompt}
        onAddFiles={(added) => setFiles((prev) => [...prev, ...added].slice(0, 8))}
        onMoveFile={(idx, delta) =>
          setFiles((prev) => {
            const next = [...prev];
            const target = idx + delta;
            const a = next[idx];
            const b = next[target];
            if (a && b) {
              next[idx] = b;
              next[target] = a;
            }
            return next;
          })
        }
        onRemoveFile={(idx) => setFiles((prev) => prev.filter((_, i) => i !== idx))}
        onReadInvoice={() => void handleReadInvoice()}
        freeCloud={deviceOnly ? null : freeCloud}
        cloudProvider={cloudProvider}
        onCloudProviderChange={handleCloudProviderChange}
        onReadInCloud={() => void handleReadInFreeCloud()}
        onBack={() => setScreen('start')}
      />
    );
  }

  if (screen === 'check' && invoice) {
    return (
      <CheckScreen
        invoice={invoice}
        readNotice={readNotice}
        products={state.products}
        requirePackSize={Boolean(activeProfile && usesBaseUnitColumns(activeProfile))}
        onChangeInvoice={setInvoice}
        onLearnAlias={(sup, desc, code) => void handleLearnAlias(sup, desc, code)}
        onBack={() => setScreen('photos')}
        onContinueToSave={() => {
          setOpenMapperOnSave(false);
          setScreen('save');
        }}
      />
    );
  }

  if (screen === 'save' && invoice) {
    const duplicate = findDuplicateExport(
      state.exportHistory,
      invoice.supplierName,
      invoice.invoiceNo,
      invoice.invoiceDate,
    );
    return (
      <SaveScreen
        invoice={invoice}
        profiles={profiles}
        activeProfileId={state.activeProfileId}
        duplicateExport={duplicate}
        openMapperInitially={openMapperOnSave}
        onSelectProfile={(id) => void handleSelectProfile(id)}
        onSaveCustomProfile={(p) => void handleSaveCustomProfile(p)}
        onExportRecorded={handleExportRecorded}
        {...(saveExportFile ? { saveExportFile } : {})}
        onBackToCheck={() => setScreen('check')}
        onStartNewInvoice={() => {
          setInvoice(null);
          setFiles([]);
          setScreen('photos');
        }}
      />
    );
  }

  return (
    <StartScreen
      licence={deviceOnly ? null : state.licence}
      products={state.products}
      profiles={profiles}
      activeProfileId={state.activeProfileId}
      exportHistory={state.exportHistory}
      readingMode={deviceOnly ? 'offline' : state.readingMode}
      columnMappings={state.columnMappings}
      deviceOnly={deviceOnly}
      {...(onClose ? { onClose } : {})}
      onStartRead={() => {
        setFiles([]);
        setReadError(null);
        setScreen('photos');
      }}
      onActivateLicence={handleActivateLicence}
      onImportProducts={handleImportProducts}
      onSelectProfile={(id) => void handleSelectProfile(id)}
      onOpenCustomMapper={() => {
        // Open custom mapper on Save screen with a small sample invoice if none loaded yet
        if (!invoice) {
          setInvoice({
            id: 'sample-preview',
            supplierName: 'Sample Supplier Ltd',
            invoiceNo: 'INV-001',
            invoiceDate: '2026-06-15',
            invoiceTotalUgx: 50000,
            notes: [],
            sourceTier: 'T1_OCR',
            readWith: 'offline',
            lines: [
              {
                id: 'sample-1',
                lineNo: 1,
                description: 'Amoxicillin 500mg Caps',
                packText: '10x10',
                packBaseQty: 100,
                batchNo: 'AMX2601',
                expiryDate: '2028-06',
                qty: 2,
                unitCostUgx: 25000,
                lineTotalUgx: 50000,
                freeQty: null,
                discountUgx: null,
                taxUgx: null,
                productCode: state.products[0]?.productCode ?? 'MED-001',
                matchedProductName: state.products[0]?.name ?? 'Amoxicillin 500mg Caps',
                matchedPackBaseQty: state.products[0]?.packBaseQty ?? 100,
                isNonMedicine: false,
                uncertainFields: [],
                checkedFields: [],
                confirmed: true,
              },
            ],
          });
        }
        setOpenMapperOnSave(true);
        setScreen('save');
      }}
      onChangeReadingMode={(m) => void handleChangeReadingMode(m)}
      onClearAllData={handleClearAllData}
    />
  );
}
