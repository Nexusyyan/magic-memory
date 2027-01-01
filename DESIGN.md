---
name: Magic Memory UI Design System
version: 0.4.0
description: Multi-host Light/Dark design system for the embedded 5-tab Magic Memory dashboard across DeepSeek Harness (DSH), Antigravity (AGY) MCP App, and the Standalone Daemon Web Console.
theme_policy: dual-light-dark
colors:
  light:
    background: "#ffffff"
    surface: "#f7f8fa"
    surface_raised: "#ffffff"
    surface_hover: "rgba(38, 49, 72, 0.06)"
    surface_active: "rgba(38, 49, 72, 0.10)"
    border_subtle: "rgba(0, 0, 0, 0.06)"
    border: "rgba(0, 0, 0, 0.12)"
    border_strong: "rgba(0, 0, 0, 0.18)"
    text_primary: "#0f1115"
    text_secondary: "#4b5563"
    text_muted: "#6b7280"
    primary: "#4176e6"
    primary_fill: "#0f1115"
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
    background: "#111318"
    surface: "#181b22"
    surface_raised: "#1d212a"
    surface_2: "#252a35"
    surface_hover: "rgba(255, 255, 255, 0.08)"
    surface_active: "rgba(255, 255, 255, 0.14)"
    border_subtle: "rgba(255, 255, 255, 0.08)"
    border: "rgba(255, 255, 255, 0.14)"
    border_strong: "rgba(255, 255, 255, 0.22)"
    text_primary: "#f1f5f9"
    text_secondary: "#cbd5e1"
    text_muted: "#94a3b8"
    primary: "#60a5fa"
    primary_fill: "#f1f5f9"
    primary_foreground: "#111318"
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
    fontSize: "19px"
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
  page_gutter: "28px"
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

Magic Memory delivers one shared React 18 **5-tab operational dashboard** (**Memories**, **Review**, **Episodes**, **Ops**, **Settings**) across three host environments from a single scoped stylesheet (`packages/ui/src/styles.ts`, prefix `.dmm-*`):

1. **DeepSeek Harness (DSH)** -- Right-sidebar tab, left navigation full-page view, and conversation header action; inherits DSH host aliases (`--dsw-alias-*`, `body[data-ds-dark-theme]`).
2. **Antigravity (AGY) MCP App** -- Native `aux_pane` and `global` sidebar resource (`ui://magic-memory/app.html`); inherits AGY host variables (`--color-*`, `--font-sans`, `:root[data-theme="dark"]`).
3. **Standalone Daemon Web Console** -- Authenticated local page served at `http://127.0.0.1:19456/` (`dist/web-ui.html`); activates built-in Light/Dark fallback tokens via `[data-dmm-theme="dark"]` / `html.dark`.

The aesthetic is **restrained technical editorial**: calm neutral surfaces, crisp translucent `rgba` hairlines, monochrome high-contrast primary actions, and semantic accent colors reserved strictly for status, provenance, and active navigation.

### Brand Identity & Logo

- **Brand Name**: Magic Memory
- **Master Vector**: `packages/plugin-dsh/icon.svg` and `packages/plugin-agy/assets/logo.svg` (64x64 rounded squircle tile `rx="15"` featuring three isometric sapphire/crystal memory strata; adaptive Light porcelain `#FFFFFF -> #F4F7FE` and Dark midnight `#142142 -> #0A1022` variants via `prefers-color-scheme`).
- **Inline Header Mark**: `<MagicMemoryIcon />` rendered in a soft primary badge (`26x26` in sidebar, `30x30` in page view).

## Colors

Every semantic variable uses a strict 3-tier fallback cascade:

```css
--dmm-token: var(--dsw-alias-*, var(--color-*, <standalone-fallback>));
```

### Dual-Theme Palette (Standalone Fallbacks)

