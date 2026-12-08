# WukkieMail

A unified inbox that brings back the *spirit of Google Inbox* — bundles, snooze, "done", keyboard triage — across **Matrix**, **JMAP email**, **`eu.kiefte.issues` task boards**, and **MatrixRTC / LiveKit calls**.

## Architecture

| Layer | Tech | Notes |
|---|---|---|
| UI | React + Vite (`rolldown-vite`) + TypeScript | Pure static SPA (no backend / Functions required) |
| Hosting | Cloudflare Pages | Static assets + `public/_headers` (CSP, HSTS, COOP) |
| Matrix | `matrix-js-sdk` (LaPingvino fork, `wally-dist` branch) | Sliding Sync (MSC4186) with automatic classic `/sync` fallback, Rust crypto E2EE, encrypted attachments, key backup & cross-signing |
| Email | JMAP (`src/sources/jmap.ts`) | Direct browser ↔ JMAP server (Fastmail, Stalwart, Cyrus, etc.) |
| Bridges | Client-side detection (`src/sources/bridges.ts`) | Surfaces `mautrix-*` rooms (WhatsApp, Signal, IRC, Meta, Telegram, etc.) with provenance styling and auto-bundles |
| Tasks | `eu.kiefte.issues` state events | Shared schema with Wally's issue board widget (`eu.kiefte.issues.schema`, `eu.kiefte.issue`, comment timeline events) with 3-way conflict-safe edits |
| Calls | MatrixRTC + LiveKit (`src/sfu.ts`, `src/CallView.tsx`) | Multi-SFU (`multi_sfu`) voice/video calls with end-to-end media encryption (`MatrixKeyProvider`), plus Wally Conference guest-link support |
| Widgets | `matrix-widget-api` (`src/WidgetPanel.tsx`) | Embedded room widgets with explicit capability approval |
| Storage | IndexedDB + optional Lite mode | Offline cache, local drafts, and automatic Lite-storage fallback if IndexedDB cannot open |

## Key Features

- **Unified inbox stream** with priority ranking, pin, snooze, mark read/done, and custom saved-filter bundles synced via Matrix account data.
- **Spaces & bridge auto-bundles** with nested space trees, per-bundle filters, and fullscreen bundle view.
- **Keyboard-first & accessible** ARIA TreeView navigation (`j`/`k`/`↑`/`↓`/`→`/`←`/`Home`/`End`/`Enter`, triage with `e`/`u`/`s`/`p`, `/` search, `?` shortcuts, `Esc` dismiss), WCAG theme contrast verification, and `eslint-plugin-jsx-a11y`.
- **Encrypted Matrix chat** with device management, SAS/QR verification, key backup, threads, reactions, replies, edits, and encrypted media upload/download.

## Development

```sh
npm install
npm run dev         # Vite dev server
npm run typecheck   # tsgo --noEmit
npm run lint        # ESLint (TypeScript + react-hooks + jsx-a11y)
npm test            # Unit & race tests + WCAG theme contrast check
npm run build       # Typecheck + theme check + production bundle
```

## Deploy

WukkieMail is a static site — connect your fork to **Cloudflare Pages** (or any static host):

- **Build command:** `npm run build`
- **Build output directory:** `dist`
- No server-side secrets or Functions are needed: Matrix and JMAP authenticate directly from the browser to your homeserver / mail server.
