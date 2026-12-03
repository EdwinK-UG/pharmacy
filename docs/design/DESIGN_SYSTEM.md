# DawaTill design system (UI1)

A glass look that is **original**: translucent layered surfaces over a soft brand-coloured backdrop, generous
radii, teal-to-blue gradient accents with warm highlights, crisp type and springy micro-motion, in light and
dark. It is inspired by current desktop "glass" design language but uses no vendor logos, icons, wallpapers,
trademarks or font files. Everything is local: the system font stack, inline SVG icons, CSS gradients
(`pnpm check:dist` stays green; there is no runtime CDN).

Code: `apps/web/src/ui/` (`ds.css` tokens and component CSS, `components.tsx`, `Icon.tsx`, `appearance.ts`,
`AppearanceMenu.tsx`, `Gallery.tsx`). Brand colours are applied at start-up by `brand/apply.ts`.

Screenshots in this document are the baselines of `e2e/visual.spec.ts` (`e2e/visual.spec.ts-snapshots/`; see "Visual snapshots").

## 1. Tokens

All tokens are CSS custom properties on `:root` (`ds.css`). Dark mode follows `prefers-color-scheme`, and the
Appearance menu can force Light or Dark (`<html data-theme="light|dark">`). Tailwind utilities are wired to the
same variables (`index.css`, `@theme inline`): `bg-glass-1`, `text-fg-2`, `rounded-ds-lg`, `bg-area-stock-soft`,
`text-st-expired-ink`, `shadow-ds-2` and so on, so they follow theme, brand pack and reduced-effects mode.

| Group                 | Tokens                                                                                                                                                                                              |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Brand (from the pack) | `--brand-primary-*` (shades), `--brand-primary-rgb`, `--brand-secondary` (primary drifting towards blue, derived), `--brand-accent-rgb`; `--accent`, `--accent-ink`, `--grad-brand`, `--grad-warm`  |
| Text                  | `--fg-1` (main), `--fg-2` (secondary), `--fg-3` (tertiary, still AA), `--fg-on-brand`                                                                                                               |
| Surfaces              | `--canvas`, glass levels `--glass-0` (inset) `-1` (panel) `-2` (raised, toolbars) `-3` (overlay, modals), `--glass-edge`, `--hairline`, `--field-bg`, `--scrim`, `--hover`, `--press`, `--selected` |
| Blur                  | `--bf` (panels), `--bf-strong` (overlays); both `none` in reduced mode                                                                                                                              |
| Depth                 | `--shadow-1..3`, `--inner-light`                                                                                                                                                                    |
| Radius                | `--r-xs` 6, `--r-sm` 10, `--r-md` 14, `--r-lg` 20, `--r-xl` 28, `--r-pill`                                                                                                                          |
| Spacing               | `--sp-1..6` (4 px base)                                                                                                                                                                             |
| Type                  | `--font-ui` (system stack: shows SF on Mac, Segoe UI Variable on Windows), `--font-mono`, `--fs-xs..2xl`, `--fs-display`; `.ds-num` for tabular figures (money, counts)                             |
| Motion                | `--ease-spring` (gentle overshoot), `--ease-out`, `--dur-fast/med/slow` (all `0` in reduced mode)                                                                                                   |
| Areas                 | `--area-{sales,stock,wholesale,reports,alerts,admin}` plus `-soft` (tint) and `-ink` (text)                                                                                                         |
| Status                | `--st-{expired,low,ok}` plus `-soft` and `-ink`                                                                                                                                                     |

### Colour-coded areas

| Area              | Colour       | Used for                       |
| ----------------- | ------------ | ------------------------------ |
| Sales             | brand teal   | Retail POS, tender             |
| Stock / receiving | blue         | Receiving (GRN), stock         |
| Wholesale         | burnt orange | Wholesale desk, discounts      |
| Reports           | violet       | Reports                        |
| Alerts            | rose         | Alerts centre, unread count    |
| Admin             | slate        | Users, licence, backups, audit |

Set `data-area="stock"` on any element (or pass `area` to `GlassPanel`, `Button` tonal, `StatCard`,
`SegmentedNav` items) and the `--area*` variables follow.

