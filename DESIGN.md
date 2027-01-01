---
name: Magic Memory UI Design System
version: 0.5.0
description: Multi-host Light/Dark Studio Slate design system for the 5-tab Magic Memory workbench across Standalone Daemon Web Console (L-Shell desktop workbench), DeepSeek Harness (DSH), and Antigravity (AGY) MCP App.
theme_policy: dual-light-dark
colors:
  light:
    chrome: "#f3f5f8"
    background: "#ffffff"
    surface: "#f8fafc"
    surface_raised: "#ffffff"
    surface_hover: "rgba(15, 23, 42, 0.05)"
    surface_active: "rgba(15, 23, 42, 0.09)"
    border_subtle: "rgba(15, 23, 42, 0.06)"
    border: "rgba(15, 23, 42, 0.10)"
    border_strong: "rgba(15, 23, 42, 0.18)"
    text_primary: "#0f172a"
    text_secondary: "#475569"
    text_muted: "#64748b"
    primary: "#3b6fe8"
    primary_fill: "#0f172a"
    primary_foreground: "#ffffff"
    success: "#15803d"
    warning: "#d97706"
    danger: "#dc2626"
    harness_dsh: "#4176e6"
    harness_agy: "#8b5cf6"
    harness_pi: "#be185d"
    harness_claude_code: "#b24321"
    harness_codex: "#157347"
    harness_gemini_cli: "#0369a1"
    harness_opencode: "#446e0d"
    harness_cursor: "#334155"
    harness_hermes: "#a21caf"
    harness_mcp: "#0d9488"
    harness_cli: "#d97706"
  dark:
    chrome: "#0b0e14"
    background: "#12161f"
    surface: "#171c27"
    surface_raised: "#1c2230"
    surface_2: "#232a3a"
    surface_hover: "rgba(255, 255, 255, 0.07)"
    surface_active: "rgba(255, 255, 255, 0.13)"
    border_subtle: "rgba(255, 255, 255, 0.07)"
    border: "rgba(255, 255, 255, 0.11)"
    border_strong: "rgba(255, 255, 255, 0.20)"
    text_primary: "#f1f5f9"
    text_secondary: "#cbd5e1"
    text_muted: "#8b98ac"
    primary: "#60a5fa"
    primary_fill: "#f1f5f9"
    primary_foreground: "#0b0e14"
    success: "#4ade80"
    warning: "#fbbf24"
    danger: "#f87171"
    harness_dsh: "#60a5fa"
    harness_agy: "#a78bfa"
    harness_pi: "#f472b6"
    harness_claude_code: "#f28b66"
    harness_codex: "#34d399"
    harness_gemini_cli: "#38bdf8"
    harness_opencode: "#94d23a"
    harness_cursor: "#cbd5e1"
    harness_hermes: "#e879f9"
    harness_mcp: "#2dd4bf"
    harness_cli: "#fbbf24"
typography:
  page_title:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: "17px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  sidebar_title:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "-0.015em"
  body:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  stat_value:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  mono:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: "11.5px"
    fontWeight: 500
    lineHeight: 1.5
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  page_gutter: "24px"
  canvas_gutter: "12px"
  rail_width: "236px"
  review_rail_width: "320px"
rounded:
  badge: "6px"
  control: "8px"
  search: "10px"
  card: "11px"
  panel: "12px"
  modal: "14px"
  pill: "999px"
---

# Magic Memory -- Design System (`DESIGN.md`)

## Overview

Magic Memory delivers one shared React 18 **5-tab operational workbench** (**Memories**, **Review**, **Episodes**, **Ops**, **Settings**) across three host environments from a single scoped stylesheet (`packages/ui/src/styles.ts`, prefix `.dmm-*`):

1. **Standalone Daemon Web Console** -- Authenticated full-viewport **Studio Slate L-Shell Desktop Workbench** (`variant="page"`) served at `http://127.0.0.1:19456/` (`dist/web-ui.html`); activates built-in Light/Dark fallback tokens via `[data-dmm-theme="dark"]` / `:root[data-theme="dark"]` / `html.dark`.
2. **DeepSeek Harness (DSH)** -- Right-sidebar tab (`variant="sidebar"`), left navigation full-page workbench (`variant="page"`), and conversation header action; inherits DSH host aliases (`--dsw-alias-*`, `body[data-ds-dark-theme]`).
3. **Antigravity (AGY) MCP App** -- Native `aux_pane` and `global` sidebar resource (`ui://magic-memory/app.html`, `variant="sidebar"`); inherits AGY host variables (`--color-*`, `--font-sans`, `:root[data-theme="dark"]`).

