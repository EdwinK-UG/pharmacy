import {
  CLOUD_IMAGE_LONG_EDGE,
  newItemId,
  newLinkToken,
  parseLinkAddress,
  toB64u,
} from '@dawa/cloud-reading';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resizeToJpeg } from '../reading/resize.js';
import { useServiceWorker } from '../pwa.js';
import { Banner, Button, GlassPanel, Input } from '../ui/components.js';
import { Icon } from '../ui/Icon.js';
import { LinkScanner } from './LinkScanner.js';
import { beep } from './scan-feedback.js';
import {
  LinkRequestError,
  PhoneClient,
  phoneTokenFor,
  resolveLinkAddress,
} from './phone-client.js';
import { relayBaseUrl } from './relay-url.js';

/**
 * The phone page of the phone link (ADR-023). A separate, small app inside the same page: it opens
 * no ledger and asks for no licence, because it holds nothing and sells nothing. It sends photos and
 * barcodes, encrypted on this phone, to the PC that showed the QR code. See docs/adr/023-phone-link.md.
 */

type Conn =
  | { s: 'connecting' }
  | { s: 'paired'; pharmacy: string | null; retrying: boolean }
  | { s: 'invalid' }
  | { s: 'ended' }
  | { s: 'full' }
  | { s: 'offline' };

type Sent = {
  id: string;
  label: string;
  state: 'sending' | 'sent' | 'received' | 'failed';
};

interface Page {
  id: string;
  blob: Blob;
  url: string;
}

/** While an item awaits the PC's acknowledgement, and otherwise (the page open, nothing sent). */
const STATUS_POLL_MS = 4000;
const STATUS_IDLE_POLL_MS = 30_000;
const DEADLINE_KEY = 'dawa-link-phone-expiry';

