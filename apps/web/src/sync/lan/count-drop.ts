import { COUNT_URL, MAX_FILE, encodeTicket, type Ticket } from '@dawa/sync/count-link';

type Offer = { pack: File } | { review: (file: File, active: () => boolean) => Promise<boolean> };
type Address = Pick<Ticket, 'addrs' | 'ufrag' | 'pwd' | 'fingerprint'>;
export const TICKET_MS = 120000;

// One invitation for the current foreground count panel. No ledger operations,
// durable grants or sync credentials. Closing or locking the till cancels it.
export class CountDrop {
  private current: {
    key: string;
    expires: number;
    offer: Offer;
    done: () => void;
    active: () => boolean;
    used: boolean;
  } | null = null;
  cancel() {
    this.current = null;
  }
  invite(address: Address, offer: Offer, active: () => boolean, done: () => void) {
    const key = Array.from(crypto.getRandomValues(new Uint8Array(24)), (n) =>
      n.toString(16).padStart(2, '0'),
    ).join('');
    const item = { key, expires: Date.now() + TICKET_MS, offer, done, active, used: false };
    this.current = item;
    const qr = encodeTicket({ ...address, key, direction: 'pack' in offer ? 'pack' : 'count' });
    return {
      qr,
      cancel: () => {
        if (this.current === item) this.cancel();
      },
    };
  }
  readonly url = COUNT_URL;
  async handle(req: Request, challenge: string) {
    const item = this.current;
    const refuse = () => new Response(null, { status: 403 });
    if (
      !item ||
      item.used ||
      req.method !== 'POST' ||
      req.url !== this.url ||
      req.headers.get('x-count-key') !== item.key ||
      !challenge ||
      req.headers.get('x-count-session') !== challenge
    )
      return refuse();
    const { offer } = item;
    const live = () => this.current === item && Date.now() < item.expires && item.active();
    if (!live() || req.headers.get('x-count-kind') !== ('pack' in offer ? 'pack' : 'count'))
      return refuse();
    item.used = true;
    const body = await req.arrayBuffer();
    if (!live() || body.byteLength > MAX_FILE) return refuse();
    let result: Response;
    if ('pack' in offer) {
      if (body.byteLength || offer.pack.size > MAX_FILE) return refuse();
      result = new Response(offer.pack);
    } else {
      if (!body.byteLength) return refuse();
      const ok = await offer.review(
        new File([body], 'phone-count.json', { type: 'application/json' }),
        live,
      );
      if (!ok) {
        if (live()) {
          this.cancel();
          item.done();
        }
        return refuse();
      }
      result = new Response(null, { status: 204 });
    }
    this.cancel();
    item.done();
    return result;
  }
}
export const countDrop = new CountDrop();