| Token | Light | Dark | Role |
| :--- | :--- | :--- | :--- |
| `--dmm-bg` | `#ffffff` | `#111318` | Canvas background |
| `--dmm-surface` | `#f7f8fa` | `#181b22` | Recessed panels, muted cards, segmented track |
| `--dmm-surface-raised` | `#ffffff` | `#1d212a` | Elevated cards, inputs, popovers |
| `--dmm-surface-2` | `#ffffff` | `#252a35` | Nested subtle containers in dark mode |
| `--dmm-border-subtle` | `rgba(0, 0, 0, 0.06)` | `rgba(255, 255, 255, 0.08)` | Hairline dividers |
| `--dmm-border` | `rgba(0, 0, 0, 0.12)` | `rgba(255, 255, 255, 0.14)` | Card & control borders |
| `--dmm-border-2` | `rgba(0, 0, 0, 0.18)` | `rgba(255, 255, 255, 0.22)` | Hover & modal borders |
| `--dmm-fg` | `#0f1115` | `#f1f5f9` | Primary text (WCAG AAA contrast >= 14:1) |
| `--dmm-fg-secondary` | `#4b5563` | `#cbd5e1` | Secondary labels & metadata (>= 7:1) |
| `--dmm-fg-muted` | `#6b7280` | `#94a3b8` | Muted captions & hints (>= 4.6:1) |
| `--dmm-primary-fill` | `#0f1115` | `#f1f5f9` | Monochrome primary button fill |
| `--dmm-primary-fg` | `#ffffff` | `#111318` | Primary button foreground |
| `--dmm-primary` | `#4176e6` | `#60a5fa` | Active tab indicator, focus ring, selected chip |
| `--dmm-ok` | `#15803d` | `#4ade80` | Verified / healthy / diff additions |
| `--dmm-warn` | `#d97706` | `#fbbf24` | Stale / cooling / confirmation prompts |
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
- **Monospace (`--dmm-mono`)**: Inherits host `--font-mono` with `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace` for memory IDs (`#42`), backing file paths, harness badges, and export previews.
- **Scale Discipline**:
  - Page title: `19px` / `600` (`-0.02em` tracking); Sidebar title: `14px` / `600` (`-0.015em`).
  - Stat numeral (`.dmm-stat-value`): `18px` / `600` (`-0.02em`, `tabular-nums`).
  - Card content & body: `13px` - `13.5px` (`line-height: 1.5 - 1.6`, `max-width: 74ch`).
  - Metadata, badges & captions: `11.5px` - `12.5px` with `font-variant-numeric: tabular-nums` enforced on all counts, scores, latency numbers, and timestamps.

## Layout

- **Two Responsive Variants**:
  - `variant="page"` (`.dmm-page .dmm-root`): centered `max-width: 960px`, padding `20px 28px 0`, 4-column Ops stat grid, multi-column Dreamer grid, 2-column form, conflict-comparison, proposal-diff (`.dmm-proposal-diff`), and dual Baseline Token Budget (`.dmm-budget-grid`) grids.
  - `variant="sidebar"` (`.dmm-root[data-variant="sidebar"]`): narrow pane layout (`< 820px` in AGY MCP App or DSH right sidebar); collapses search bar, field rows, conflict comparisons, proposal diffs, and budget meters to single column; tightens tab padding (`7px 5px`, `gap: 3px`) and hides passive tab count pills (`.dmm-tab .dmm-tab-count:not([data-attention="true"])`) while keeping the `Review` amber attention badge visible so all 5 tabs fit cleanly on one row without clipping.
- **Breakpoints**: `680px` (collapses page stat grid to 2 columns and Dreamer, form, conflict-compare, proposal-diff, and budget grids to 1 column), `520px` (stacks search bar & compacts modals/timeline/batch bars), `480px` (tightens 5-tab spacing and hides passive nav tab counts while keeping the `Review` attention badge so `Settings` never clips at `390px`), `440px` (tightens header & body padding to `10px`).
- **Scroll Discipline**: Outer shell stays flex column (`height: 100%; min-height: 0`); only `.dmm-body` and modal interiors scroll vertically (`overflow-x: hidden`).