export function PhoneLinkApp() {
  const addr = useMemo(() => {
    let store: Storage | null = null;
    try {
      store = window.sessionStorage;
    } catch {
      store = null;
    }
    return resolveLinkAddress(
      window.location,
      store,
      (url) => window.history.replaceState(null, '', url),
      parseLinkAddress,
      toB64u,
    );
  }, []);
  const [conn, setConn] = useState<Conn>(addr ? { s: 'connecting' } : { s: 'invalid' });
  const [sent, setSent] = useState<Sent[]>([]);
  const [mode, setMode] = useState<'home' | 'invoice' | 'pack' | 'scan'>('home');
  const [pages, setPages] = useState<Page[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const clientRef = useRef<PhoneClient | null>(null);
  const expiresAtRef = useRef<number | null>(null);
  const pokeRef = useRef<(() => void) | null>(null);
  const sentRef = useRef<Sent[]>([]);
  sentRef.current = sent;
  const [count, setCount] = useState(0);
  const [typed, setTyped] = useState('');
  useServiceWorker(false);

  const stop = useCallback((status: 'ended' | 'full' | 'invalid') => {
    clientRef.current = null;
    setConn({ s: status });
    setMode('home');
    setSent((items) =>
      items.map((item) =>
        item.state === 'sending' || item.state === 'sent' ? { ...item, state: 'failed' } : item,
      ),
    );
  }, []);

  // Join, then keep an eye on the link: the PC may disconnect it or it may expire.
  useEffect(() => {
    if (!addr) return;
    let alive = true;
    let timer = 0;
    let expiryTimer = 0;
    let onVisible: (() => void) | null = null;
    const checkDeadline = () => {
      window.clearTimeout(expiryTimer);
      if (expiresAtRef.current === null) return true;
      const remaining = expiresAtRef.current - Date.now();
      if (remaining <= 0) {
        window.clearTimeout(timer);
        stop('ended');
        return false;
      }
      expiryTimer = window.setTimeout(checkDeadline, remaining);
      return true;
    };
    const rememberDeadline = (deadline: number) => {
      const expiresAt = Math.min(expiresAtRef.current ?? deadline, deadline);
      if (expiresAtRef.current === expiresAt) return checkDeadline();
      expiresAtRef.current = expiresAt;
      try {
        window.sessionStorage.setItem(
          DEADLINE_KEY,
          JSON.stringify({ sessionId: addr.sessionId, expiresAt }),
        );
      } catch {
        // The current page still keeps the deadline if session storage is unavailable.
      }
      return checkDeadline();
    };
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(DEADLINE_KEY) ?? 'null') as {
        sessionId: string;
        expiresAt: number;
      } | null;
      if (saved?.sessionId === addr.sessionId && Number.isFinite(saved.expiresAt)) {
        expiresAtRef.current = saved.expiresAt;
      }
    } catch {
      // A missing or damaged record will be refreshed when the relay can be reached.
    }
    if (!checkDeadline()) return;
    window.addEventListener('focus', checkDeadline);
    void (async () => {
      let storage: Storage | null = null;
      try {
        storage = window.localStorage;
      } catch {
        storage = null;
      }
      const token = await phoneTokenFor(storage, addr.sessionId, newLinkToken);
      if (!alive || !checkDeadline()) return;
      const client: PhoneClient = new PhoneClient({
        baseUrl: relayBaseUrl(),
        sessionId: addr.sessionId,
        key: addr.key,
        token,
        canRequest: () =>
          alive &&
          clientRef.current === client &&
          (expiresAtRef.current === null || expiresAtRef.current > Date.now()),
      });
      clientRef.current = client;
      let joined = false;
      let polling = false;
      const reportUnavailable = () => {
        setConn((prev) => {
          if (prev.s === 'ended') return prev;
          if (prev.s === 'paired') return { ...prev, retrying: true };
          return joined ? { s: 'paired', pharmacy: null, retrying: true } : { s: 'offline' };
        });
      };
      const poll = async () => {
        timer = 0;
        if (!alive || clientRef.current !== client || polling || !checkDeadline()) return;
        polling = true;
        try {
          if (!joined) {
            const expiresAt = await client.join();
            if (!alive || clientRef.current !== client || !rememberDeadline(expiresAt)) return;
            joined = true;
          }
          const st = await client.status();
          if (!alive || clientRef.current !== client || !rememberDeadline(st.expiresAt)) return;
          setConn((prev) =>
            prev.s === 'ended' ? prev : { s: 'paired', pharmacy: st.pharmacy, retrying: false },
          );
          const acked = new Set(st.acked);
          setSent((prev) =>
            prev.map((x) =>
              x.state !== 'received' && acked.has(x.id) ? { ...x, state: 'received' } : x,
            ),
          );
        } catch (err) {
          if (!alive || clientRef.current !== client || !checkDeadline()) return;
          if (err instanceof LinkRequestError) {
            if (err.ended) return stop('ended');
            if (err.code === 'full') return stop('full');
            if (err.code === 'unauthorized') return stop('invalid');
          }
          reportUnavailable();
        } finally {
          polling = false;
        }
        schedule();
      };
      // Every check is a request on the shared free plan: quick only while something is waiting to
      // be acknowledged, slow otherwise, and none while this page is hidden.
      const schedule = (delay?: number) => {
        if (!alive || clientRef.current !== client) return;
        window.clearTimeout(timer);
        timer = 0;
        if (document.hidden) return;
        const waiting = sentRef.current.some((x) => x.state === 'sending' || x.state === 'sent');
        timer = window.setTimeout(
          () => void poll(),
          delay ?? (waiting ? STATUS_POLL_MS : STATUS_IDLE_POLL_MS),
        );
      };
      pokeRef.current = () => schedule(1500);
      onVisible = () => {
        if (!document.hidden && checkDeadline() && timer === 0) void poll();
      };
      document.addEventListener('visibilitychange', onVisible);
      void poll();
    })();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      window.clearTimeout(expiryTimer);
      window.removeEventListener('focus', checkDeadline);
      if (onVisible) document.removeEventListener('visibilitychange', onVisible);
      pokeRef.current = null;
    };
  }, [addr, stop]);

  const paired = conn.s === 'paired';

  const track = useCallback((id: string, label: string) => {
    setSent((prev) => [{ id, label, state: 'sending' as const }, ...prev].slice(0, 12));
  }, []);
  const mark = useCallback((id: string, state: 'sent' | 'failed') => {
    setSent((prev) =>
      prev.map((x) => (x.id === id && x.state === 'sending' ? { ...x, state } : x)),
    );
  }, []);

  /** Sends one item, retrying a few times on a poor connection (the same id is ignored if repeated). */
  const deliver = useCallback(
    async (
      label: string,
      header: Parameters<PhoneClient['send']>[0],
      photo?: Uint8Array,
    ): Promise<boolean> => {
      const client = clientRef.current;
      if (!client) return false;
      const id = header.id ?? newItemId();
      track(id, label);
      for (let attempt = 0; attempt < 4; attempt++) {
        if (clientRef.current !== client || (expiresAtRef.current ?? 0) <= Date.now()) {
          mark(id, 'failed');
          return false;
        }
        try {
          await client.send({ ...header, id }, photo);
          if (clientRef.current !== client || (expiresAtRef.current ?? 0) <= Date.now()) {
            mark(id, 'failed');
            return false;
          }
          setConn((prev) => (prev.s === 'paired' ? { ...prev, retrying: false } : prev));
          mark(id, 'sent');
          pokeRef.current?.();
          return true;
        } catch (err) {
          if (err instanceof LinkRequestError && err.ended) {
            mark(id, 'failed');
            stop('ended');
            return false;
          }
          if (err instanceof LinkRequestError && err.status === 429) {
            setProblem(err.message);
            mark(id, 'failed');
            return false;
          }
          if (err instanceof LinkRequestError && (err.code === 'network' || err.status >= 500)) {
            setConn((prev) => (prev.s === 'paired' ? { ...prev, retrying: true } : prev));
          }
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        }
      }
      mark(id, 'failed');
      setProblem(
        'Could not confirm delivery. Check your connection and the till before sending again.',
      );
      return false;
    },
    [track, mark, stop],
  );

  const onScan = useCallback(
    (text: string) => {
      beep();
      setCount((n) => n + 1);
      void deliver(`Barcode ${text.slice(0, 20)}`, { kind: 'barcode', text });
    },
    [deliver],
  );

  const addPage = useCallback(async (file: File | null, replaceId?: string) => {
    if (!file) return;
    setProblem(null);
    const page: Page = { id: newItemId(), blob: file, url: URL.createObjectURL(file) };
    setPages((prev) =>
      replaceId ? prev.map((p) => (p.id === replaceId ? page : p)) : [...prev, page],
    );
  }, []);
  const dropPage = useCallback((id: string) => {
    setPages((prev) => {
      prev.filter((p) => p.id === id).forEach((p) => URL.revokeObjectURL(p.url));
      return prev.filter((p) => p.id !== id);
    });
  }, []);

  const sendPages = useCallback(
    async (kind: 'invoice' | 'pack') => {
      if (pages.length === 0 || busy) return;
      setBusy(true);
      setProblem(null);
      const set = newItemId();
      try {
        let n = 0;
        for (const p of pages) {
          n += 1;
          let bytes: Uint8Array;
          try {
            const jpeg = await resizeToJpeg(p.blob, CLOUD_IMAGE_LONG_EDGE[kind]);
            bytes = new Uint8Array(await jpeg.arrayBuffer());
          } catch {
            setProblem('A picture could not be opened. Take it again.');
            return;
          }
          const ok = await deliver(
            kind === 'invoice' ? `Invoice page ${String(n)}` : 'Pack label',
            { kind, set, page: n, mime: 'image/jpeg' },
            bytes,
          );
          if (!ok) return;
        }
        pages.forEach((p) => URL.revokeObjectURL(p.url));
        setPages([]);
        setMode('home');
      } finally {
        setBusy(false);
      }
    },
    [pages, busy, deliver],
  );

  const captureInput = useRef<HTMLInputElement>(null);
  const [retake, setRetake] = useState<string | undefined>(undefined);

  const stateText = (x: Sent['state']) =>
    x === 'sending'
      ? 'Sending…'
      : x === 'sent'
        ? 'Waiting for till confirmation'
        : x === 'received'
          ? 'Received by PC ✓'
          : 'Delivery not confirmed';

  return (
    <main className="mx-auto max-w-xl space-y-4 px-4 py-4" data-testid="phone-link">
      <header className="space-y-1">
        <h1 className="text-xl font-bold">DawaTill · Phone link</h1>
        {paired ? (
          <p className="text-sm text-fg-2" data-testid="link-connected">
            {conn.pharmacy ? `Paired for scans with ${conn.pharmacy}` : 'Paired for scans'}
          </p>
        ) : (
          <p className="text-sm text-fg-3">
            Use your phone to send barcodes and photos to the till.
          </p>
        )}
      </header>

      {conn.s === 'connecting' && (
        <Banner tone="brand" data-testid="link-connecting">
          Pairing this phone for scans…
        </Banner>
      )}
      {(conn.s === 'offline' || (paired && conn.retrying)) && (
        <Banner tone="low" data-testid="link-offline">
          This phone cannot reach the scan service. It will check again.
        </Banner>
      )}
      {conn.s === 'invalid' && (
        <Banner tone="expired" role="alert" data-testid="link-invalid">
          This is not a complete phone link. Scan the QR code on the computer again.
        </Banner>
      )}
      {conn.s === 'ended' && (
        <Banner tone="expired" role="alert" data-testid="link-ended">
          Disconnected or expired. Scan the QR code on the computer again.
        </Banner>
      )}
      {conn.s === 'full' && (
        <Banner tone="expired" role="alert" data-testid="link-full">
          This scan link already has two paired phones. End the link on the computer, then make a
          new QR code and scan it.
        </Banner>
      )}
      {problem && (
        <Banner tone="low" role="alert" data-testid="link-problem">
          {problem}
        </Banner>
      )}

      <input
        ref={captureInput}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        data-testid="link-photo-input"
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null;
          e.target.value = '';
          if (mode === 'pack' && pages[0] && !retake) dropPage(pages[0].id);
          void addPage(f, retake);
          setRetake(undefined);
        }}
      />

      {paired && mode === 'home' && (
        <GlassPanel className="space-y-3 p-4" data-testid="link-home">
          <Button
            size="lg"
            variant="primary"
            className="w-full"
            data-testid="link-btn-invoice"
            onClick={() => {
              setMode('invoice');
              setRetake(undefined);
              captureInput.current?.click();
            }}
          >
            <Icon name="doc" size={20} /> Photograph invoice page
          </Button>
          <Button
            size="lg"
            variant="primary"
            className="w-full"
            data-testid="link-btn-pack"
            onClick={() => {
              setMode('pack');
              setRetake(undefined);
              captureInput.current?.click();
            }}
          >
            <Icon name="camera" size={20} /> Photograph pack label
          </Button>
          <Button
            size="lg"
            variant="primary"
            className="w-full"
            data-testid="link-btn-scan"
            onClick={() => {
              setCount(0);
              setMode('scan');
            }}
          >
            <Icon name="scan" size={20} /> Scan barcodes
          </Button>
        </GlassPanel>
      )}

      {paired && (mode === 'invoice' || mode === 'pack') && (
        <GlassPanel className="space-y-3 p-4" data-testid="link-capture">
          <h2 className="text-lg font-semibold">
            {mode === 'invoice' ? 'Invoice pages' : 'Pack label'}
          </h2>
          <ul className="grid grid-cols-2 gap-2">
            {pages.map((p, i) => (
              <li key={p.id} className="space-y-1" data-testid="link-page">
                <img src={p.url} alt={`Page ${String(i + 1)}`} className="w-full rounded-md" />
                <div className="flex items-center justify-between gap-1 text-sm">
                  <span>{mode === 'invoice' ? `Page ${String(i + 1)}` : 'Photo'}</span>
                  <span className="flex gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid="link-retake"
                      onClick={() => {
                        setRetake(p.id);
                        captureInput.current?.click();
                      }}
                    >
                      Retake
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => dropPage(p.id)}>
                      <Icon name="x" size={14} />
                    </Button>
                  </span>
                </div>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            {(mode === 'invoice' || pages.length === 0) && (
              <Button
                size="lg"
                variant="secondary"
                data-testid="link-add-page"
                onClick={() => {
                  setRetake(undefined);
                  captureInput.current?.click();
                }}
              >
                <Icon name="camera" size={18} />
                {pages.length === 0 ? 'Take photo' : 'Add another page'}
              </Button>
            )}
            <Button
              size="lg"
              variant="primary"
              disabled={pages.length === 0 || busy}
              data-testid="link-send"
              onClick={() => void sendPages(mode)}
            >
              {busy
                ? 'Sending…'
                : mode === 'invoice'
                  ? `Send ${String(pages.length)} page${pages.length === 1 ? '' : 's'}`
                  : 'Send photo'}
            </Button>
            <Button
              size="lg"
              variant="ghost"
              data-testid="link-cancel"
              onClick={() => {
                pages.forEach((p) => URL.revokeObjectURL(p.url));
                setPages([]);
                setMode('home');
              }}
            >
              Cancel
            </Button>
          </div>
        </GlassPanel>
      )}

      {paired && mode === 'scan' && (
        <GlassPanel className="space-y-3 p-4" data-testid="link-scan">
          <LinkScanner onScan={onScan} />
          <p className="text-sm text-fg-2" data-testid="link-scan-count">
            {count === 0
              ? 'Point at a barcode. Each one is sent as soon as it is read.'
              : `${String(count)} barcode${count === 1 ? '' : 's'} captured`}
          </p>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const text = typed.trim();
              if (!text) return;
              setTyped('');
              onScan(text);
            }}
          >
            <Input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder="Or type the barcode number"
              inputMode="numeric"
              autoComplete="off"
              data-testid="link-manual-code"
            />
            <Button type="submit" variant="secondary" data-testid="link-manual-send">
              Send
            </Button>
          </form>
          <Button size="lg" variant="secondary" className="w-full" onClick={() => setMode('home')}>
            Done
          </Button>
        </GlassPanel>
      )}

      {sent.length > 0 && (
        <ul className="space-y-1 text-sm" data-testid="link-sent">
          {sent.map((x) => (
            <li key={x.id} className="flex justify-between gap-2">
              <span>{x.label}</span>
              <span className={x.state === 'failed' ? 'text-fg-3' : 'text-fg-2'}>
                {stateText(x.state)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
