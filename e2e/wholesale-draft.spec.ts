import { expect, test, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/**
 * T54: the wholesale order draft. The invoice builder reads its saved draft when it opens; on a
 * slow computer that read can take a while. What the clerk adds meanwhile must be kept: saved, and
 * not replaced by the draft when it arrives.
 *
 * Deterministic: an init script wraps `Worker` so the SQLite worker's reply to the draft read (a
 * SELECT on parked_carts for the wholesale draft) is held until the test releases it. Nothing else
 * the app asks the database is held.
 */
const HOLD_DRAFT_READ = () => {
  const w = window as unknown as {
    __holdNextDraftRead: boolean;
    __heldDraftReads: () => number;
    __releaseDraftReads: () => void;
    __draftWrites: number;
  };
  const held: Array<() => void> = [];
  w.__holdNextDraftRead = false;
  w.__draftWrites = 0;
  w.__heldDraftReads = () => held.length;
  w.__releaseDraftReads = () => {
    for (const deliver of held.splice(0)) deliver();
  };
  const Native = window.Worker;
  window.Worker = class extends Native {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      const holdIds = new Set<number>();
      const post = this.postMessage.bind(this);
      this.postMessage = (msg: unknown, transfer?: unknown) => {
        const m = msg as {
          kind?: string;
          sql?: string;
          parameters?: unknown[];
          id?: number;
        } | null;
        if (
          w.__holdNextDraftRead &&
          m?.kind === 'execute' &&
          typeof m.sql === 'string' &&
          /^\s*select/i.test(m.sql) &&
          m.sql.includes('parked_carts') &&
          (m.parameters ?? []).includes('wholesale-draft') &&
          typeof m.id === 'number'
        ) {
          w.__holdNextDraftRead = false;
          holdIds.add(m.id);
        }
        if (
          m?.kind === 'execute' &&
          typeof m.sql === 'string' &&
          /^\s*(insert|update|delete)/i.test(m.sql) &&
          m.sql.includes('parked_carts') &&
          (m.parameters ?? []).includes('wholesale-draft')
        ) {
          w.__draftWrites += 1;
        }
        return post(msg, transfer as Transferable[]);
      };
      const add = this.addEventListener.bind(this);
      this.addEventListener = ((type: string, listener: EventListener, opts?: unknown) => {
        if (type !== 'message') return add(type, listener, opts as AddEventListenerOptions);
        return add(
          'message',
          (event: Event) => {
            const id = (event as MessageEvent<{ id?: number }>).data?.id;
            if (typeof id === 'number' && holdIds.delete(id)) {
              held.push(() => listener.call(this, event));
              return;
            }
            listener.call(this, event);
          },
          opts as AddEventListenerOptions,
        );
      }) as Worker['addEventListener'];
    }
  } as typeof Worker;
};

async function boot(page: Page): Promise<void> {
  await page.addInitScript(HOLD_DRAFT_READ);
  await openApp(page);
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__?: (opts?: { openShift?: boolean }) => Promise<void>;
      __DAWA_TEST_SEED_WHOLESALE__?: () => Promise<void>;
    };
    if (!win.__DAWA_TEST_SEED_POS__ || !win.__DAWA_TEST_SEED_WHOLESALE__) {
      throw new Error('test seed hooks not available');
    }
    await win.__DAWA_TEST_SEED_POS__({ openShift: false });
    await win.__DAWA_TEST_SEED_WHOLESALE__();
  });
}

/**
 * Opens the order again (from another tab of the open desk, whose product list is already loaded)
 * with the builder's draft read held, and waits until it is held. The desk has one database
 * connection, so anything else asked of the database waits behind the held read, as on a slow PC.
 */
async function reopenOrderWithDraftReadHeld(page: Page): Promise<void> {
  await page.getByTestId('ws-tab-settings').click();
  await expect(page.getByTestId('ws-invoice-builder')).toHaveCount(0);
  await page.evaluate(() => {
    (window as unknown as { __holdNextDraftRead: boolean }).__holdNextDraftRead = true;
  });
  await page.getByTestId('ws-tab-invoice').click();
  await expect(page.getByTestId('ws-invoice-builder')).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as { __heldDraftReads: () => number }).__heldDraftReads(),
      ),
    )
    .toBe(1);
}