### Status colours (expired / low / OK)

Always paired with a word or icon, never colour alone: **Expired** red, **Low stock** amber, **In stock** green.
Use `StatusPill`, `Banner tone="expired|low|ok"`, or the `-ink` text colours on the soft tint.

### Contrast

Text and ink colours are checked at AA (4.5:1) against the worst-case glass surface (a level-1 panel over the
brightest part of the mesh), light and dark: 60 pairs (primary, secondary and tertiary text, the accent ink, every
area and status ink on its soft tint) plus white on each gradient button end. Button gradients end at colours with
at least 4.5:1 against white (`#0e7490`, the blue stop, `#15803d`, `#0f766e`, `#b91c1c`, `#e11d48`). The warm
button uses dark text on amber. When changing a token, re-check it; the numbers are listed in the PR.

## 2. Components

All in `apps/web/src/ui/components.tsx`. They forward `data-testid`, `aria-*` and event props, so existing tests
and roles are unchanged.

### GlassPanel (`level` 0 to 3, optional `area`)

![GlassPanel, light](../../e2e/visual.spec.ts-snapshots/ds-glass-light-chromium-linux.png)
![GlassPanel, dark](../../e2e/visual.spec.ts-snapshots/ds-glass-dark-chromium-linux.png)

### Toolbar

![Toolbar, light](../../e2e/visual.spec.ts-snapshots/ds-toolbar-light-chromium-linux.png)
![Toolbar, dark](../../e2e/visual.spec.ts-snapshots/ds-toolbar-dark-chromium-linux.png)

### SegmentedNav / sidebar navigation

Pill-shaped, area-coloured, `aria-current="page"` on the active item. It scrolls sideways inside its own track on
a phone; the page never scrolls sideways.
![SegmentedNav, light](../../e2e/visual.spec.ts-snapshots/ds-nav-light-chromium-linux.png)
![SegmentedNav, dark](../../e2e/visual.spec.ts-snapshots/ds-nav-dark-chromium-linux.png)

### Button variants

`primary` (brand gradient), `secondary` (glass), `success` (tender), `danger`, `warm`, `ghost`, `tonal` (area tint);
sizes `sm`, `md`, `lg`, `xl`. Press = a small spring squeeze. Touch targets are 44 px on tablet and phone.
![Buttons, light](../../e2e/visual.spec.ts-snapshots/ds-buttons-light-chromium-linux.png)
![Buttons, dark](../../e2e/visual.spec.ts-snapshots/ds-buttons-dark-chromium-linux.png)

### Pill / Badge, StatusPill, Banner

![Pills, light](../../e2e/visual.spec.ts-snapshots/ds-pills-light-chromium-linux.png)
![Pills, dark](../../e2e/visual.spec.ts-snapshots/ds-pills-dark-chromium-linux.png)

### StatCard

![StatCard, light](../../e2e/visual.spec.ts-snapshots/ds-stats-light-chromium-linux.png)
![StatCard, dark](../../e2e/visual.spec.ts-snapshots/ds-stats-dark-chromium-linux.png)

### Input, search field, field label, keyboard hint

![Inputs, light](../../e2e/visual.spec.ts-snapshots/ds-inputs-light-chromium-linux.png)
![Inputs, dark](../../e2e/visual.spec.ts-snapshots/ds-inputs-dark-chromium-linux.png)

### Table

![Table, light](../../e2e/visual.spec.ts-snapshots/ds-table-light-chromium-linux.png)
![Table, dark](../../e2e/visual.spec.ts-snapshots/ds-table-dark-chromium-linux.png)

### Modal / Sheet and Toast