The aesthetic is **Studio Slate technical editorial**: a cool tinted slate outer chrome (`--dmm-chrome`) framing a crisp inset workspace canvas (`--dmm-bg`), stepped tonal card surfaces, translucent slate hairlines, monochrome high-contrast primary actions, and semantic accents reserved strictly for status, provenance, and active navigation.

### Brand Identity & Logo

- **Brand Name**: Magic Memory
- **Master Vector**: `packages/plugin-dsh/icon.svg` and `packages/plugin-agy/assets/logo.svg` (64x64 rounded squircle tile `rx="15"` featuring three isometric sapphire/crystal memory strata; adaptive Light porcelain `#FFFFFF -> #F4F7FE` and Dark midnight `#142142 -> #0A1022` variants via `prefers-color-scheme`).
- **Inline Header Mark**: `<MagicMemoryIcon />` rendered in a soft primary badge (`26x26` in sidebar, `30x30` in desktop workbench rail).

## Colors

Every semantic variable uses a strict 3-tier fallback cascade:

```css
--dmm-token: var(--dsw-alias-*, var(--color-*, <standalone-fallback>));
```

### Dual-Theme Palette (Standalone Fallbacks)

| Token | Light | Dark | Role |
| :--- | :--- | :--- | :--- |
| `--dmm-chrome` | `#f3f5f8` | `#0b0e14` | Full-viewport outer L-Shell chrome rail & frame |
| `--dmm-bg` | `#ffffff` | `#12161f` | Inset workspace canvas background |
| `--dmm-surface` | `#f8fafc` | `#171c27` | Recessed panels, muted cards, segmented track |
| `--dmm-surface-raised` | `#ffffff` | `#1c2230` | Elevated cards, inputs, workspace switcher, popovers |
| `--dmm-surface-2` | `#ffffff` | `#232a3a` | Nested subtle containers in dark mode |
| `--dmm-border-subtle` | `rgba(15, 23, 42, 0.06)` | `rgba(255, 255, 255, 0.07)` | Hairline dividers |
| `--dmm-border` | `rgba(15, 23, 42, 0.10)` | `rgba(255, 255, 255, 0.11)` | Canvas, card & control borders |
| `--dmm-border-2` | `rgba(15, 23, 42, 0.18)` | `rgba(255, 255, 255, 0.20)` | Hover & modal borders |
| `--dmm-fg` | `#0f172a` | `#f1f5f9` | Primary text (WCAG AAA contrast >= 14:1) |
| `--dmm-fg-secondary` | `#475569` | `#cbd5e1` | Secondary labels & metadata (>= 7:1) |
| `--dmm-fg-muted` | `#64748b` | `#8b98ac` | Muted captions & hints (>= 4.6:1) |
| `--dmm-primary-fill` | `#0f172a` | `#f1f5f9` | Monochrome primary button fill |
| `--dmm-primary-fg` | `#ffffff` | `#0b0e14` | Primary button foreground |
| `--dmm-primary` | `#3b6fe8` | `#60a5fa` | Active nav indicator, focus ring, selected chip |
| `--dmm-ok` | `#15803d` | `#4ade80` | Verified / healthy / zero-truncation / diff additions |
| `--dmm-warn` | `#d97706` | `#fbbf24` | Pending attention pill / stale / cooling / budget warn |
| `--dmm-danger` | `#dc2626` | `#f87171` | Conflict / failure / destructive hover / diff deletions |

### Harness Provenance Accents

Used exclusively on compact monospace provenance badges (`.dmm-harness-badge`), rendered as tinted pills (`10%` background fill, `32%` tinted border, semantic token text) across Light and Dark themes on all three hosts. Unknown or custom harness IDs fall back to neutral muted surfaces (`--dmm-surface`, `--dmm-border`, `--dmm-fg-muted`) with uppercase labels.