async function openWholesale(page: Page): Promise<void> {
  await page.keyboard.press('Alt+w');
  await expect(page.getByTestId('wholesale-desk')).toBeVisible();
  // The desk's product list is loaded: a search finds the seeded products.
  await page.getByTestId('ws-search-input').fill('amoxyl');
  await expect(page.getByTestId('ws-search-hits')).toBeVisible();
  await page.getByTestId('ws-search-input').fill('');
}

async function addToOrder(page: Page, text: string): Promise<void> {
  const search = page.getByTestId('ws-search-input');
  await search.fill(text);
  await expect(page.getByTestId('ws-search-hits')).toBeVisible();
  await page.keyboard.press('Enter');
}

const release = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __releaseDraftReads: () => void }).__releaseDraftReads(),
  );

test('an item added while the draft is still being read is saved, even if the order is left at once', async ({
  page,
}) => {
  await boot(page);
  await openWholesale(page);
  await reopenOrderWithDraftReadHeld(page);
  await addToOrder(page, '1*pcm');
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);

  // Leave the order before the draft read has answered: the builder closes.
  await page.getByTestId('ws-tab-settings').click();
  await expect(page.getByTestId('ws-invoice-builder')).toHaveCount(0);
  await release(page);

  // Back on the order: the item is still there (it was saved).
  await page.getByTestId('ws-tab-invoice').click();
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await expect(page.getByTestId('ws-order-row')).toContainText('Panadol');
});

test('a saved draft that arrives late does not replace what was added meanwhile', async ({
  page,
}) => {
  await boot(page);
  await openWholesale(page);
  // An earlier order left as a draft: Amoxyl.
  await addToOrder(page, '1*amoxyl');
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await page.getByTestId('ws-tab-settings').click();
  await page.getByTestId('ws-tab-invoice').click();
  await expect(page.getByTestId('ws-order-row')).toContainText('Amoxyl');

  // The order is opened again; this time the draft read is slow, and the clerk adds Panadol first.
  await reopenOrderWithDraftReadHeld(page);
  await expect(page.getByTestId('ws-order-row')).toHaveCount(0);
  await addToOrder(page, '1*pcm');
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await release(page);

  // The late draft did not wipe the order on screen, and what is on screen is what is saved.
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await expect(page.getByTestId('ws-order-row')).toContainText('Panadol');
  await page.getByTestId('ws-tab-settings').click();
  await page.getByTestId('ws-tab-invoice').click();
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await expect(page.getByTestId('ws-order-row')).toContainText('Panadol');
});

async function addCustomer(page: Page, name: string): Promise<void> {
  await page.getByTestId('ws-tab-customers').click();
  await page.getByTestId('ws-cust-name').fill(name);
  await page.getByTestId('ws-cust-save').click();
  await expect(page.getByTestId('ws-cust-saved')).toContainText(name);
}

/** A saved draft: Synthetic Clinic A buying Amoxyl. */
async function draftForClinicA(page: Page): Promise<void> {
  await addCustomer(page, 'Synthetic Clinic A');
  await addCustomer(page, 'Synthetic Clinic B');
  await page.getByTestId('ws-tab-invoice').click();
  await page.getByTestId('ws-customer-select').selectOption({ label: 'Synthetic Clinic A' });
  await addToOrder(page, '1*amoxyl');
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await page.getByTestId('ws-tab-settings').click();
  await page.getByTestId('ws-tab-invoice').click();
  await expect(page.getByTestId('ws-order-row')).toContainText('Amoxyl');
  await expect(page.getByTestId('ws-customer-select')).toHaveValue(/.+/);
}