`Modal` is a level-3 glass dialog (`role="dialog"`, `aria-modal`, `aria-label`) portalled to `<body>`; on a phone it
slides up as a bottom sheet. It only presents: closing and keyboard handling stay with the caller.
Dialogs are drawn into a layer host inside the app shell (`ui/layer-context.ts`, `<div data-testid="ds-layer">`), not
into `<body>`: the lock screen's `inert` wrapper must cover an open dialog, a `backdrop-filter` ancestor (the header)
must not contain it, and the manager-PIN prompt (rendered later, same `z-50` layer) must always open on top of it.
`e2e/ui-layers.spec.ts` covers void/refund approvals from inside the Shift dialog, the locked-till Tender dialog and
print colours. The TEST strip is `z-index: 120`, above the sign-in and lock screens (`e2e-testbuild`). `ToastProvider`
and `useToast()` show short messages bottom-right.
![Modal and toast, light](../../e2e/visual.spec.ts-snapshots/ds-modal-light-chromium-linux.png)
![Modal and toast, dark](../../e2e/visual.spec.ts-snapshots/ds-modal-dark-chromium-linux.png)

## 3. Performance mode: "Reduce effects"

The look must never slow the counter. Reduce effects replaces every backdrop blur with a solid, slightly
translucent fill, lightens shadows, drops the animated backdrop detail, and turns off non-essential animation and
transitions (`<html data-effects="reduced">`, section 2 of `ds.css`). Layout, colours and contrast stay the same.

- **Setting:** Appearance menu in the header: Reduce effects = Auto (default) / On / Off. Kept on this device only
  (`localStorage`, `dawa.appearance.v1`).
- **Auto turns it on when** (`ui/appearance.ts`, `decideEffects`, unit-tested):
  - `navigator.deviceMemory <= 4`
  - `navigator.hardwareConcurrency <= 4`
  - a measured frame time is slow (median interval over 30 frames above 24 ms; measured once, 4 s after the app is
    idle, never repeated for a week; a toast tells the user when this switches it on)
  - `prefers-reduced-motion`, `prefers-reduced-transparency` or `prefers-contrast: more` is set
- A browser with no `backdrop-filter` gets the solid fills too.
- The menu shows the current state and the reason in plain words.

PLAN §4.1 budgets are measured with `e2e/performance.spec.ts` (numbers are in the PR description).

![POS, full effects](../../e2e/visual.spec.ts-snapshots/pos-cart-1280-light-chromium-linux.png)
![POS, reduced effects](../../e2e/visual.spec.ts-snapshots/pos-cart-1280-reduced-chromium-linux.png)

### Printing

Dark tokens are screen-only (`@media screen`). Printed pages (wholesale invoice and delivery note, recovery-key sheet,
reports) always use the light tokens on a flat white page, whatever the system theme.

## 4. App shell and navigation (minimal by design)

Goal: someone at the till is never stressed; each screen has one clear job and the rest is a click away.

- **Navigation:** a slim glass rail on the left (icons with short labels; labels beside the icons from 1440 px), on a
  phone a bottom bar. Top level: **Sell, Receive, Products, Wholesale, Reports** and **More** (Users, Backups,
  Licence, Audit). Destinations a user may not open are not shown. `ui/Shell.tsx`.
- **Top bar:** the pharmacy name, the pharmacist-on-duty control, **status dots with tooltips** (backup, offline-ready,
  licence; red/amber only when something needs attention), a bell with an unread **badge**, Appearance, and the user
  with Switch user and Lock. The licence banner only appears when the licence needs attention.
- **TEST build strip:** staging and preview builds show a slim, sticky red strip on every screen (including sign-in
  and activation): `TEST BUILD · TEST — NOT FOR SALE`, plus the build label on wide screens. It is rendered only
  when `__DAWA_TEST_MODE__` is true, cannot be dismissed, and keeps its `data-testid="test-build-banner"`.
  Receipts, labels, invoices, reports and exports keep their own TEST stamps (unchanged).

### Sell

One big **Scan or search** field with a scanner icon and the hint "Scan a barcode or type a name"; USB scanners type
into it. Beside it **Scan with camera** (getUserMedia + zxing-wasm, local and offline; a photo of the barcode if there is
no camera or permission is refused). Keyboard shortcuts live behind a **?** popover, Print setup / Customer / scan a
photo behind a **...** menu, and "No match? Add product" appears when a search finds nothing. The catalogue is no
longer under the till.

### Products

The catalogue and what is on hand: find by name, generic or **barcode** (type, USB scan or camera), with stock and
price, and **Add product** (also Alt+N and from Sell).

