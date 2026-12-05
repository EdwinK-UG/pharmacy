import {
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type TableHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import { cx } from './cx.js';
import { Icon, type IconName } from './Icon.js';
import { LayerContext } from './layer-context.js';
import { ToastContext } from './toast-context.js';

/** The colour-coded parts of the product. Each has a solid, a soft tint and an ink (text) colour. */
export type Area = 'sales' | 'stock' | 'wholesale' | 'reports' | 'alerts' | 'admin';
/** Stock status colours: never used alone, always with a word or icon. */
export type StatusTone = 'expired' | 'low' | 'ok' | 'near' | 'quarantine';
export type PillTone = 'neutral' | 'brand' | Area | StatusTone | 'solid-alert' | 'solid-ok';

/* GlassPanel ---------------------------------------------------------------------------------- */

export interface GlassPanelProps extends HTMLAttributes<HTMLElement> {
  /** 0 inset, 1 panel (default), 2 raised (toolbars), 3 overlay (modals, menus). */
  level?: 0 | 1 | 2 | 3;
  area?: Area;
  as?: 'div' | 'section' | 'header' | 'aside' | 'article' | 'nav';
}

export const GlassPanel = forwardRef<HTMLElement, GlassPanelProps>(function GlassPanel(
  { level = 1, area, as: Tag = 'div', className, ...rest },
  ref,
) {
  return (
    <Tag
      ref={ref as never}
      data-level={level}
      {...(area ? { 'data-area': area } : {})}
      className={cx('ds-glass', className)}
      {...rest}
    />
  );
});

/* Toolbar ------------------------------------------------------------------------------------- */

export function Toolbar({ className, ...rest }: HTMLAttributes<HTMLElement> & { area?: Area }) {
  return <GlassPanel level={2} className={cx('ds-toolbar', className)} {...rest} />;
}

/* SegmentedNav -------------------------------------------------------------------------------- */

export interface NavItem {
  id: string;
  label: string;
  testId?: string;
  area?: Area;
  icon?: IconName;
  badge?: ReactNode;
  ariaLabel?: string;
}

/**
 * The main navigation: a pill-shaped segmented control. On a phone it scrolls sideways inside its
 * own track (the page itself never scrolls sideways). Items stay plain buttons.
 */
export function SegmentedNav({
  items,
  value,
  onChange,
  label,
  className,
}: {
  items: NavItem[];
  value: string;
  onChange: (id: string) => void;
  label: string;
  className?: string;
}) {
  return (
    <nav aria-label={label} className={cx('ds-seg', className)}>
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          data-testid={it.testId}
          data-area={it.area ?? 'sales'}
          aria-current={value === it.id ? 'page' : undefined}
          aria-label={it.ariaLabel}
          onClick={() => onChange(it.id)}
          className="ds-seg-item"
        >
          {it.icon && <Icon name={it.icon} />}
          {it.label}
          {it.badge}
        </button>
      ))}
    </nav>
  );
}

/* Button -------------------------------------------------------------------------------------- */

export type ButtonVariant =
  | 'secondary'
  | 'primary'
  | 'success'
  | 'danger'
  | 'warm'
  | 'ghost'
  | 'tonal';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  /** Tints the `tonal` variant with an area colour. */
  area?: Area;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', area, className, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      data-variant={variant}
      data-size={size}
      {...(area ? { 'data-area': area } : {})}
      className={cx('ds-btn', className)}
      {...rest}
    />
  );
});

/* Pill / Badge -------------------------------------------------------------------------------- */

