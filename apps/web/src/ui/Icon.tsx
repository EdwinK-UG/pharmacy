import type { SVGProps } from 'react';

/**
 * A small original icon set (24x24 grid, 1.8 stroke, round caps). Drawn for this app; not taken from
 * any platform's symbol library.
 */
const PATHS = {
  cart: 'M3.5 4h2.2l1.6 9.2a1.6 1.6 0 0 0 1.6 1.3h7.4a1.6 1.6 0 0 0 1.6-1.2L19.5 8H6.2 M9.5 19.2h.01 M16.5 19.2h.01',
  box: 'M4 7.5 12 3.5l8 4v9l-8 4-8-4v-9Z M4 7.5l8 4 8-4 M12 11.5v9',
  truck:
    'M3 6.5h10v9H3z M13 9.5h4l3 3v3h-7z M7 18.5a1.7 1.7 0 1 0 0-.01 M17 18.5a1.7 1.7 0 1 0 0-.01',
  chart: 'M4.5 19.5h15 M7.5 16v-4.5 M12 16V7.5 M16.5 16v-6.5',
  bell: 'M6.5 16.5v-5a5.5 5.5 0 0 1 11 0v5l1.5 1.5H5l1.5-1.5Z M10 20.5a2 2 0 0 0 4 0',
  users:
    'M9 11.5a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z M3.5 19.5c.4-3 2.6-4.7 5.5-4.7s5.1 1.7 5.5 4.7 M16 5.6a3.1 3.1 0 0 1 0 5.8 M17.5 14.9c1.8.5 3 2 3.3 4.6',
  shield: 'M12 3.5 5 6v5.6c0 4.2 2.8 7.4 7 8.9 4.2-1.5 7-4.7 7-8.9V6l-7-2.5Z M9 12l2.2 2.2L15.2 10',
  doc: 'M7 3.5h7l4 4v13H7z M14 3.5v4h4 M9.5 12h5 M9.5 15.5h5',
  key: 'M8.5 14.5a4 4 0 1 1 3.4-6.1L20 10.5v3h-2v2h-2.4l-2.1-2.1 M7.6 11.6h.01',
  cloud: 'M7 18.5a4 4 0 0 1-.6-7.9 5.5 5.5 0 0 1 10.6 1.4 3.3 3.3 0 0 1 0 6.5H7Z',
  lock: 'M6.5 11h11v8.5h-11z M8.7 11V8.2a3.3 3.3 0 0 1 6.6 0V11',
  switch: 'M7 7.5h11l-3-3 M17 16.5H6l3 3',
  search: 'M10.8 17.3a6.5 6.5 0 1 1 0-13 6.5 6.5 0 0 1 0 13Z M15.6 15.6l4.4 4.4',
  scan: 'M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8 M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8 M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16 M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16 M4 12h16',
  sun: 'M12 16.2a4.2 4.2 0 1 0 0-8.4 4.2 4.2 0 0 0 0 8.4Z M12 2.8v2 M12 19.2v2 M2.8 12h2 M19.2 12h2 M5.5 5.5l1.4 1.4 M17.1 17.1l1.4 1.4 M18.5 5.5l-1.4 1.4 M6.9 17.1l-1.4 1.4',
  moon: 'M19.5 14.6A7.6 7.6 0 0 1 9.4 4.5a7.6 7.6 0 1 0 10.1 10.1Z',
  sparkle:
    'M12 3.5l1.7 5 5 1.7-5 1.7-1.7 5-1.7-5-5-1.7 5-1.7 1.7-5Z M19 16.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8Z',
  wifiOff:
    'M4 9.2a12 12 0 0 1 4-2.3 M20 9.2a12 12 0 0 0-5.6-3 M7.5 12.8a7 7 0 0 1 3-1.6 M16.5 12.8a7 7 0 0 0-1.6-1.2 M10 16.2a3.4 3.4 0 0 1 4 0 M12 19.5h.01 M3.5 3.5l17 17',
  clock: 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z M12 7.5V12l3 2',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  warn: 'M12 4 3 19.5h18L12 4Z M12 10v4.2 M12 17h.01',
  x: 'M6 6l12 12 M18 6 6 18',
  pause: 'M9 6v12 M15 6v12',
  cross: 'M9.5 4h5v5.5H20v5h-5.5V20h-5v-5.5H4v-5h5.5V4Z',
  camera: 'M4 8.5h3l1.5-2.5h7L17 8.5h3v10H4z M12 16.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z',
  help: 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z M9.6 9.5a2.5 2.5 0 1 1 3.6 2.2c-.8.4-1.2 1-1.2 1.8 M12 16.5h.01',
  more: 'M6 12h.01 M12 12h.01 M18 12h.01',
  tag: 'M3.5 12.2V4.5h7.7l9 9a1.5 1.5 0 0 1 0 2.1l-5.6 5.6a1.5 1.5 0 0 1-2.1 0l-9-9Z M8 8.5h.01',
  plus: 'M12 5v14 M5 12h14',
  settings:
    'M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z M19 12a7 7 0 0 0-.1-1.2l1.8-1.4-1.8-3.1-2.1.8a7 7 0 0 0-2-1.2L14.4 3h-3.6l-.4 2.9a7 7 0 0 0-2 1.2l-2.1-.8-1.8 3.1 1.8 1.4a7 7 0 0 0 0 2.4l-1.8 1.4 1.8 3.1 2.1-.8a7 7 0 0 0 2 1.2l.4 2.9h3.6l.4-2.9a7 7 0 0 0 2-1.2l2.1.8 1.8-3.1-1.8-1.4c.1-.4.1-.8.1-1.2Z',
  card: 'M3.5 6.5h17v11h-17z M3.5 10.5h17 M7 15h3',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({
  name,
  size = 18,
  ...rest
}: { name: IconName; size?: number } & Omit<SVGProps<SVGSVGElement>, 'name'>) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
