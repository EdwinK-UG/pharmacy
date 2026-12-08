import { createHash } from 'node:crypto';
import {
  expect,
  test,
  type BrowserContext,
  type Route,
  type WebSocketRoute,
  devices,
} from '@playwright/test';
import { openApp } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/**
 * Phone link (ADR-023): the PC pairs a phone with a QR address, the phone (a separate browser
 * profile with NO licence) sends an invoice page, a barcode and a pack photo, and they appear on the
 * PC where a person would have chosen or typed them. The Worker is mocked by a small in-memory relay
 * that, like the real one, sees only ciphertext. Disconnecting locks the phone out.
 */

const READER = 'https://reader.dawatill.app';
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers':
    'content-type, x-dawa-device, x-dawa-link-token, x-dawa-item, x-dawa-link-join',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const b64u = (b: Buffer) => b.toString('base64url');

// One white pixel: a real image the browser can decode and re-encode as a JPEG.
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const PACK_OK = {
  kind: 'pack',
  batch: { value: 'PH-7781', confidence: 0.95, uncertain: false },
  expiry: { value: '2028-03', confidence: 0.95, uncertain: false },
  mfg: { value: null, confidence: 0, uncertain: false },
  notes: [],
  meta: {
    model: 'claude-haiku-5-5',
    latencyMs: 100,
    images: 1,
    promptVersion: 'test',
    allowance: { entitled: true },
  },
};

const INVOICE_OK = {
  kind: 'invoice',
  header: {
    supplier: 'S1 Pharma',
    invoiceNo: 'INV-PHONE-1',
    invoiceDate: '2026-11-30',
    total: 22500,
  },
  lines: [
    {
      description: 'PANADOL 500MG TABS',
      packText: '10x10',
      qty: 5,
      freeQty: 0,
      batchNo: 'PCM-PH-1',
      expiryDate: '2028-08',
      unitCost: 4500,
      lineTotal: 22500,
      arithmetic: 'ok',
      uncertain: [],
    },
  ],
  totalMatches: true,
  failedPages: [],
  notes: [],
  meta: {
    model: 'claude-sonnet-5-5',
    latencyMs: 100,
    images: 1,
    promptVersion: 'test',
    allowance: { entitled: true },
  },
};

interface Item {
  seq: number;
  id: string;
  phone: number;
  at: number;
  data: string;
}
interface Session {
  expiresAt: number;
  pcHash: string;
  joinHash: string;
  hello: string | null;
  phones: string[];
  items: Item[];
  acked: Map<number, Set<string>>;
  gone: boolean;
  sockets: WebSocketRoute[];
  seq: number;
}

class MockRelay {
  sessions = new Map<string, Session>();
  expiresAt: number | null = null;
  failDisconnect = false;
  created: { body: string; proof: string | undefined } | null = null;
  /** Every request body the relay was sent, as text, to check it never sees plain content. */
  seenBodies: Buffer[] = [];
  invoiceReads = 0;
  packReads = 0;

  private json(route: Route, status: number, body: unknown) {
    return route.fulfill({
      status,
      contentType: 'application/json',
      headers: CORS,
      body: JSON.stringify(body),
    });
  }