## Elevation & Depth

- **Light Mode**: Raised cards sit on `#ffffff` over `#f7f8fa` recessed surfaces with `1px` `rgba(0,0,0,0.12)` borders and subtle ambient shadow (`0 1px 2px rgba(15, 17, 21, 0.04)`). Popovers and sticky dirty save bars use `0 10px 28px rgba(15, 17, 21, 0.14), 0 2px 6px rgba(15, 17, 21, 0.06)`.
- **Dark Mode**: Card shadow is disabled (`none`); depth is communicated purely through stepped charcoal tonal layers (`#111318` -> `#181b22` -> `#1d212a` -> `#252a35`) paired with translucent white hairlines (`0.08` -> `0.14` -> `0.22`).
- **Modal Backdrop**: `var(--dmm-mask)` with `backdrop-filter: blur(2px)`.

## Shapes

- **Cards**: `11px` radius (`.dmm-card`), `12px` for settings cards & empty states.
- **Controls**: `8px` radius for buttons, inputs, selects, and segmented tracks; `6px` for small buttons, badges, and segmented pills; `10px` for search bars; `14px` for modals; `999px` for counts, switches, and status dots.
- **Borders**: Always `1px solid`, using `color-mix(in srgb, ...)` for soft semantic tint borders (`28% - 44%` tint opacity over `7% - 14%` surface fill).

## Motion & Micro-interaction

- **Targeted Transitions Only**: Explicit properties (`border-color`, `box-shadow`, `background`, `color`, `opacity`, `transform`) at `100ms - 160ms ease` (never `transition: all`).
- **Native Base-Select Picker**: Progressive `appearance: base-select` with `140ms cubic-bezier(0.16, 1, 0.3, 1)` open/close lift and chevron rotation.
- **Hover-Reveal Card Actions**: `.dmm-card-actions` rests at `opacity: 0.78` and brightens to `1.0` on `:hover` or `:focus-within`.
- **Reduced Motion**: `@media (prefers-reduced-motion: reduce)` disables all transitions and spinner animations cleanly.

## Voice & Content Strategy

- **Bilingual Copy**: Complete `en` and `zh-CN` dictionaries live strictly in UTF-8 JSON (`packages/ui/src/locales/en.json`, `packages/ui/src/locales/zh-CN.json`), imported by pure-ASCII `packages/ui/src/locales.ts`.
- **Operational Clarity**: Labels are concise, domain-exact (`Project Rules`, `Constraints`, `Review`, `Pending AI`, `AI Proposals`, `Search-only`, `Baseline Surface`, `Suppressions`, `Dreamer Maintenance`, `WAL Snapshots`, `Needs Review`), and avoid marketing fluff. Destructive confirmations explicitly state scope and safety backup guarantees.

## Components