### Receive

Scan-to-tick takes a box barcode or GS1 DataMatrix by USB scanner or **Scan with camera**. The data-capture-kit
consent is tucked under "Advanced".

### Screens

**Sell, with a cart**

![Sell, with a cart](../../e2e/visual.spec.ts-snapshots/pos-cart-1280-light-chromium-linux.png)

**Products**

![Products](../../e2e/visual.spec.ts-snapshots/screen-products-1280-light-chromium-linux.png)

**Receive**

![Receive](../../e2e/visual.spec.ts-snapshots/screen-receive-1280-light-chromium-linux.png)

**Wholesale**

![Wholesale](../../e2e/visual.spec.ts-snapshots/screen-wholesale-1280-light-chromium-linux.png)

**Reports**

![Reports](../../e2e/visual.spec.ts-snapshots/screen-reports-1280-light-chromium-linux.png)

**Alerts**

![Alerts](../../e2e/visual.spec.ts-snapshots/screen-alerts-1280-light-chromium-linux.png)

**Users (More)**

![Users (More)](../../e2e/visual.spec.ts-snapshots/screen-users-1280-light-chromium-linux.png)

**Backups (More)**

![Backups (More)](../../e2e/visual.spec.ts-snapshots/screen-backups-1280-light-chromium-linux.png)

**Licence (More)**

![Licence (More)](../../e2e/visual.spec.ts-snapshots/screen-licence-1280-light-chromium-linux.png)

**Sell on a phone**

![Sell on a phone](../../e2e/visual.spec.ts-snapshots/pos-cart-390-light-chromium-linux.png)

**Receive on a phone**

![Receive on a phone](../../e2e/visual.spec.ts-snapshots/screen-receive-390-light-chromium-linux.png)

**Sell, dark**

![Sell, dark](../../e2e/visual.spec.ts-snapshots/pos-cart-1280-dark-chromium-linux.png)

### Camera scanning

`ui/CameraScanner.tsx`. About five frames a second are read, the scan stops the camera, and nothing is uploaded.
`e2e/ui-layers.spec.ts` checks the button is on Sell, Products and Receive and that a camera-less browser gets the
photo fallback.

## 5. Responsive

| Width        | Layout                                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1440 and up  | Rail with labels; Sell is search (5 columns) beside cart (7 columns)                                                                      |
| 1280         | Icon rail; same Sell grid                                                                                                                 |
| 1024         | Icon rail; same 5/7 grid                                                                                                                  |
| 768 (tablet) | Icon rail; search above cart; total and tender bar sticks to the bottom; 44 px touch targets                                              |
| 390 (phone)  | Bottom bar (Sell, Receive, Products, Wholesale, More), compact top bar, modals are bottom sheets, wide tables scroll inside their own box |

No horizontal page scroll at any width (asserted by `e2e/visual.spec.ts`).

## 6. Visual snapshots

`e2e/visual.spec.ts` (opt-in, `DAWA_VISUAL=1`): shell + POS (empty, cart, tender dialog) at 1280 and 390 px in
light, dark and reduced-effects, and every gallery component in light and dark. It also asserts there is no
horizontal overflow and that the blur is present only in full-effects mode.

```bash
DAWA_VISUAL=1 pnpm test:e2e e2e/visual.spec.ts --update-snapshots   # write / refresh baselines
DAWA_VISUAL=1 pnpm test:e2e e2e/visual.spec.ts                      # compare
```

The gallery is at `/?ds=1` in E2E/spike builds only (never in a production build).

## 7. The rest of the app

Receiving, wholesale, reports, users, backups, licence, alerts, audit and the first-run, activation and sign-in
screens share the look: the shell, tokens and cards are native; the screens' older markup is restyled by a
compatibility layer at the end of `ds.css` (old `slate`/`teal`/`white` classes follow the glass surfaces and the dark
theme, old primary/success/danger buttons take the gradients, fields, tables and sub-tabs get one style, and wide
tables scroll inside their own box on a phone). Convert a screen to the components above and delete the matching
rules when it is next touched. `e2e/visual.spec.ts` shows every screen at 1280 (light and dark) and 390.