  async http(route: Route) {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(req.url());
    if (url.pathname === '/v1/read/invoice') {
      this.invoiceReads += 1;
      return this.json(route, 200, INVOICE_OK);
    }
    if (url.pathname === '/v1/read/pack') {
      this.packReads += 1;
      return this.json(route, 200, PACK_OK);
    }
    const body = req.postDataBuffer();
    if (body) this.seenBodies.push(body);
    if (url.pathname === '/v1/link/create') {
      const text = req.postData() ?? '';
      this.created = { body: text, proof: req.headers()['x-dawa-device'] };
      const b = JSON.parse(text) as {
        sessionId: string;
        pcTokenHash: string;
        hello: string | null;
      };
      const expiresAt = this.expiresAt ?? Date.now() + 12 * 3600_000;
      this.sessions.set(b.sessionId, {
        expiresAt,
        pcHash: b.pcTokenHash,
        joinHash: b.joinHash,
        hello: b.hello,
        phones: [],
        items: [],
        acked: new Map(),
        gone: false,
        sockets: [],
        seq: 0,
      });
      return this.json(route, 200, { expiresAt });
    }
    const [, , , id, op] = url.pathname.split('/');
    const s = this.sessions.get(id ?? '');
    if (!s) return this.json(route, 404, { error: { code: 'not_found', message: 'no such link' } });
    if (s.gone) return this.json(route, 410, { error: { code: 'gone', message: 'gone' } });
    const token = req.headers()['x-dawa-link-token'] ?? '';
    const tokenHash = sha(token);
    const phone = s.phones.indexOf(tokenHash) + 1;
    const isPc = tokenHash === s.pcHash;
    if (op === 'join') {
      // Like the real relay: joining needs the secret derived from the key, not just the session id.
      if (sha(req.headers()['x-dawa-link-join'] ?? '') !== s.joinHash) {
        return this.json(route, 401, { error: { code: 'unauthorized', message: 'no key' } });
      }
      if (!phone) {
        if (s.phones.length >= 2)
          return this.json(route, 409, { error: { code: 'full', message: 'full' } });
        s.phones.push(tokenHash);
        for (const w of s.sockets)
          w.send(JSON.stringify({ op: 'phones', phones: s.phones.length }));
      }
      return this.json(route, 200, {
        phone: s.phones.indexOf(tokenHash) + 1,
        expiresAt: s.expiresAt,
      });
    }
    if (op === 'status') {
      if (!phone) return this.json(route, 401, { error: { code: 'unauthorized', message: 'no' } });
      return this.json(route, 200, {
        state: 'active',
        expiresAt: s.expiresAt,
        acked: [...(s.acked.get(phone) ?? [])],
        hello: s.hello,
      });
    }
    if (op === 'items' && req.method() === 'POST') {
      if (!phone) return this.json(route, 401, { error: { code: 'unauthorized', message: 'no' } });
      const item: Item = {
        seq: ++s.seq,
        id: req.headers()['x-dawa-item'] ?? '',
        phone,
        at: Date.now(),
        data: b64u(body ?? Buffer.alloc(0)),
      };
      s.items.push(item);
      for (const w of s.sockets) w.send(JSON.stringify({ op: 'item', ...item }));
      return this.json(route, 200, { seq: item.seq });
    }
    if (op === 'items') {
      if (!isPc) return this.json(route, 401, { error: { code: 'unauthorized', message: 'no' } });
      return this.json(route, 200, {
        items: s.items.slice(0, 4),
        phones: s.phones.length,
        expiresAt: 0,
      });
    }
    if (op === 'ack' && isPc) {
      this.ack(s, (JSON.parse(req.postData() ?? '{}') as { ids: string[] }).ids);
      return this.json(route, 200, { removed: 1 });
    }
    if (op === 'disconnect' && isPc) {
      if (this.failDisconnect) return this.json(route, 503, { error: { code: 'server' } });
      s.gone = true;
      s.items = [];
      for (const w of s.sockets) {
        w.send(JSON.stringify({ op: 'gone' }));
        void w.close();
      }
      return this.json(route, 200, { ok: true });
    }
    return this.json(route, 401, { error: { code: 'unauthorized', message: 'no' } });
  }

  private ack(s: Session, ids: string[]) {
    for (const id of ids) {
      const it = s.items.find((i) => i.id === id);
      if (!it) continue;
      s.items = s.items.filter((i) => i !== it);
      const set = s.acked.get(it.phone) ?? new Set<string>();
      set.add(id);
      s.acked.set(it.phone, set);
    }
  }

  ws(ws: WebSocketRoute) {
    const id = ws.url().split('/')[5] ?? '';
    ws.onMessage((raw) => {
      const s = this.sessions.get(id);
      const m = JSON.parse(String(raw)) as { op: string; token?: string; ids?: string[] };
      if (!s) return void ws.close();
      if (m.op === 'auth') {
        if (sha(m.token ?? '') !== s.pcHash) return void ws.close();
        s.sockets.push(ws);
        ws.send(JSON.stringify({ op: 'ready', phones: s.phones.length, expiresAt: 0 }));
        for (const it of s.items) ws.send(JSON.stringify({ op: 'item', ...it }));
      } else if (m.op === 'ack') {
        this.ack(s, m.ids ?? []);
      }
    });
  }

  async attach(ctx: BrowserContext) {
    await ctx.route(`${READER}/**`, (r) => this.http(r));
    await ctx.routeWebSocket(/reader\.dawatill\.app/, (w) => this.ws(w));
  }
}