- **Header & Tab Bar**: Project selector (including Global User Profile `__global__`), Refresh, host-injected actions (EN/ZH toggle, Light/Dark toggle, Sign Out), and 5 accessible ARIA tabs (`Memories`, `Review`, `Episodes`, `Ops`, `Settings`) with tabular item counts. The `Review` tab count pill switches to warm amber attention styling (`[data-attention="true"]`) whenever cross-project items await human triage.
- **Memories Tab**: Search bar with scope toggle (`Current Project` / `All Projects`), collapsible score breakdown (`BM25`, `Lexical`, `Vector`, `Decision`), category chips, `Needs Review` severity toggle (`stale` amber / `conflict` red), memory cards with lightweight approval status badges (`.dmm-approval-badge`: `Approved` green, `Pending` amber, `Search-only` neutral) and inline conflict resolution bar, create/edit modal with live category-aware character cap meter (`.dmm-char-meter`, `280` chars for rule categories and `400` chars for topology/config categories, warning & over-cap states blocking oversized saves), and History/Diff modal (`.dmm-modal-wide`, token-level add/delete diff timeline, lineage links, revert/unmerge).
- **Review Tab**: Human Approval Gate and Baseline Surface workspace toggled via top `.dmm-segmented` control (`Inbox` default, `Baseline Surface`):
  - **Cross-Project Inbox**: Bucket filter chips (`All`, `Pending AI`, `AI Proposals`, `Conflicts & Stale`), project filter dropdown (`All Projects` default), batch selection toolbar (`.dmm-review-batch-bar`: select all/clear, batch Approve / Search-only / Reject), and compact keyboard shortcut hint strip (`.dmm-kbd-bar` with monospace `.dmm-kbd` pills for `J/K`, `A`, `D`, `R`).
  - **Pending AI Cards** (`.dmm-review-card`): Focus ring (`[data-focused="true"]`) for keyboard triage, selection checkbox, project pill, category dot, harness provenance badge, character cap meter (`.dmm-char-meter`), `Enters Baseline` indicator, inline content edit before approval, optional 1-line rejection reason bar (`.dmm-review-reject-bar`), and 1-click `Approve` / `Search-only` / `Reject & Suppress` actions.
  - **AI Proposal Diff Cards** (`.dmm-proposal-diff`): Before/after comparison pairing current approved content (`.dmm-diff-prev` using `--dmm-danger` tint) against AI-proposed updates (`.dmm-diff-next` using `--dmm-ok` tint) or archive recommendations (`[data-op="archive"]` using `--dmm-warn` tint), plus rationale block and `Accept Proposal` / `Dismiss Proposal` actions.
  - **Conflicts & Stale Cards**: Reuses `.dmm-conflict-bar` inline resolution controls and opens the History/Compare modal directly from the inbox.
  - **Collapsible Suppressions List** (`.dmm-suppressions-details`): Native `<details>`/`<summary>` disclosure (animated CSS chevron marker, no headings inside `<summary>`) displaying human-rejected anti-resurrection tombstones with reason, timestamp, and 1-click `Remove Suppression`.
  - **Baseline Surface Preview**: Real-time preview of exact `<user-profile>` and `<project-memory>` items injected at next session start, anchored by dual Token Budget meters (`.dmm-budget-grid`, native `progress.dmm-budget-meter` using semantic `--dmm-primary` / `--dmm-warn` / `--dmm-danger` fills and tabular `used / budget` readouts), truncation warning banner (`.dmm-baseline-warn`) when over budget, and per-item `Remove from Baseline` / `Edit` / `Archive` controls.
- **Episodes Tab**: Chronological session summaries with type/status badges, sequence range tags, key decision lists, and on-demand session extraction trigger.
- **Ops Tab**: 4-card KPI strip, 3-task Dreamer cards (`housekeep`, `curate`, `audit`), Async Turn Queue stats & drilldown, 24h Decision 2 telemetry, clickable Recent Changes audit feed, WAL Snapshot manager with inline confirmation bar, and Doctor / Export preview panel.
- **Settings Tab**: Sectioned cards (`Background LLM`, `Injection & Automation`, `Embedding Model`, `Decision Model`) with quick presets, collapsible `Advanced Parameters`, connectivity test banners, and sticky dirty save bar (`.dmm-save-bar[data-dirty="true"]`).

## Do's and Don'ts

- **Do** use `--dmm-*` semantic tokens so DSH, AGY MCP App, and Standalone Daemon Web UI automatically inherit host themes.
- **Do** put all new UI strings in both `packages/ui/src/locales/en.json` and `packages/ui/src/locales/zh-CN.json` (never inline Chinese or non-ASCII characters in `.ts`/`.tsx`).
- **Do** apply `font-variant-numeric: tabular-nums` to every numeric metric, count, score, or timestamp.
- **Don't** import host-internal UI primitives (`@deepseek-ai/dsh-client-ui-primitives`), `react/jsx-runtime`, or `node:*` modules inside `packages/ui/` (DSH client bundle must only call `require('react')`).
- **Don't** hardcode raw hex colors in JSX inline styles or use `transition: all`.
