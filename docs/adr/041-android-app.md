# ADR-041 · Android TEST shell and checkout verification

**Proposed** · Android phase 0 · PLAN §§3, 3.4, 13 and 16

## Context

A pharmacy needs the same stock, prices, user permissions and receipts at every counter.
The Windows till already uses React, Tauri 2 and SQLite. The Android prototype in #307
uses this stack too. A separate native application would duplicate offline checkout,
access checks, device pairing and replay logic.

## Decision

Build the existing Tauri shell for Android. Keep commands, projections, signing, role
checks, sale units, voice matching and print formatting shared. Detect an Android WebView
using both the Tauri bridge and user agent. An Android browser still uses the PWA path.
Use device adapters for services such as credential storage, file export and printing.
Keep generated Gradle files out of source control. Apply repeatable changes after Tauri init.

Limit this phase to debug TEST builds. Use the existing TEST licence and stamps (ADR-016).
The staging relay needs HTTPS requests and secure WebSockets. Derive a Tauri CLI override
from the shared policy and the staging reader origin in the build job. Only connect-src
changes. The normal shell and production configuration files remain unchanged.
Do not add a runtime service, production endpoint or deployment step.

Build the phone and emulator APKs separately. Keep the downloadable phone APK small by
excluding x86_64. Exercise the installed debug WebView with the existing Playwright dependency
and the synthetic stock adjustment fixture. Save only the synthetic receipt screenshot. The emulator action
runs in CI with read-only repository access and a pinned revision.

## Consequences

The app can share checkout fixes immediately, but desktop-only facilities need explicit
handling. The phone shows receipts on screen. Voice Sale, direct printing, hosting a
LAN hub and in-app updates stay unavailable. Do not use this build for a real pharmacy.
Keystore-backed credentials and extraction controls precede any real join. Later work must
preserve the existing licence, backup, pairing, access and replay rules (ADRs 010, 011,
023, 025–027, 032–035). Distribution, signing and updates need a separate decision
(ADR-021 covers Windows). No change to schema, ops, sync or production configuration.

To revert the staging exception, omit the CLI override. The base policy then applies,
and staging requests from the APK may fail. The browser and Windows build paths are independent.