test('phone link: pair, send an invoice page, a barcode and a pack photo; disconnect locks the phone out', async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(180_000);
  const relay = new MockRelay();
  await relay.attach(context);
  await page.addInitScript(() => {
    window.localStorage.setItem('dawa.reading.device', 'cloud');
    window.localStorage.setItem('dawa.reading.noticeSeen.v1', '1');
  });
  const external: string[] = [];
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (/^(http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/|data:|blob:)/.test(u))
      return route.continue();
    if (u.startsWith(READER)) return route.fallback();
    external.push(u);
    return route.abort();
  });

  // ---- PC: open Receive and get a QR code for sending an invoice photo ------------------------
  const licence = await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await expect(
    page.getByTestId('grn-line-product-0').locator('option[value="prod-e2e-pcm"]'),
  ).toHaveCount(1);
  await page.getByTestId('grn-phone-link').click();
  await expect(page.getByTestId('phone-link-qr').locator('svg')).toBeVisible();
  await page.getByText('Cannot scan? Show the link').click();
  const link = (await page.getByTestId('phone-link-url').textContent()) ?? '';
  expect(link).toMatch(/^https?:\/\/[^/]+\/\?link=[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{43}$/);
  const key = link.split('#')[1] ?? '';

  // The session was created with the licence and a device proof; the key was never sent.
  expect(relay.created?.proof).toMatch(/^[^.]+\.\d{10,}\.[0-9a-f]+\.[0-9a-f]{64}\.[A-Za-z0-9_-]+$/);
  expect(relay.created?.body).toContain('"licence"');
  expect(relay.created?.body).not.toContain(key);
  expect(relay.created?.body).toContain('"joinHash"');

  // ---- phone: a separate profile with no licence, opens the address -----------------------------
  const phoneCtx = await browser.newContext({
    ...devices['Pixel 7'],
    baseURL: 'http://127.0.0.1:4173',
  });
  await relay.attach(phoneCtx);
  const phone = await phoneCtx.newPage();
  const phoneExternal: string[] = [];
  await phone.route('**/*', (route) => {
    const u = route.request().url();
    if (/^(http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/|data:|blob:)/.test(u))
      return route.continue();
    if (u.startsWith(READER)) return route.fallback();
    phoneExternal.push(u);
    return route.abort();
  });
  await phone.goto(link.replace(/^https?:\/\/[^/]+/, 'http://127.0.0.1:4173'));
  await expect(phone.locator('link[rel="manifest"]')).toHaveAttribute('href', '/link.webmanifest');
  // The session id and key are taken out of the visible address once the page has read them.
  await expect.poll(() => phone.url()).toMatch(/\/\?link=start$/);
  await expect(phone.getByTestId('link-connected')).toHaveText(
    `Paired for scans with ${licence.tenant.tradingName}`,
    { timeout: 20_000 },
  );
  // No licence screen, no sign-in, nothing of the till on the phone.
  await expect(phone.getByTestId('licence-screen')).toHaveCount(0);
  await expect(phone.getByTestId('fr-name')).toHaveCount(0);
  await expect(page.getByTestId('phone-link-status')).toContainText('1 phone paired for scans', {
    timeout: 20_000,
  });

  // ---- an invoice page from the phone lands in Read invoice photo ------------------------------
  await phone.getByTestId('link-btn-invoice').click();
  await phone
    .getByTestId('link-photo-input')
    .setInputFiles({ name: 'p1.png', mimeType: 'image/png', buffer: PIXEL_PNG });
  await expect(phone.getByTestId('link-page')).toHaveCount(1);
  await phone.getByTestId('link-send').click();
  await expect(page.getByText('Photo from phone received')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('grn-status-banner')).toContainText(
    'Cloud reading found 1 line(s)',
    {
      timeout: 30_000,
    },
  );
  await expect(page.getByTestId('grn-line-batch-0')).toHaveValue('PCM-PH-1');
  expect(relay.invoiceReads).toBe(1);
  // The phone sees the PC took it.
  await expect(phone.getByTestId('link-sent')).toContainText('Received by PC', { timeout: 20_000 });

  // ---- a pack photo goes to the line whose phone photo button was opened ----------------------
  await page.getByTestId('phone-link-panel').getByRole('button', { name: 'Done' }).click();
  await page.getByTestId('grn-photo-0-phone').click();
  await page.getByTestId('phone-link-panel').getByRole('button', { name: 'Done' }).click();
  await phone.getByTestId('link-btn-pack').click();
  await phone
    .getByTestId('link-photo-input')
    .setInputFiles({ name: 'pack.png', mimeType: 'image/png', buffer: PIXEL_PNG });
  await phone.getByTestId('link-send').click();
  await expect(page.getByTestId('grn-photo-0-batch-0-value')).toHaveText('PH-7781', {
    timeout: 30_000,
  });
  expect(relay.packReads).toBe(1);

  // ---- a barcode from the phone goes where a USB scanner's would (Sell) -------------------------
  await goTo(page, 'nav-retail-pos');
  await phoneCtx.setOffline(true);
  const scanButton = page.getByTestId('pos-phone-link');
  await expect(scanButton).toHaveAccessibleName('Scan with another phone');
  await expect(scanButton).toHaveText('Other phone');
  await phoneCtx.setOffline(false);
  await phone.getByTestId('link-btn-scan').click();
  await phone.getByTestId('link-manual-code').fill('6161100999991');
  await phone.getByTestId('link-manual-send').click();
  await expect(page.getByTestId('pos-safety-alert')).toContainText('6161100999991', {
    timeout: 20_000,
  });

  // ---- the relay only ever saw ciphertext --------------------------------------------------------
  const everything = Buffer.concat(relay.seenBodies).toString('latin1');
  expect(everything).not.toContain('6161100999991');
  expect(everything).not.toContain('JFIF');

  // ---- disconnect: the phone is told and can send nothing more ----------------------------------
  await page.getByTestId('pos-phone-link').click();
  await page.getByTestId('phone-link-disconnect').click();
  await expect(page.getByTestId('phone-link-restart')).toBeVisible();
  await expect(phone.getByTestId('link-ended')).toContainText(
    'Scan the QR code on the computer again',
    {
      timeout: 20_000,
    },
  );
  await expect(phone.getByTestId('link-btn-scan')).toHaveCount(0);
  const stale = await phone.evaluate(
    async (path) => {
      const r = await fetch(`https://reader.dawatill.app${path}`, { method: 'POST' });
      return r.status;
    },
    `/v1/link/${link.split('?link=')[1]?.split('#')[0] ?? ''}/items`,
  );
  expect(stale).toBe(410);
  expect(external).toEqual([]);
  expect(phoneExternal).toEqual([]);
  await phoneCtx.close();
});