| Harness | Token | Light | Dark | Role |
| :--- | :--- | :--- | :--- | :--- |
| **DSH** (`dsh`) | `--dmm-h-dsh` | `#4176e6` | `#60a5fa` | DeepSeek Harness |
| **AGY** (`agy`) | `--dmm-h-agy` | `#8b5cf6` | `#a78bfa` | Antigravity |
| **Pi** (`pi`) | `--dmm-h-pi` | `#be185d` | `#f472b6` | Pi coding agent |
| **Claude** (`claude-code`) | `--dmm-h-claude-code` | `#b24321` | `#f28b66` | Claude Code |
| **Codex** (`codex`) | `--dmm-h-codex` | `#157347` | `#34d399` | OpenAI Codex |
| **Gemini** (`gemini-cli`) | `--dmm-h-gemini-cli` | `#0369a1` | `#38bdf8` | Gemini CLI |
| **OpenCode** (`opencode`) | `--dmm-h-opencode` | `#446e0d` | `#94d23a` | OpenCode |
| **Cursor** (`cursor`) | `--dmm-h-cursor` | `#334155` | `#cbd5e1` | Cursor |
| **Hermes** (`hermes`) | `--dmm-h-hermes` | `#a21caf` | `#e879f9` | Hermes Agent |
| **MCP** (`mcp`) | `--dmm-h-mcp` | `#0d9488` | `#2dd4bf` | Generic MCP client |
| **CLI** (`cli`) | `--dmm-h-cli` | `#d97706` | `#fbbf24` | Local CLI |

## Typography

