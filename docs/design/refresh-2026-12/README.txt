DawaTill visual refresh — start with index.html.

Open any HTML file locally in a browser. No server, installation or internet is required for the previews. External website buttons navigate only when deliberately clicked.

Design direction: design-direction.html (printable one-page brief).
Screens: counter.html, receive.html, stock.html, settings.html, home.html.
Each is self-contained and includes theme, reduced-effects and brand review controls.
Tokens: dawatill-tokens.css and token-reference.html.
Candidate full stylesheet: ds.css. Source reviewed at commit 5712e9eeb06816d9895c557fcbb5a73d5e90ecab.
Small component API patch: components.patch.
Safe brand adapter: brand-apply.ts replaces apps/web/src/brand/apply.ts.
brand-safe.js is the dependency-free browser equivalent used by the prototypes.
component-overrides.css is already included at the end of ds.css.
prototype-styles.css is reference geometry for the previews, not a replacement app stylesheet.
contrast-audit.json and brand-validation.json record measured checks.
PNGs show inspected states; HTML remains the editable source.

Do not apply the standalone prototype shell to the real app. Keep Shell.tsx, current routes, keyboard/scanner code, stock/clinical logic, persistence and printing. Follow the detailed integration notes in index.html. The appearance/brand selectors above previews are review tools. Production performance and repository suites still need to run after integration.