test('phone scan QR and closure retry disappear at the local expiry deadline', async ({
  page,
  context,
}) => {
  const relay = new MockRelay();
  await relay.attach(context);
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (/^(http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/|data:|blob:)/.test(url))
      return route.continue();
    if (url.startsWith(READER)) return route.fallback();
    return route.abort();
  });
  await openApp(page);
  await page.clock.install();

  async function setNextDeadline() {
    relay.expiresAt = await page.evaluate(() => Date.now() + 15_000);
  }

  await setNextDeadline();
  await page.getByTestId('pos-phone-link').click();
  const qr = page.getByTestId('phone-link-qr');
  const restart = page.getByTestId('phone-link-restart');
  await expect(qr).toBeVisible();
  await page.clock.fastForward(16_000);
  await expect(qr).toHaveCount(0);
  await expect(restart).toBeVisible();

  await setNextDeadline();
  await restart.click();
  await expect(qr).toBeVisible();
  relay.failDisconnect = true;
  await page.getByTestId('phone-link-disconnect').click();
  const retry = page.getByRole('button', { name: 'Retry ending link' });
  await expect(retry).toBeVisible();
  await expect(page.getByTestId('phone-link-end-pending')).toContainText('The link expires in');
  await page.clock.fastForward(16_000);
  await expect(retry).toHaveCount(0);
  await expect(qr).toHaveCount(0);
  await expect(restart).toBeVisible();
});

test('a paired phone expires its scanner when it returns offline, including after a reload', async ({
  page,
}) => {
  const expiresAt = Date.now() + 60_000;
  let online = true;
  let relayRequests = 0;
  await page.route(`${READER}/**`, (route) => {
    relayRequests += 1;
    if (!online) return route.abort();
    return route.fulfill({
      headers: CORS,
      json: { expiresAt, acked: [] },
    });
  });
  await page.clock.install();
  await page.goto('/?link=AAAAAAAAAAAAAAAAAAAAAA#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  await page.getByTestId('link-btn-scan').click();
  await expect(page.getByTestId('link-manual-code')).toBeVisible();

  online = false;
  await page.clock.setSystemTime(expiresAt + 1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('link-ended')).toBeVisible();
  await expect(page.getByTestId('link-manual-code')).toHaveCount(0);
  const beforeReload = relayRequests;
  await page.reload();
  await expect(page.getByTestId('link-ended')).toBeVisible();
  await expect(page.getByTestId('link-btn-scan')).toHaveCount(0);
  expect(relayRequests).toBe(beforeReload);
});

test('phone link: a link with no key, or one that was never opened, says to scan again', async ({
  browser,
}) => {
  const ctx = await browser.newContext({ ...devices['Pixel 7'], baseURL: 'http://127.0.0.1:4173' });
  const relay = new MockRelay();
  await relay.attach(ctx);
  const phone = await ctx.newPage();
  await phone.goto('/?link=AAAAAAAAAAAAAAAAAAAAAA');
  await expect(phone.getByTestId('link-invalid')).toContainText(
    'Scan the QR code on the computer again',
  );
  // A new page (a changed #fragment alone does not reload): a well-formed link to no session.
  const other = await ctx.newPage();
  await other.goto(`/?link=AAAAAAAAAAAAAAAAAAAAAA#${'A'.repeat(43)}`);
  await expect(other.getByTestId('link-ended')).toBeVisible({ timeout: 20_000 });
  await ctx.close();
});
