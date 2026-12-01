import type { ReactNode } from 'react';
import { PopoverButton } from './Popover.js';
import type { Area, NavItem } from './components.js';
import { cx } from './cx.js';
import { Icon } from './Icon.js';

/** One destination: an icon with a short label. Active = a soft glass chip in the area's colour. */
function NavButton({
  item,
  active,
  onSelect,
}: {
  item: NavItem;
  active: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      data-testid={item.testId}
      data-area={item.area ?? 'sales'}
      aria-current={active ? 'page' : undefined}
      aria-label={item.ariaLabel ?? item.label}
      onClick={() => onSelect(item.id)}
      className="ds-nav-item"
    >
      {item.icon && <Icon name={item.icon} size={22} />}
      <span className="ds-nav-label">{item.label}</span>
    </button>
  );
}

/** The "More" destinations (Users, Backups, Licence, Audit ...) behind one quiet button. */
function MoreMenu({
  items,
  value,
  onSelect,
  up,
  trigger,
}: {
  items: NavItem[];
  value: string;
  onSelect: (id: string) => void;
  up?: boolean;
  trigger: 'rail' | 'bar';
}) {
  const active = items.some((i) => i.id === value);
  return (
    <PopoverButton
      icon="more"
      label="More"
      showLabel
      testId="nav-more"
      align={trigger === 'rail' ? 'left' : 'right'}
      {...(up ? { up } : {})}
      className={cx('ds-nav-item ds-nav-more', active && 'is-active')}
    >
      {(close) => (
        <div role="menu" aria-label="More" className="flex flex-col">
          {items.map((it) => (
            <button
              key={it.id}
              type="button"
              role="menuitem"
              data-testid={it.testId}
              aria-current={value === it.id ? 'page' : undefined}
              onClick={() => {
                close();
                onSelect(it.id);
              }}
              className="ds-menu-item"
              data-area={it.area ?? 'admin'}
            >
              {it.icon && <Icon name={it.icon} size={16} />}
              <span className="flex-1 text-left">{it.label}</span>
            </button>
          ))}
        </div>
      )}
    </PopoverButton>
  );
}

/** Desktop and tablet: a calm rail on the left (icons and short labels; wider with the name on big screens). */
export function Sidebar({
  primary,
  more,
  value,
  onSelect,
  logo,
}: {
  primary: NavItem[];
  more: NavItem[];
  value: string;
  onSelect: (id: string) => void;
  logo: ReactNode;
}) {
  return (
    <aside className="ds-side ds-glass" data-level="2" aria-label="Navigation">
      <div className="ds-side-logo">{logo}</div>
      <nav aria-label="Main" className="ds-side-nav">
        {primary.map((it) => (
          <NavButton key={it.id} item={it} active={value === it.id} onSelect={onSelect} />
        ))}
      </nav>
      <div className="ds-side-foot">
        {more.length > 0 && (
          <MoreMenu items={more} value={value} onSelect={onSelect} trigger="rail" up />
        )}
      </div>
    </aside>
  );
}

/** Phone: a bottom bar with the first four destinations and More (the rest). */
export function BottomBar({
  primary,
  more,
  value,
  onSelect,
}: {
  primary: NavItem[];
  more: NavItem[];
  value: string;
  onSelect: (id: string) => void;
}) {
  const onBar = primary.slice(0, 4);
  const overflow = [...primary.slice(4), ...more];
  return (
    <nav aria-label="Main" className="ds-bottombar ds-glass" data-level="3">
      {onBar.map((it) => (
        <NavButton key={it.id} item={it} active={value === it.id} onSelect={onSelect} />
      ))}
      {overflow.length > 0 && (
        <MoreMenu items={overflow} value={value} onSelect={onSelect} trigger="bar" up />
      )}
    </nav>
  );
}

/**
 * A quiet status light with a tooltip (offline-ready, backup, licence). The words are there for
 * screen readers and tests; colour is never the only signal because the tooltip and the Alerts
 * centre say it in words.
 */
export function StatusDot({
  tone,
  label,
  onClick,
  testId,
  className,
  pulse,
}: {
  tone: 'ok' | 'low' | 'expired' | 'neutral';
  label: string;
  onClick?: () => void;
  testId?: string;
  className?: string;
  pulse?: boolean;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      data-tone={tone}
      data-pulse={pulse ? 'true' : undefined}
      title={label}
      aria-label={label}
      onClick={onClick}
      className={cx('ds-dot', className)}
    >
      <span className="sr-only">{label}</span>
    </button>
  );
}

export type { Area };