- **Primary UI Sans (`--dmm-font-sans`)**: Inherits host `--font-sans` with native system stack fallback (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`).
- **Monospace (`--dmm-mono`)**: Inherits host `--font-mono` with `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace` for memory IDs (`#42`), backing file paths, token budgets, harness badges, and export previews.
- **Scale Discipline**:
  - Canvas header title (`.dmm-canvas-title`): `17px` / `600` (`-0.02em` tracking); Brand / Sidebar title: `14px` / `600` (`-0.015em`).
  - Stat numeral (`.dmm-stat-value`, `.dmm-governance-stat-val`): `18px` / `600` (`-0.02em`, `tabular-nums`).
  - Card content & body: `13px` - `13.5px` (`line-height: 1.5 - 1.6`, `max-width: 74ch`).
  - Metadata, badges & captions: `11px` - `12.5px` with `font-variant-numeric: tabular-nums` enforced on all counts, token meters, scores, latency numbers, and timestamps.

## Layout

- **Two Responsive Variants**:
  - `variant="page"` (`.dmm-page .dmm-workbench`): Full-viewport (`min-height: 100vh; height: 100%`) Studio Slate L-Shell backed by `var(--dmm-chrome)` with zero white void.
    - **Desktop L-Shell (`>= 960px`)**: Two-column CSS Grid (`236px minmax(0, 1fr)`): fixed `236px` left chrome rail (`aside.dmm-rail`) + fluid right inset workspace canvas (`.dmm-canvas-wrap` with `12px` outer gutter framing `.dmm-canvas` with `border-radius: 12px`, `1px solid var(--dmm-border)`, and ambient shadow in Light / flat border in Dark).
    - **Review Workbench Split-Pane (`>= 1120px`)**: Inside `ReviewTab` Inbox view, renders a 2-column split (`.dmm-review-workbench`, `minmax(0, 1fr) 320px`) pairing the cross-project Inbox on the left with a sticky `320px` right rail (`.dmm-review-rail`) displaying live Baseline Token Budget meters and Next-Session Injection Preview cards.
    - **Narrow Collapse (`< 960px`)**: Smoothly collapses back to a compact top header + single-row horizontal 5-tab bar + edge-to-edge canvas, preserving the verified `390x844` unclipped 5-tab experience.
  - `variant="sidebar"` (`.dmm-root[data-variant="sidebar"]`): Compact single-column pane layout (`< 820px` in AGY MCP App or DSH right sidebar); hides desktop-only split rails, collapses search bar, field rows, conflict comparisons, proposal diffs, governance strips, and budget meters to single column; tightens tab padding (`7px 5px`, `gap: 3px`) and hides passive tab count pills (`.dmm-tab .dmm-tab-count:not([data-attention="true"])`) while keeping the `Review` amber attention badge visible.
- **Breakpoints**:
  - `1119px`: Collapses `.dmm-review-workbench` to single column and hides `.dmm-review-rail` (relying on the `Inbox | Baseline Surface` segmented toggle).
  - `959px`: Collapses the 2-column L-Shell back to compact top-header + horizontal 5-tab bar.
  - `720px`: Collapses `.dmm-governance-strip` to single column.
  - `680px`: Collapses page stat grid to 2 columns and Dreamer, form, conflict-compare, proposal-diff, and budget grids to 1 column.
  - `520px`: Stacks search bar & compacts modals, timeline, and batch bars.
  - `480px`: Tightens 5-tab spacing and hides passive nav tab counts while keeping the `Review` attention badge so `Settings` never clips at `390px`.
  - `440px`: Tightens header & body padding to `10px`.
- **Scroll Discipline**: Outer workbench stays locked to viewport height (`height: 100%; min-height: 0; overflow: hidden`); only `aside.dmm-rail` (when needed), `.dmm-body`, and modal interiors scroll vertically (`overflow-x: hidden`).

## Elevation & Depth

- **Light Mode**: The inset workspace canvas (`.dmm-canvas`) floats subtly over `#f3f5f8` chrome with `1px solid rgba(15, 23, 42, 0.10)` border and `--dmm-canvas-shadow` (`0 1px 2px rgba(15, 23, 42, 0.05), 0 6px 20px rgba(15, 23, 42, 0.03)`). Raised cards sit on `#ffffff` with `1px` borders and `0 1px 2px rgba(15, 23, 42, 0.04)`. Popovers and sticky dirty save bars use `0 10px 28px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06)`.
- **Dark Mode**: Canvas and card shadows are disabled (`none`); depth is communicated strictly through stepped midnight-slate tonal layers (`#0b0e14` chrome -> `#12161f` canvas -> `#171c27` recessed surface -> `#1c2230` raised card -> `#232a3a` nested surface) paired with crisp translucent white hairlines (`0.07` -> `0.11` -> `0.20`).
- **Modal Backdrop**: `var(--dmm-mask)` with `backdrop-filter: blur(2px)`.

## Shapes

- **Canvas & Panels**: `12px` radius for the inset `.dmm-canvas`, settings cards, and governance empty states.
- **Cards**: `11px` radius (`.dmm-card`), `10px` for workspace switcher, rail cards, stat cards, and search bars.
- **Controls**: `8px` radius for buttons, inputs, selects, rail nav items, and segmented tracks; `6px` for small buttons, badges, and segmented pills; `14px` for modals; `999px` for counts, switches, and status dots.
- **Borders**: Always `1px solid`, using `color-mix(in srgb, ...)` for soft semantic tint borders (`28% - 44%` tint opacity over `7% - 14%` surface fill).

## Motion & Micro-interaction

- **Targeted Transitions Only**: Explicit properties (`border-color`, `box-shadow`, `background`, `background-color`, `color`, `opacity`, `transform`) at `100ms - 160ms ease` (never `transition: all`).
- **Branded `<select>` Controls**: Base styling applies `appearance: none` with an inline SVG chevron (`--dmm-select-chevron`), refined surface fill, and focus ring so no browser falls back to raw OS dropdown chrome; browsers matching `@supports (appearance: base-select)` progressively enhance to animated top-layer pickers with rotating `::picker-icon` (`140ms cubic-bezier(0.16, 1, 0.3, 1)`).
- **Accessible Active Indicators**: Desktop vertical rail tabs pair soft accent fill with a `3px` left border bar (`::before`), and horizontal compact tabs pair bold label with a `2px` bottom indicator so active state never relies on color alone (WCAG 1.4.1).
- **Hover-Reveal Card Actions**: `.dmm-card-actions` rests at `opacity: 0.78` and brightens to `1.0` on `:hover` or `:focus-within`.
- **Reduced Motion**: `@media (prefers-reduced-motion: reduce)` disables all transitions and spinner animations cleanly.

## Voice & Content Strategy

- **Bilingual Copy**: Complete `en` and `zh-CN` dictionaries live strictly in UTF-8 JSON (`packages/ui/src/locales/en.json`, `packages/ui/src/locales/zh-CN.json`), imported by pure-ASCII `packages/ui/src/locales.ts`.
- **Calm Operational Clarity**: Labels are concise, domain-exact, and calm (`Workspace`, `Review Inbox`, `Zero Truncation`, `Next-Session Injection`, `Sign Out` / `退出` instead of alarming token-jargon). Destructive confirmations explicitly state scope and safety backup guarantees.

## Components

- **Left Chrome Rail & Contextual Canvas Header (`variant="page"`)**:
  - **Brand & Status**: `<MagicMemoryIcon />`, `Magic Memory`, and live schema/online indicator dot (`v7 Online` when `overview` loads).
  - **Workspace Switcher (`.dmm-workspace-card`)**: Unified card-style `<select>` with muted `Workspace` eyebrow label (preserving accessible `Project` combobox label) including Global User Profile (`__global__`).
  - **Vertical 5-Tab Navigation (`.dmm-rail-nav`)**: Accessible `role="tablist"` with `ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`/`Home`/`End` navigation, crisp icons, tabular counts, and warm amber attention pill on `Review` whenever `pendingReviewCount > 0`.
  - **Utility Footer (`.dmm-rail-footer`)**: Hosts host-provided `footerActions` (`中文/EN`, `Dark/Light`, calm `Sign Out` / `退出`), collapsing cleanly into the compact top bar below `960px` (while keeping `headerActions` backward-compatible).
  - **Contextual Canvas Header (`.dmm-canvas-header`)**: Tab title, concise 1-line subtitle, and right-aligned contextual actions (`Refresh`, `+ New Memory` on Memories & Review).
- **Memories Tab**: Search bar with scope toggle (`Current Project` / `All Projects`), collapsible score breakdown (`BM25`, `Lexical`, `Vector`, `Decision`), category chips, approval filter select, `Needs Review` severity toggle, memory cards with approval badges and inline conflict resolution bar, create/edit modal with live 280/400 char cap meter, and History/Diff modal.
- **Review Tab**: Human Approval Gate and Baseline Surface workbench:
  - **Split-Pane Desktop Workbench (`>= 1120px`, `variant="page"`)**: Left cross-project Inbox paired with a sticky `320px` right rail (`.dmm-review-rail`) displaying **Live Baseline Token Budget Meters** (`Global` + active `Project` with `Zero Truncation` ok badge or truncation alert) and **Next-Session Injection Preview** cards with quick `Remove from Baseline`, `Edit`, and `Expand Full Baseline` actions. Below `1120px` or in `variant="sidebar"`, preserves the clean `Inbox | Baseline Surface` segmented toggle.
  - **All-Caught-Up Governance State (`.dmm-governance-empty`)**: Replaces dashed boxes with a grounded governance hero (green check badge, reviewed-projects summary, `View Full Baseline` and `Browse Memories` CTAs) plus a 3-card **Governance Health Strip** (`Approved Memories`, `Policy Cap 280/400`, `Suppressions`).
  - **Triage Cards & Suppressions**: Keyboard triage (`J/K`, `A`, `D`, `R`), batch toolbar, inline edit with cap meter, AI Proposal split diff cards (`.dmm-proposal-diff`), conflict resolution bar, and native `<details>` Suppressions disclosure.
- **Episodes Tab**: Chronological session summaries with type/status badges, sequence range tags, key decision lists, and on-demand session extraction trigger.
- **Ops Tab**: 4-card KPI strip, 3-task Dreamer cards (`housekeep`, `curate`, `audit`), Async Turn Queue stats & drilldown, 24h Decision 2 telemetry, clickable Recent Changes audit feed, WAL Snapshot manager with inline confirmation bar, and Doctor / Export preview panel.
- **Settings Tab**: Sectioned cards (`Background LLM`, `Injection & Automation`, `Embedding Model`, `Decision Model`) with quick presets, collapsible `Advanced Parameters`, connectivity test banners, and sticky dirty save bar (`.dmm-save-bar[data-dirty="true"]`).

## Do's and Don'ts

- **Do** use `--dmm-*` semantic tokens (`--dmm-chrome`, `--dmm-bg`, `--dmm-surface`, etc.) so Standalone Daemon Web Console, DSH, and AGY MCP App automatically inherit light/dark themes.
- **Do** put all new UI strings in both `packages/ui/src/locales/en.json` and `packages/ui/src/locales/zh-CN.json` (never inline Chinese or non-ASCII characters in `.ts`/`.tsx`).
- **Do** apply `font-variant-numeric: tabular-nums` to every numeric metric, count, token readout, score, or timestamp.
- **Don't** import host-internal UI primitives (`@deepseek-ai/dsh-client-ui-primitives`), `react/jsx-runtime`, or `node:*` modules inside `packages/ui/` (DSH client bundle must only call `require('react')`).
- **Don't** hardcode raw hex colors in JSX inline styles or use `transition: all`.
