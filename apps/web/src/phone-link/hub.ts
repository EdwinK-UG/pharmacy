/**
 * Routes what the phone sends to whatever the person is doing on the PC (ADR-023). A screen
 * registers handlers while it is on show; the latest registered handler for a kind gets the item.
 * A barcode is typed-in, as a USB scanner would: it is never kept for later (a stale scan landing
 * in a till is dangerous). A photo nobody wants yet waits, a few at most, until a screen asks.
 */
export type PhoneItem =
  | { kind: 'barcode'; text: string }
  | { kind: 'invoice'; file: File; set?: string; page?: number }
  | { kind: 'pack'; file: File };

export type PhoneItemKind = PhoneItem['kind'];

/** A handler returns `false` to say "not now": the photo then waits in the inbox. */
export interface PhoneHandlers {
  barcode?: (text: string) => unknown;
  invoice?: (file: File, meta: { set?: string; page?: number }) => unknown;
  pack?: (file: File) => unknown;
}

/** `locked`: the till is locked, so nothing was handled (a photo waits, a barcode is refused). */
export type Delivery = 'handled' | 'waiting' | 'dropped' | 'locked';

const INBOX_MAX = 6;

interface Entry {
  handlers: PhoneHandlers;
}

export class PhoneHub {
  private stack: Entry[] = [];
  private inbox: Extract<PhoneItem, { file: File }>[] = [];
  private locked = false;
  private listeners = new Set<(item: PhoneItem, result: Delivery) => void>();

  /** Registers a screen's handlers. Returns the function that takes them away (call it on unmount). */
  register(handlers: PhoneHandlers): () => void {
    const entry: Entry = { handlers };
    this.stack.push(entry);
    void this.drain();
    return () => {
      this.stack = this.stack.filter((e) => e !== entry);
    };
  }

  /**
   * While the till is locked (nobody signed in) nothing is handled: screens stay mounted behind the
   * lock, so without this a paired phone could still add to a cart or start a paid reading.
   */
  setLocked(locked: boolean): void {
    this.locked = locked;
    if (!locked) void this.drain();
  }

  /** Observe every item and what happened to it (the toast uses this). */
  subscribe(fn: (item: PhoneItem, result: Delivery) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private handlerFor<K extends PhoneItemKind>(kind: K): PhoneHandlers[K] | undefined {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const h = this.stack[i]?.handlers[kind];
      if (h) return h;
    }
    return undefined;
  }

  private async run(item: PhoneItem): Promise<boolean> {
    if (item.kind === 'barcode') {
      const h = this.handlerFor('barcode');
      return h ? h(item.text) !== false : false;
    }
    if (item.kind === 'pack') {
      const h = this.handlerFor('pack');
      return h ? (await h(item.file)) !== false : false;
    }
    const h = this.handlerFor('invoice');
    if (!h) return false;
    const meta: { set?: string; page?: number } = {};
    if (item.set !== undefined) meta.set = item.set;
    if (item.page !== undefined) meta.page = item.page;
    return (await h(item.file, meta)) !== false;
  }

  /** Hands an item to the right screen. Photos with no taker wait in the inbox. */
  async deliver(item: PhoneItem): Promise<Delivery> {
    let result: Delivery;
    if (this.locked) {
      result = 'locked';
      if (item.kind !== 'barcode') this.hold(item);
    } else if (await this.run(item)) result = 'handled';
    else if (item.kind === 'barcode') result = 'dropped';
    else {
      this.hold(item);
      result = 'waiting';
    }
    for (const l of this.listeners) l(item, result);
    return result;
  }

  private hold(item: Extract<PhoneItem, { file: File }>): void {
    this.inbox.push(item);
    if (this.inbox.length > INBOX_MAX) this.inbox.shift();
  }

  private draining: Promise<void> | null = null;
  /** Offers waiting photos to the handlers again (when a screen opens, or says it is ready). */
  drain(): Promise<void> {
    this.draining = (this.draining ?? Promise.resolve()).then(async () => {
      if (this.locked) return;
      const waiting = this.inbox;
      this.inbox = [];
      for (const item of waiting) {
        if (!(await this.run(item))) this.inbox.push(item);
      }
    });
    return this.draining;
  }

  waiting(): number {
    return this.inbox.length;
  }
}

/** The one hub of this page. */
export const phoneHub = new PhoneHub();