export function Pill({
  tone = 'neutral',
  dot,
  as,
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLElement> & {
  tone?: PillTone;
  dot?: boolean;
  as?: 'span' | 'button';
}) {
  const props = {
    'data-tone': tone,
    ...(dot ? { 'data-dot': '' } : {}),
    className: cx('ds-pill', className),
    ...rest,
  };
  return as === 'button' ? (
    <button type="button" {...(props as ButtonHTMLAttributes<HTMLButtonElement>)}>
      {children}
    </button>
  ) : (
    <span {...props}>{children}</span>
  );
}

/** Expired / low / OK, always with its word. */
export function StatusPill({ status, label }: { status: StatusTone; label?: string }) {
  const text =
    label ??
    {
      expired: 'Expired',
      low: 'Low stock',
      ok: 'In stock',
      near: 'Near expiry',
      quarantine: 'Quarantine',
    }[status];
  return (
    <Pill tone={status} dot data-status={status}>
      {text}
    </Pill>
  );
}

/* StatCard ------------------------------------------------------------------------------------ */

export function StatCard({
  label,
  value,
  hint,
  area = 'sales',
  icon,
  className,
  ...rest
}: Omit<HTMLAttributes<HTMLElement>, 'children'> & {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  area?: Area;
  icon?: IconName;
}) {
  return (
    <GlassPanel area={area} className={cx('ds-stat', className)} {...rest}>
      <div className="ds-stat-label">
        {icon && (
          <span className="ds-stat-icon">
            <Icon name={icon} size={16} />
          </span>
        )}
        {label}
      </div>
      <div className="ds-stat-value ds-num">{value}</div>
      {hint && <div className="ds-stat-hint">{hint}</div>}
    </GlassPanel>
  );
}

/* Input --------------------------------------------------------------------------------------- */

export const Input = forwardRef<
  HTMLInputElement,
  InputHTMLAttributes<HTMLInputElement> & { size?: never; large?: boolean; icon?: IconName }
>(function Input({ large, icon, className, ...rest }, ref) {
  const input = (
    <input
      ref={ref}
      {...(large ? { 'data-size': 'lg' } : {})}
      className={cx('ds-input', className)}
      {...rest}
    />
  );
  if (!icon) return input;
  return (
    <div className="ds-search">
      <Icon name={icon} />
      {input}
    </div>
  );
});

export function FieldLabel({
  className,
  ...rest
}: HTMLAttributes<HTMLLabelElement> & { htmlFor?: string }) {
  return <label className={cx('ds-field-label', className)} {...rest} />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="ds-kbd">{children}</kbd>;
}

/* Table --------------------------------------------------------------------------------------- */

/** A glass table. Wrap a normal <thead>/<tbody>; numeric cells take `className="ds-right ds-num"`. */
export function Table({
  className,
  wrapClassName,
  ...rest
}: TableHTMLAttributes<HTMLTableElement> & { wrapClassName?: string }) {
  return (
    <GlassPanel className={cx('ds-table-wrap', wrapClassName)}>
      <table className={cx('ds-table', className)} {...rest} />
    </GlassPanel>
  );
}

/* Banner (inline notice) ---------------------------------------------------------------------- */

export function Banner({
  tone = 'brand',
  className,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { tone?: StatusTone | 'brand' }) {
  return <div data-tone={tone} className={cx('ds-banner', className)} {...rest} />;
}

/* Modal / Sheet ------------------------------------------------------------------------------- */

/**
 * A dialog on a glass sheet over a dimmed backdrop. On a phone it slides up as a bottom sheet.
 * It only presents: closing and keyboard handling stay with the caller.
 */
export function Modal({
  label,
  children,
  size,
  className,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, 'role' | 'aria-label'> & {
  label: string;
  size?: 'sm' | 'md';
}) {
  // Drawn in the shell's layer host (see layer-context.ts), never in <body>: the lock screen's `inert`
  // wrapper must cover it, and a `backdrop-filter` ancestor (the glass header) must not contain it.
  const host = useContext(LayerContext);
  const scrim = useRef<HTMLDivElement>(null);
  // The element that had focus when the dialog opened, read once during the first render (before
  // the dialog or a child's autoFocus takes it). StrictMode runs the effect below twice in development;
  // reading it here keeps it the opener both times.
  const [opener] = useState<HTMLElement | null>(() =>
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  // Focus moves into the dialog when it opens, stays there while Tab is pressed, and goes back to
  // the opener when the dialog closes, unless a caller has put it somewhere else on purpose.
  useEffect(() => {
    const dialog = scrim.current?.querySelector<HTMLElement>('[role="dialog"]');
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.setAttribute('tabindex', '-1');
      dialog.focus({ preventScroll: true });
    }
    return () => {
      const active = document.activeElement;
      // Focus was lost with the dialog (it is on <body>, or still inside the dialog that is going).
      const lost = !active || active === document.body || (dialog?.contains(active) ?? false);
      if (opener?.isConnected && lost) opener.focus({ preventScroll: true });
    };
  }, [opener]);
  const trapTab = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const dialog = scrim.current?.querySelector<HTMLElement>('[role="dialog"]');
    if (!dialog) return;
    const items = [
      ...dialog.querySelectorAll<HTMLElement>(
        'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((el) => !(el as HTMLButtonElement).disabled && el.getClientRects().length > 0);
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) {
      e.preventDefault();
      return;
    }
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialog)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    } else if (!dialog.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  };
  const overlay = (
    <div ref={scrim} className="ds-scrim" data-sheet="" onKeyDown={trapTab}>
      <GlassPanel
        level={3}
        {...rest}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-size={size}
        className={cx('ds-modal', className)}
      >
        {children}
      </GlassPanel>
    </div>
  );
  return host ? createPortal(overlay, host) : overlay;
}

/* Toast --------------------------------------------------------------------------------------- */

interface ToastItem {
  id: number;
  text: string;
  area?: Area | undefined;
}
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);
  const push = useCallback((text: string, area?: Area) => {
    const id = next.current++;
    setItems((prev) => [...prev.slice(-2), { id, text, area }]);
    window.setTimeout(() => setItems((prev) => prev.filter((t) => t.id !== id)), 5000);
  }, []);
  const value = useMemo(() => push, [push]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="ds-toast-region" role="status" aria-live="polite">
        {items.map((t) => (
          <GlassPanel
            key={t.id}
            level={3}
            {...(t.area ? { area: t.area } : {})}
            className="ds-toast"
            style={{ borderTopWidth: 1 }}
          >
            <Icon name="sparkle" size={18} />
            <span>{t.text}</span>
          </GlassPanel>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
