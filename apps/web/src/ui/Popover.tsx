import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button, GlassPanel } from './components.js';
import { cx } from './cx.js';
import { Icon, type IconName } from './Icon.js';

/**
 * A small button that opens a glass popover (help, overflow menus, status). Closes on outside click
 * or Escape. `children` may be a function that receives `close`.
 */
export function PopoverButton({
  icon,
  label,
  showLabel,
  testId,
  panelTestId,
  align = 'right',
  up,
  className,
  variant = 'ghost',
  disclosure = false,
  children,
}: {
  icon: IconName;
  label: string;
  showLabel?: boolean;
  testId?: string;
  panelTestId?: string;
  align?: 'left' | 'right';
  /** Open upwards (bottom bars). */
  up?: boolean;
  className?: string;
  variant?: 'ghost' | 'secondary';
  /** Use the disclosure pattern for inline controls with ordinary Tab order. */
  disclosure?: boolean;
  children: ReactNode | ((close: (restoreFocus?: boolean) => void) => ReactNode);
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (disclosure) {
          // The disclosure handles Escape before it reaches page shortcuts.
          e.preventDefault();
          e.stopPropagation();
        }
        setOpen(false);
        // Focus goes back to the button that opened it.
        trigger.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [disclosure, open]);
  const close = (restoreFocus = false) => {
    if (restoreFocus) trigger.current?.focus();
    setOpen(false);
  };
  return (
    <div
      ref={root}
      className="relative"
      onBlur={
        disclosure && open
          ? (event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
            }
          : undefined
      }
    >
      <Button
        variant={variant}
        size="sm"
        aria-label={label}
        title={label}
        ref={trigger}
        aria-haspopup={disclosure ? undefined : true}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        data-testid={testId}
        onClick={() => setOpen((o) => !o)}
        className={cx('!px-2.5', className)}
      >
        <Icon name={icon} />
        {showLabel && <span>{label}</span>}
      </Button>
      {open && (
        <GlassPanel
          level={3}
          id={panelId}
          data-testid={panelTestId}
          className={cx(
            'ds-popover absolute z-50 min-w-56 p-2',
            align === 'right' ? 'right-0' : 'left-0',
            up ? 'bottom-full mb-2' : 'top-full mt-2',
          )}
        >
          {typeof children === 'function' ? children(close) : children}
        </GlassPanel>
      )}
    </div>
  );
}

export interface MenuEntry {
  label: string;
  onSelect: () => void;
  testId?: string;
  icon?: IconName;
  hint?: string;
  disabled?: boolean;
}

/** An overflow ("more") menu: secondary actions behind one quiet button. */
export function OverflowMenu({
  entries,
  label = 'More actions',
  testId,
  align,
  up,
}: {
  entries: MenuEntry[];
  label?: string;
  testId?: string;
  align?: 'left' | 'right';
  up?: boolean;
}) {
  return (
    <PopoverButton
      icon="more"
      label={label}
      {...(testId ? { testId } : {})}
      {...(align ? { align } : {})}
      {...(up ? { up } : {})}
    >
      {(close) => (
        <div role="menu" aria-label={label} className="flex flex-col">
          {entries.map((e) => (
            <button
              key={e.label}
              type="button"
              role="menuitem"
              data-testid={e.testId}
              disabled={e.disabled}
              onClick={() => {
                close();
                e.onSelect();
              }}
              className="ds-menu-item"
            >
              {e.icon && <Icon name={e.icon} size={16} />}
              <span className="flex-1 text-left">{e.label}</span>
              {e.hint && <span className="text-xs text-fg-3">{e.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </PopoverButton>
  );
}