const customerShown = (page: Page) =>
  page.getByTestId('ws-customer-select').evaluate((el) => {
    const s = el as HTMLSelectElement;
    return s.options[s.selectedIndex]?.text ?? '';
  });

test('a walk-in order started while the draft is read never gets the draft’s customer (PR #186 review)', async ({
  page,
}) => {
  await boot(page);
  await openWholesale(page);
  await draftForClinicA(page);
  await reopenOrderWithDraftReadHeld(page);
  await addToOrder(page, '1*pcm');
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await release(page);

  // The clerk's order wins whole: Panadol, walk-in. Not Clinic A's name with the clerk's items.
  // One plain line says the saved order was replaced.
  await expect(page.getByTestId('ws-draft-set-aside')).toHaveText(
    'A saved order was replaced because you had already started a new one.',
  );
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await expect(page.getByTestId('ws-order-row')).toContainText('Panadol');
  expect(await customerShown(page)).toBe('Walk-in (cash)');
  await page.getByTestId('ws-tab-settings').click();
  await page.getByTestId('ws-tab-invoice').click();
  await expect(page.getByTestId('ws-order-row')).toContainText('Panadol');
  expect(await customerShown(page)).toBe('Walk-in (cash)');
});

test('the set-aside note is about that order: once it is issued, the next order starts without it (PR #186 review)', async ({
  page,
}) => {
  await boot(page);
  await openWholesale(page);
  await draftForClinicA(page);
  await reopenOrderWithDraftReadHeld(page);
  await addToOrder(page, '1*pcm');
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await release(page);
  await expect(page.getByTestId('ws-draft-set-aside')).toBeVisible();

  // No shift is open on this computer, so the order is paid by mobile money (cash needs a drawer).
  await page.getByTestId('ws-pay-method').selectOption('momo_mtn');
  await page.getByTestId('ws-issue-btn').click();
  await expect(page.getByTestId('ws-document')).toBeVisible();
  await page.getByTestId('ws-doc-close').click();
  await expect(page.getByTestId('ws-document')).toHaveCount(0);
  await expect(page.getByTestId('ws-order-row')).toHaveCount(0);
  await expect(page.getByTestId('ws-draft-set-aside')).toHaveCount(0);
});

test('a customer picked while the draft is read never gets the draft’s items (PR #186 review)', async ({
  page,
}) => {
  await boot(page);
  await openWholesale(page);
  await draftForClinicA(page);
  await reopenOrderWithDraftReadHeld(page);
  await page.getByTestId('ws-customer-select').selectOption({ label: 'Synthetic Clinic B' });
  await release(page);

  // Clinic B, and none of Clinic A's lines.
  await expect.poll(() => customerShown(page)).toBe('Synthetic Clinic B');
  await expect(page.getByTestId('ws-order-row')).toHaveCount(0);
});

test('an item added and removed while the draft is read does not come back (PR #186 review)', async ({
  page,
}) => {
  await boot(page);
  await openWholesale(page);
  await draftForClinicA(page);
  await reopenOrderWithDraftReadHeld(page);
  await addToOrder(page, '1*pcm');
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await page.getByTestId('ws-order-row').getByRole('button', { name: 'Remove item' }).click();
  await expect(page.getByTestId('ws-order-row')).toHaveCount(0);
  await page.getByTestId('ws-tab-settings').click();
  await expect(page.getByTestId('ws-invoice-builder')).toHaveCount(0);
  await release(page);

  // The clerk emptied the order: nothing comes back, neither Panadol nor the old draft.
  // The builder saves what it shows once it has read its draft (an empty order deletes it), so
  // that save means the read is done and anything it brought back is on screen.
  const writes = () =>
    page.evaluate(() => (window as unknown as { __draftWrites: number }).__draftWrites);
  const writesBefore = await writes();
  await page.getByTestId('ws-tab-invoice').click();
  await expect(page.getByTestId('ws-invoice-builder')).toBeVisible();
  await expect.poll(writes).toBeGreaterThan(writesBefore);
  await expect(page.getByTestId('ws-order-row')).toHaveCount(0);
});
